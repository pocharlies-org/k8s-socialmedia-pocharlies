-- 061 — recomponer conversations.last_message_at adelantados por reacciones de WhatsApp (INFRA-2447).
-- EXPAND only, idempotente.
--
-- El conector llamaba a ensureConversation(lastMessageAt = waTimestamp) también para los
-- mensajes REACTION. El trigger merge_inbound_reaction pliega la REACTION en el mensaje
-- destino y no deja fila en messages, pero la conversación ya había avanzado su
-- last_message_at a la hora de la reacción: el chat subía en la lista como si tuviera un
-- mensaje nuevo y entraba en chip=today / /accounts.
--
-- El código ya no pasa timestamp para una REACTION (y un alta sin timestamp deja NULL en
-- vez de now()). Esta recomposición deja la columna en max(messages.wa_timestamp) de las
-- conversaciones que siguen por delante de su último mensaje real; deja intactas las que
-- no tienen mensajes y es idempotente (mismo patrón que 052).

UPDATE conversations c
SET last_message_at = m.max_ts
FROM (
    SELECT conversation_id, max(wa_timestamp) AS max_ts
    FROM messages
    WHERE message_type IS DISTINCT FROM 'REACTION'
    GROUP BY conversation_id
) m
WHERE m.conversation_id = c.id
  AND c.last_message_at > m.max_ts;
