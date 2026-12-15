-- 054 — índices trigram para la búsqueda `from:` de dgx-messages (DGX-2127). EXPAND only.
-- Los tres de name/push_name/phone existían SOLO en vivo (creados a mano; ningún despliegue
-- los creaba): este fichero los hace reproducibles desde cero. El de `id` es nuevo: la
-- búsqueda resuelve ahora al remitente con `id ILIKE` — medido el 08-12: 0 mensajes cuyo
-- sender_wa_id no tenga fila en participants, así que equivale a la antigua rama sobre
-- m.sender_wa_id y sigue encontrando los ids numéricos de Telegram (phone vacío).
-- migrate.ts corre toda la pasada en UNA transacción (BEGIN/COMMIT, SKIRM-261), así que
-- CREATE INDEX CONCURRENTLY es imposible aquí («cannot run inside a transaction block»);
-- no hace falta: participants son ~17k filas (bloqueo SHARE de milisegundos) y nunca se
-- toca messages (1,03M filas). Idempotente: en vivo los tres ya existen → IF NOT EXISTS.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS participants_name_trgm
  ON participants USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS participants_pushname_trgm
  ON participants USING gin (push_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS participants_phone_trgm
  ON participants USING gin (phone gin_trgm_ops);
CREATE INDEX IF NOT EXISTS participants_id_trgm
  ON participants USING gin (id gin_trgm_ops);
