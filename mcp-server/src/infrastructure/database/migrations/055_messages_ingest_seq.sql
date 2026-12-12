-- 055 — orden de ingesta que pone Postgres al insertar (DGX-2200 P1, dictamen cto 12-12).
--
-- messages.id es un UUID aleatorio y wa_timestamp es el reloj del proveedor: un
-- mensaje que llega tarde (reentrega de Baileys al reconectar, history sync,
-- recuperación de Telegram) trae fecha vieja y un cursor `since` no lo vuelve a
-- ver. Aquí la base pone su número en cada INSERT; ningún escritor lo toca y un
-- UPDATE no lo cambia.
--
-- Pasos 1-3 del dictamen (solo catálogo, en la transacción del run; el bloqueo
-- de ADD COLUMN dura lo que queda del run, milisegundos):
--   1. secuencia messages_ingest_seq, que arranca en count(*) + 1 000 000: el
--      relleno numera las filas viejas 1..N por debajo, así ninguna vieja queda
--      por encima de una nueva. Su START (pg_sequences.start_value) es el
--      techo que respeta el Job de relleno;
--   2. ADD COLUMN ingest_seq bigint sin default;
--   3. SET DEFAULT nextval: desde el COMMIT cada INSERT recibe su número.
-- El paso 4 (índices concurrentes) es la 056; el 5 (relleno por lotes) es el
-- Job PostSync whatsapp-mcp-backfill-ingest-seq (mcp-server/src/jobs/
-- backfill-ingest-seq.ts).
--
-- `messages_new` (049) añade `ingest_seq` a su payload: aditivo, quien no lo lee
-- sigue igual. Ese payload no está en CONTRACTS.yaml (comprobado 12-12): no hay
-- entrada que versionar.
--
-- Bajada (el ledger solo sube; esto es lo que se ejecuta para revertir 056+055):
--   DROP INDEX CONCURRENTLY IF EXISTS idx_messages_account_ingest_seq;
--   DROP INDEX CONCURRENTLY IF EXISTS idx_messages_ingest_seq;
--   ALTER TABLE messages ALTER COLUMN ingest_seq DROP DEFAULT;
--   ALTER TABLE messages DROP COLUMN ingest_seq;  -- se lleva la secuencia (OWNED BY)
--   el cuerpo de notify_message_insert de la 049 (sin ingest_seq);
--   DELETE FROM schema_migrations WHERE version IN
--     ('055_messages_ingest_seq.sql', '056_messages_ingest_seq_indexes.sql');

DO $$
BEGIN
  IF to_regclass('messages_ingest_seq') IS NULL THEN
    EXECUTE format('CREATE SEQUENCE messages_ingest_seq START WITH %s',
                   (SELECT count(*) FROM messages) + 1000000);
  END IF;
END $$;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS ingest_seq bigint;
ALTER TABLE messages ALTER COLUMN ingest_seq SET DEFAULT nextval('messages_ingest_seq');
ALTER SEQUENCE messages_ingest_seq OWNED BY messages.ingest_seq;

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
    'ingest_seq', NEW.ingest_seq
  )::text);
  RETURN NEW;
END;
$$;
