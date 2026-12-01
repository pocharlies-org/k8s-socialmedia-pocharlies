-- DGX-2032: el ruteo viejo del webhook (DGX-2028) metió los hilos de barbelpapis bajo
-- ig_skirmshop_thread_… con account='professional' y account_id='instagram:skirmshop'.
-- El panel los contaba como skirmshop y el badge de cuenta nunca salía (barbelpapis conv=0).
-- Re-key de los hilos cuyo id lleva el id propio de barbelpapis (17841463712974291).
-- Idempotente: la segunda pasada no encuentra filas. Las FK son NO ACTION no diferibles
-- (medido en prod) y re-keyear padre e hijos a la vez las viola en cualquier orden, así que
-- se apagan los triggers de las cuatro tablas durante el re-key (el Job de migrate es dueño
-- de las tablas; el DDL va en la misma transacción y se reenciende abajo).
ALTER TABLE messages DISABLE TRIGGER ALL;
ALTER TABLE conversation_participants DISABLE TRIGGER ALL;
ALTER TABLE participants DISABLE TRIGGER ALL;
ALTER TABLE conversations DISABLE TRIGGER ALL;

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

ALTER TABLE conversations ENABLE TRIGGER ALL;
ALTER TABLE participants ENABLE TRIGGER ALL;
ALTER TABLE conversation_participants ENABLE TRIGGER ALL;
ALTER TABLE messages ENABLE TRIGGER ALL;
