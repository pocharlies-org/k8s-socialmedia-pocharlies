-- 052 — recomponer los last_message_at pintados por la ingesta (DGX-2034). EXPAND only.
-- ensureConversation del conductor de WhatsApp ponía last_message_at = now() (hora del
-- sync, no del mensaje): cada pasada de history sync marcaba todos los chats antiguos
-- como recientes. El código ya usa el wa_timestamp del mensaje; esta recomposición
-- repara las filas existentes y es idempotente (solo toca las que siguen por delante de
-- su último mensaje real; deja intactas las conversaciones sin mensajes).

UPDATE conversations c
SET last_message_at = m.max_ts
FROM (
    SELECT conversation_id, max(wa_timestamp) AS max_ts
    FROM messages
    GROUP BY conversation_id
) m
WHERE m.conversation_id = c.id
  AND c.last_message_at > m.max_ts;
