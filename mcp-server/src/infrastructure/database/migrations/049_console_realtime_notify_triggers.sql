-- 049 — the pg_notify triggers behind the dgx-messages console realtime (DGX-1980).
--
-- dgx-messages LISTENs on `messages_new`, `conversation_updated` and
-- `message_status` and relays every payload to /api/messages/stream (SSE).
-- These three triggers were installed out-of-band and existed only in the live
-- `whatsappmcp` database, so a fresh cluster had no console realtime. Bodies and
-- trigger definitions are the live DDL verbatim (pg_get_functiondef /
-- pg_get_triggerdef, 29-11-2026): no behaviour change. `message_updated` is
-- 017's; `socialmedia_changes` is 024's.
--
-- Idempotent: CREATE OR REPLACE the functions, DROP TRIGGER IF EXISTS + CREATE
-- so a database that already has them (production) ends up identical. The run's
-- lock_timeout (migrate.ts) makes a blocked run fail and the PreSync Job retry.

CREATE OR REPLACE FUNCTION notify_message_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('messages_new', json_build_object(
    'conversation_id', NEW.conversation_id,
    'id', NEW.id,
    'direction', NEW.direction,
    'wa_timestamp', NEW.wa_timestamp,
    'platform', NEW.platform,
    'message_type', NEW.message_type
  )::text);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION notify_message_status() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    PERFORM pg_notify('message_status', json_build_object('id', NEW.id, 'conversation_id', NEW.conversation_id, 'status', NEW.status, 'status_at', NEW.status_at)::text);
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
      'last_message_at', NEW.last_message_at
    )::text);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS messages_notify_insert ON messages;
CREATE TRIGGER messages_notify_insert AFTER INSERT ON messages
  FOR EACH ROW EXECUTE FUNCTION notify_message_insert();

DROP TRIGGER IF EXISTS messages_notify_status ON messages;
CREATE TRIGGER messages_notify_status AFTER UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION notify_message_status();

DROP TRIGGER IF EXISTS conversations_notify_update ON conversations;
CREATE TRIGGER conversations_notify_update AFTER UPDATE ON conversations
  FOR EACH ROW EXECUTE FUNCTION notify_conversation_update();
