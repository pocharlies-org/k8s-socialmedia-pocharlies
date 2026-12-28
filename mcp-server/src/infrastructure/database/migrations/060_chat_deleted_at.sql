-- 060 — «Eliminar chat» (MSG-34).
--
-- Los conectores borran el chat en WhatsApp / Telegram y marcan aquí la fecha. La consola esconde la
-- conversación mientras no tenga un mensaje posterior (vuelve sola si entra uno nuevo, como en el móvil).
-- NO se borra ningún mensaje ni conversación: el archivo queda.
--
-- EXPAND only, idempotente. Bajada: ALTER TABLE conversations DROP COLUMN IF EXISTS chat_deleted_at;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS chat_deleted_at TIMESTAMPTZ;
