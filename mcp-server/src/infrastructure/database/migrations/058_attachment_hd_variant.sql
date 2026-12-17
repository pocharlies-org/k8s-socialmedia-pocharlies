-- migrate:always-run
-- 058 — variante HD de los adjuntos (DGX-2269).
--
-- WhatsApp sube vídeo/imagen en HD como dos mensajes: el normal y un hijo
-- (`associatedChildMessage`) enlazado por `messageContextInfo.messageAssociation`
-- (associationType 5 = vídeo, 10 = imagen) con `parentMessageKey.id` del padre.
-- El conector ya no crea fila para ese hijo: guarda su adjunto en el padre con
-- `variant='hd'` (el normal queda con variant NULL). Esta migración:
--   1) añade la columna `attachments.variant`;
--   2) normaliza los hijos HD ya guardados (191 al 17-12): mueve su adjunto al
--      mensaje padre como variant='hd' (rellenando duration_seconds con la del
--      normal si falta) y marca el hijo con `metadata.hd_variant_of` para que la
--      consola no pinte una tarjeta suelta. NO borra mensajes ni adjuntos: el
--      movimiento es un UPDATE de message_id y el resto se queda como estaba.
-- Sin padre en la base o sin adjunto que mover: el hijo se queda visible tal cual.
-- Idempotente: los pares ya marcados y los padres que ya tienen HD se saltan.
--
-- Bajada:
--   ALTER TABLE attachments DROP COLUMN IF EXISTS variant;
--   UPDATE messages SET metadata = metadata - 'hd_variant_of' WHERE metadata ? 'hd_variant_of';
--   DELETE FROM schema_migrations WHERE version = '058_attachment_hd_variant.sql';
--   (los adjuntos movidos siguen en el padre; revertir el movimiento exigiría
--    reconstruir message_id desde metadata.hd_variant_of antes de borrarla).

ALTER TABLE attachments ADD COLUMN IF NOT EXISTS variant text;

WITH candidates AS (
  SELECT p.wa_message_id,
         COALESCE(
           p.message_payload->'messageContextInfo'->'messageAssociation',
           p.message_payload->'associatedChildMessage'->'message'->'messageContextInfo'->'messageAssociation'
         ) AS assoc
    FROM whatsapp_message_payloads p
   WHERE p.message_payload ? 'associatedChildMessage'
),
pairs AS (
  SELECT child.id AS child_id,
         parent.id AS parent_id,
         parent.wa_message_id AS parent_wa_id
    FROM candidates c
    JOIN messages child ON child.wa_message_id = c.wa_message_id
    JOIN messages parent
      ON parent.account = child.account
     AND parent.platform = child.platform
     AND parent.wa_message_id = CASE
           WHEN child.account = 'personal' THEN c.assoc->'parentMessageKey'->>'id'
           WHEN left(c.assoc->'parentMessageKey'->>'id', length(child.account) + 1) = child.account || ':'
             THEN c.assoc->'parentMessageKey'->>'id'
           ELSE child.account || ':' || (c.assoc->'parentMessageKey'->>'id')
         END
   WHERE (c.assoc->>'associationType') IN ('5', '10')
     AND NULLIF(c.assoc->'parentMessageKey'->>'id', '') IS NOT NULL
     AND child.id <> parent.id
     AND NOT (COALESCE(child.metadata, '{}'::jsonb) ? 'hd_variant_of')
),
moved AS (
  UPDATE attachments a
     SET message_id = p.parent_id,
         variant = 'hd',
         duration_seconds = COALESCE(a.duration_seconds, (
           SELECT n.duration_seconds FROM attachments n
            WHERE n.message_id = p.parent_id AND COALESCE(n.variant, '') <> 'hd'
              AND n.duration_seconds IS NOT NULL
            ORDER BY n.id LIMIT 1))
    FROM pairs p
   WHERE a.message_id = p.child_id
     AND NOT EXISTS (
       SELECT 1 FROM attachments h WHERE h.message_id = p.parent_id AND h.variant = 'hd')
  RETURNING a.id
)
UPDATE messages m
   SET metadata = COALESCE(m.metadata, '{}'::jsonb)
         || jsonb_build_object('hd_variant_of', p.parent_wa_id)
  FROM pairs p
 WHERE m.id = p.child_id
   AND (
     -- moved here (parent had no HD, child had the copy) or already merged.
     (NOT EXISTS (SELECT 1 FROM attachments h WHERE h.message_id = p.parent_id AND h.variant = 'hd')
      AND EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = p.child_id))
     OR (EXISTS (SELECT 1 FROM attachments h WHERE h.message_id = p.parent_id AND h.variant = 'hd')
         AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = p.child_id))
   );
