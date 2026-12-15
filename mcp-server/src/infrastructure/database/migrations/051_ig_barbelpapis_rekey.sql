-- DGX-2032: el ruteo viejo del webhook (DGX-2028) metió los hilos de barbelpapis bajo
-- ig_skirmshop_thread_… con account='professional' y account_id='instagram:skirmshop'.
-- El panel los contaba como skirmshop y el badge de cuenta nunca salía (barbelpapis conv=0).
-- Re-key de los hilos cuyo id lleva el id propio de barbelpapis (17841463712974291).
-- Idempotente: la segunda pasada no encuentra filas. Las FK son NO ACTION no diferibles
-- (medido en prod) y re-keyear padre e hijos a la vez las viola en cualquier orden. La
-- primera versión apagaba los triggers de las tablas (DISABLE TRIGGER ALL), pero eso exige
-- superuser y el usuario `whatsappmcp` no lo es: el Job moría en «RI_ConstraintTrigger …
-- is a system trigger» (DGX-2034, 01-12). Se diferinan en su lugar las cuatro FK que el
-- re-key cruza (el dueño de la tabla puede; la comprobación cae al COMMIT, cuando el
-- estado ya es consistente) y se devuelven a NO DEFERRABLE al final de la transacción.
ALTER TABLE messages ALTER CONSTRAINT messages_conversation_id_fkey DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE conversation_participants ALTER CONSTRAINT conversation_participants_conversation_id_fkey DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE conversation_participants ALTER CONSTRAINT conversation_participants_participant_id_fkey DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE conversations ALTER CONSTRAINT conversations_merged_into_fkey DEFERRABLE INITIALLY DEFERRED;

CREATE TEMP TABLE rekey ON COMMIT DROP AS
SELECT
  id,
  replace(id, 'ig_skirmshop_thread_', 'ig_barbelpapis_thread_') AS new_id
FROM conversations
WHERE id LIKE 'ig_skirmshop_thread_%'
  AND (id LIKE '%-17841463712974291' OR id LIKE 'ig_skirmshop_thread_17841463712974291-%')
  AND NOT EXISTS (
    SELECT 1 FROM conversations t WHERE t.id = replace(conversations.id, 'ig_skirmshop_thread_', 'ig_barbelpapis_thread_')
  );

-- Participantes enlazados solo por los hilos re-keyeados (medido: sin colisión de id destino).
CREATE TEMP TABLE rekey_parts ON COMMIT DROP AS
SELECT DISTINCT
  cp.participant_id AS old_id,
  replace(cp.participant_id, 'ig_skirmshop_', 'ig_barbelpapis_') AS new_id
FROM conversation_participants cp
JOIN rekey r ON r.id = cp.conversation_id
WHERE NOT EXISTS (
  SELECT 1 FROM conversation_participants o
  WHERE o.participant_id = cp.participant_id
    AND o.conversation_id NOT IN (SELECT id FROM rekey)
);

UPDATE messages m SET
  conversation_id = r.new_id,
  wa_message_id = replace(m.wa_message_id, 'ig_skirmshop_', 'ig_barbelpapis_'),
  sender_wa_id = replace(m.sender_wa_id, 'ig_skirmshop_', 'ig_barbelpapis_'),
  account = 'personal',
  account_id = 'instagram:barbelpapis',
  metadata = jsonb_set(m.metadata, '{instagram_account}', '"barbelpapis"'::jsonb)
FROM rekey r
WHERE m.conversation_id = r.id;

UPDATE conversation_participants cp SET
  conversation_id = r.new_id,
  participant_id = COALESCE(
    (SELECT rp.new_id FROM rekey_parts rp WHERE rp.old_id = cp.participant_id),
    cp.participant_id
  )
FROM rekey r
WHERE cp.conversation_id = r.id;

UPDATE participants p SET
  id = rp.new_id,
  account = 'personal'
FROM rekey_parts rp
WHERE p.id = rp.old_id;

UPDATE conversations c SET
  id = r.new_id,
  wa_chat_id = r.new_id,
  account = 'personal',
  account_id = 'instagram:barbelpapis'
FROM rekey r
WHERE c.id = r.id;

-- DGX-2032: las filas viejas que el webhook escribía como `[tipo]` crudo reciben la misma
-- etiqueta legible que escribe ahora el conector (una pasada; idempotente por igualdad exacta).
UPDATE messages m SET content = l.label
FROM (VALUES
  ('[image]', '📷 Foto'), ('[audio]', '🎵 Audio'), ('[video]', '🎬 Vídeo'),
  ('[file]', '📎 Archivo'), ('[share]', '↗️ Contenido compartido'), ('[story]', '📖 Historia'),
  ('[story_mention]', '📖 Mención en una historia'), ('[reel]', '🎬 Reel'), ('[post]', '📄 Post'),
  ('[product_item]', '🛍️ Producto'), ('[coupon]', '🎟️ Cupón'), ('[template]', '💬 Plantilla'),
  ('[fallback]', '📩 Mensaje con enlace'), ('[unsupported]', '📩 Mensaje no compatible'),
  ('[unsupported_type]', '📩 Mensaje no compatible'), ('[attachment]', '📎 Adjunto'),
  ('[ig_reel]', '🎬 Reel')
) AS l(tag, label)
WHERE m.content = l.tag AND m.platform = 'instagram';

-- Vuelta a NO DEFERRABLE: primero se fuerzan las comprobaciones diferidas (si no, el
-- ALTER de la tabla rechaza con «pending trigger events») sobre el estado ya re-keyeado.
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE messages ALTER CONSTRAINT messages_conversation_id_fkey NOT DEFERRABLE;
ALTER TABLE conversation_participants ALTER CONSTRAINT conversation_participants_conversation_id_fkey NOT DEFERRABLE;
ALTER TABLE conversation_participants ALTER CONSTRAINT conversation_participants_participant_id_fkey NOT DEFERRABLE;
ALTER TABLE conversations ALTER CONSTRAINT conversations_merged_into_fkey NOT DEFERRABLE;
