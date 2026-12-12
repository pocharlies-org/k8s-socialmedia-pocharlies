-- 055 — secuencia de cambios para sincronizar (DGX-2200 P1, ampliada por DGX-2212 decisión 3).
--
-- messages.id es un UUID aleatorio y wa_timestamp es el reloj del proveedor: un
-- mensaje que llega tarde (reentrega de Baileys, history sync, recuperación de
-- Telegram) trae fecha vieja y un cursor `since` no lo vuelve a ver, y un
-- borrado lógico no mueve nada. Aquí la base pone su número: una secuencia,
-- social_sync_seq, compartida por mensajes y conversaciones, que asigna un
-- trigger BEFORE INSERT OR UPDATE en cada alta y en cada cambio que importa a
-- la sincronización. Un cursor por cuenta (MAX(sync_seq)) lo cubre todo.
--
--   messages:      alta, is_deleted, metadata.deleted_for_me, edición (is_edited,
--                  content, metadata.edit_history: lo mismo que anuncia la 017) y status.
--   conversations: alta, archived, pinned_at, muted/mute_until, name y
--                  merged_into (la conversación fusionada es la única forma de
--                  borrar una conversación que tiene el esquema).
--
-- Cualquier otra columna (reacciones, media_status, updated_at, unread_count…)
-- no lo mueve. Lo escribe solo el trigger; el Job de relleno numera lo
-- anterior y su UPDATE (solo sync_seq) no dispara el trigger.
--
-- Pasos 1-3 del dictamen (solo catálogo, en la transacción del run; los
-- bloqueos de ADD COLUMN / CREATE TRIGGER duran lo que queda del run, ms):
--   1. la secuencia arranca en count(messages) + count(conversations) + 1M: el
--      relleno numera lo viejo 1..N por debajo, así nada viejo queda por encima
--      de un cambio nuevo. Su START (pg_sequences.start_value) es el techo que
--      respeta el Job;
--   2. ADD COLUMN sync_seq bigint en las dos tablas, sin default;
--   3. los triggers que la asignan desde el COMMIT (alta + UPDATE OF … WHEN …).
-- El paso 4 (índices concurrentes) es la 056; el 5 (relleno por lotes) es el Job
-- PostSync whatsapp-mcp-backfill-sync-seq (mcp-server/src/jobs/backfill-sync-seq.ts).
--
-- Los cuatro avisos de cambio añaden `sync_seq` a su payload, de forma aditiva:
-- messages_new, message_status y conversation_updated (049) y message_updated
-- (017). Ninguno está en CONTRACTS.yaml.
--
-- Bajada (el ledger solo sube; esto es lo que se ejecuta para revertir 056+055):
--   DROP INDEX CONCURRENTLY IF EXISTS idx_messages_account_sync_seq;
--   DROP INDEX CONCURRENTLY IF EXISTS idx_messages_sync_seq;
--   DROP INDEX CONCURRENTLY IF EXISTS idx_conversations_account_sync_seq;
--   DROP TRIGGER IF EXISTS trg_messages_sync_seq_insert ON messages;
--   DROP TRIGGER IF EXISTS trg_messages_sync_seq_update ON messages;
--   DROP TRIGGER IF EXISTS trg_conversations_sync_seq_insert ON conversations;
--   DROP TRIGGER IF EXISTS trg_conversations_sync_seq_update ON conversations;
--   DROP FUNCTION IF EXISTS social_next_sync_seq();
--   ALTER TABLE messages DROP COLUMN sync_seq;
--   ALTER TABLE conversations DROP COLUMN sync_seq;
--   DROP SEQUENCE IF EXISTS social_sync_seq;
--   los cuerpos de notify_message_insert / notify_message_status /
--   notify_conversation_update (049) y notify_message_edit_delete (017);
--   DELETE FROM schema_migrations WHERE version IN
--     ('055_social_sync_seq.sql', '056_social_sync_seq_indexes.sql');

DO $$
BEGIN
  IF to_regclass('social_sync_seq') IS NULL THEN
    EXECUTE format('CREATE SEQUENCE social_sync_seq START WITH %s',
                   (SELECT count(*) FROM messages) + (SELECT count(*) FROM conversations) + 1000000);
  END IF;
END $$;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS sync_seq bigint;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS sync_seq bigint;

-- Una sola función para las dos tablas; el WHEN de cada trigger decide, así
-- un UPDATE que no cambia nada de la lista ni siquiera la llama. Un trigger de
-- INSERT no puede mirar OLD en su WHEN: por eso dos triggers por tabla.
CREATE OR REPLACE FUNCTION social_next_sync_seq() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.sync_seq := nextval('social_sync_seq');
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_messages_sync_seq_insert ON messages;
CREATE TRIGGER trg_messages_sync_seq_insert BEFORE INSERT ON messages
  FOR EACH ROW EXECUTE FUNCTION social_next_sync_seq();

