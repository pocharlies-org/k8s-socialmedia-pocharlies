-- CONTRACT: db.sauvage-admin.v1
-- INFRA-2501 (S3): una fila por mensaje de Telegram y grupo.
-- Los dos grupos están en las cuentas personal y professional, así que el mismo
-- mensaje aparece dos veces en `sauvage_messages` (una por cuenta). Para contar
-- y clasificar, la clave es el número del mensaje en Telegram más el grupo
-- (split_part(conversation_id, 'tg_', 2)); wa_message_id no sirve porque es
-- distinto en cada cuenta. Se prefiere la fila de la cuenta professional (donde
-- está el bot @sauvageadminbot).
CREATE OR REPLACE VIEW sauvage_messages_once AS
SELECT DISTINCT ON (
         split_part(m.conversation_id, 'tg_', 2),
         coalesce(m.telegram_message_id, m.wa_message_id, m.id::text)
       )
       m.*
  FROM sauvage_messages m
 ORDER BY split_part(m.conversation_id, 'tg_', 2),
          coalesce(m.telegram_message_id, m.wa_message_id, m.id::text),
          (m.conversation_id LIKE 'professional:%') DESC,
          m.id;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sauvage_admin') THEN
    GRANT SELECT ON sauvage_messages_once TO sauvage_admin;
  END IF;
END $$;
