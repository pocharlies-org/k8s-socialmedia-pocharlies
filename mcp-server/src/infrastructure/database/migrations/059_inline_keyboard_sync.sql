-- 059 — announce inline keyboard changes of Telegram bot messages (DGX-2452).
--
-- Telegram delivers a bot's menu step as an edit of the same message; often the
-- text does not change and only the buttons do (or the keyboard is removed).
-- telegram-sync writes metadata.inline_keyboard / metadata.inline_keyboard_at
-- without touching content, is_edited or edit_history, so neither the 055
-- sync_seq trigger nor the 017/055 message_updated notify (both keyed on
-- content / is_edited / edit_history) fired: Messages+ kept the old menu both
-- on the open screen and after reconciling by sync_seq.
--
-- Additive and idempotent: CREATE OR REPLACE the notify function and recreate
-- the sync_seq update trigger with metadata->'inline_keyboard' among the
-- changes that count. Nothing else in either body changes.
--
-- Bajada (la bajada de la 055 vuelve a declarar los cuerpos de antes):
--   CREATE OR REPLACE FUNCTION notify_message_edit_delete() ... (el de 055);
--   DROP TRIGGER IF EXISTS trg_messages_sync_seq_update ON messages;
--   CREATE TRIGGER trg_messages_sync_seq_update ... (el de 055, sin inline_keyboard);
--   DELETE FROM schema_migrations WHERE version = '059_inline_keyboard_sync.sql';
SET LOCAL lock_timeout = '10s';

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
     OR (NEW.metadata -> 'edit_history') IS DISTINCT FROM (OLD.metadata -> 'edit_history')
     OR (NEW.metadata -> 'inline_keyboard') IS DISTINCT FROM (OLD.metadata -> 'inline_keyboard') THEN
    PERFORM pg_notify('message_updated', json_build_object(
      'id', NEW.id, 'conversation_id', NEW.conversation_id, 'kind', 'edit',
      'sync_seq', NEW.sync_seq)::text);
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_messages_sync_seq_update ON messages;
CREATE TRIGGER trg_messages_sync_seq_update
  BEFORE UPDATE OF is_deleted, is_edited, content, status, metadata ON messages
  FOR EACH ROW
  WHEN (NEW.is_deleted IS DISTINCT FROM OLD.is_deleted
     OR (NEW.metadata -> 'deleted_for_me') IS DISTINCT FROM (OLD.metadata -> 'deleted_for_me')
     OR NEW.is_edited IS DISTINCT FROM OLD.is_edited
     OR NEW.content IS DISTINCT FROM OLD.content
     OR (NEW.metadata -> 'edit_history') IS DISTINCT FROM (OLD.metadata -> 'edit_history')
     OR (NEW.metadata -> 'inline_keyboard') IS DISTINCT FROM (OLD.metadata -> 'inline_keyboard')
     OR NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION social_next_sync_seq();