DROP TRIGGER IF EXISTS trg_messages_sync_seq_update ON messages;
CREATE TRIGGER trg_messages_sync_seq_update
  BEFORE UPDATE OF is_deleted, is_edited, content, status, metadata ON messages
  FOR EACH ROW
  WHEN (NEW.is_deleted IS DISTINCT FROM OLD.is_deleted
     OR (NEW.metadata -> 'deleted_for_me') IS DISTINCT FROM (OLD.metadata -> 'deleted_for_me')
     OR NEW.is_edited IS DISTINCT FROM OLD.is_edited
     OR NEW.content IS DISTINCT FROM OLD.content
     OR (NEW.metadata -> 'edit_history') IS DISTINCT FROM (OLD.metadata -> 'edit_history')
     OR NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION social_next_sync_seq();

DROP TRIGGER IF EXISTS trg_conversations_sync_seq_insert ON conversations;
CREATE TRIGGER trg_conversations_sync_seq_insert BEFORE INSERT ON conversations
  FOR EACH ROW EXECUTE FUNCTION social_next_sync_seq();

DROP TRIGGER IF EXISTS trg_conversations_sync_seq_update ON conversations;
CREATE TRIGGER trg_conversations_sync_seq_update
  BEFORE UPDATE OF archived, pinned_at, muted, mute_until, name, merged_into ON conversations
  FOR EACH ROW
  WHEN (NEW.archived IS DISTINCT FROM OLD.archived
     OR NEW.pinned_at IS DISTINCT FROM OLD.pinned_at
     OR NEW.muted IS DISTINCT FROM OLD.muted
     OR NEW.mute_until IS DISTINCT FROM OLD.mute_until
     OR NEW.name IS DISTINCT FROM OLD.name
     OR NEW.merged_into IS DISTINCT FROM OLD.merged_into)
  EXECUTE FUNCTION social_next_sync_seq();

-- Los avisos: cuerpos de 049 y 017 + `sync_seq`, idénticos por lo demás.
CREATE OR REPLACE FUNCTION notify_message_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('messages_new', json_build_object(
    'conversation_id', NEW.conversation_id,
    'id', NEW.id,
    'direction', NEW.direction,
    'wa_timestamp', NEW.wa_timestamp,
    'platform', NEW.platform,
    'message_type', NEW.message_type,
    'sync_seq', NEW.sync_seq
  )::text);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION notify_message_status() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    PERFORM pg_notify('message_status', json_build_object('id', NEW.id, 'conversation_id', NEW.conversation_id, 'status', NEW.status, 'status_at', NEW.status_at, 'sync_seq', NEW.sync_seq)::text);
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION notify_conversation_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.unread_count IS DISTINCT FROM OLD.unread_count
     OR NEW.archived   IS DISTINCT FROM OLD.archived
     OR NEW.avatar_url IS DISTINCT FROM OLD.avatar_url
     OR NEW.last_message_at IS DISTINCT FROM OLD.last_message_at THEN
    PERFORM pg_notify('conversation_updated', json_build_object(
      'id', NEW.id,
      'unread_count', NEW.unread_count,
      'archived', NEW.archived,
      'has_avatar', NEW.avatar_url IS NOT NULL,
      'last_message_at', NEW.last_message_at,
      'sync_seq', NEW.sync_seq
    )::text);
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION notify_message_edit_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.is_deleted IS DISTINCT FROM OLD.is_deleted
     OR (NEW.metadata -> 'deleted_for_me') IS DISTINCT FROM (OLD.metadata -> 'deleted_for_me') THEN
    PERFORM pg_notify('message_updated', json_build_object(
      'id', NEW.id, 'conversation_id', NEW.conversation_id, 'kind', 'delete',
      'sync_seq', NEW.sync_seq)::text);
  ELSIF NEW.is_edited IS DISTINCT FROM OLD.is_edited
     OR NEW.content IS DISTINCT FROM OLD.content
     OR (NEW.metadata -> 'edit_history') IS DISTINCT FROM (OLD.metadata -> 'edit_history') THEN
    PERFORM pg_notify('message_updated', json_build_object(
      'id', NEW.id, 'conversation_id', NEW.conversation_id, 'kind', 'edit',
      'sync_seq', NEW.sync_seq)::text);
  END IF;
  RETURN NULL;
END $$;
