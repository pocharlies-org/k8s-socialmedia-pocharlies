-- DGX-2032: la 051 re-keyea los hilos barbelpapis ruteados como skirmshop, pero su guarda
-- NOT EXISTS deja el gemelo viejo del hilo que un evento vivo ya creó bien
-- (medido: ig_skirmshop_thread_1363018485731417-17841463712974291 sigue vivo junto a su
-- destino ig_barbelpapis_…). Esta migración fusiona ese caso: los duplicados se borran y el
-- resto se mueve al destino existente. Idempotente: sin gemelo viejo, no encuentra filas.
CREATE TEMP TABLE rekey_m ON COMMIT DROP AS
SELECT
  id,
  replace(id, 'ig_skirmshop_thread_', 'ig_barbelpapis_thread_') AS new_id
FROM conversations c
WHERE id LIKE 'ig_skirmshop_thread_%'
  AND (id LIKE '%-17841463712974291' OR id LIKE 'ig_skirmshop_thread_17841463712974291-%')
  AND EXISTS (SELECT 1 FROM conversations t WHERE t.id = replace(c.id, 'ig_skirmshop_thread_', 'ig_barbelpapis_thread_'));

-- Participantes enlazados solo por los gemelos viejos (el destino ya tiene los suyos).
CREATE TEMP TABLE rekey_parts_m ON COMMIT DROP AS
SELECT DISTINCT
  cp.participant_id AS old_id,
  replace(cp.participant_id, 'ig_skirmshop_', 'ig_barbelpapis_') AS new_id
FROM conversation_participants cp
JOIN rekey_m r ON r.id = cp.conversation_id
WHERE NOT EXISTS (
  SELECT 1 FROM conversation_participants o
  WHERE o.participant_id = cp.participant_id
    AND o.conversation_id NOT IN (SELECT id FROM rekey_m)
);

-- Duplicados (mismo mensaje / mismo enlace ya en el destino): se borra el viejo.
DELETE FROM messages m
WHERE m.conversation_id IN (SELECT id FROM rekey_m)
  AND EXISTS (
    SELECT 1 FROM messages t
    WHERE t.wa_message_id = replace(m.wa_message_id, 'ig_skirmshop_', 'ig_barbelpapis_')
  );

DELETE FROM conversation_participants cp
WHERE cp.conversation_id IN (SELECT id FROM rekey_m)
  AND EXISTS (
    SELECT 1 FROM conversation_participants t
    WHERE t.conversation_id = replace(cp.conversation_id, 'ig_skirmshop_thread_', 'ig_barbelpapis_thread_')
      AND t.participant_id = COALESCE(
        (SELECT rp.new_id FROM rekey_parts_m rp WHERE rp.old_id = cp.participant_id),
        cp.participant_id
      )
  );

UPDATE messages m SET
  conversation_id = r.new_id,
  wa_message_id = replace(m.wa_message_id, 'ig_skirmshop_', 'ig_barbelpapis_'),
  sender_wa_id = replace(m.sender_wa_id, 'ig_skirmshop_', 'ig_barbelpapis_'),
  account = 'personal',
  account_id = 'instagram:barbelpapis',
  metadata = jsonb_set(m.metadata, '{instagram_account}', '"barbelpapis"'::jsonb)
FROM rekey_m r
WHERE m.conversation_id = r.id;

UPDATE conversation_participants cp SET
  conversation_id = r.new_id,
  participant_id = COALESCE(
    (SELECT rp.new_id FROM rekey_parts_m rp WHERE rp.old_id = cp.participant_id),
    cp.participant_id
  )
FROM rekey_m r
WHERE cp.conversation_id = r.id;

DELETE FROM participants p
WHERE p.id IN (SELECT old_id FROM rekey_parts_m);

DELETE FROM conversations c
WHERE c.id IN (SELECT id FROM rekey_m);
