-- 057 — idempotencia de envío en el servidor (DGX-2200 P2, DGX-2212 decisión 4).
--
-- dgx-messages guarda aquí el resultado de cada POST .../send que llega con
-- `idempotency_key` (el UUID que el composer genera al pulsar Enviar y reusa en
-- «Reintentar»): un reintento con la misma clave devuelve lo guardado y no vuelve
-- a llamar al conector. Vale para todas las plataformas; la de WhatsApp en el
-- conector (whatsapp_send_attempts, 010) sigue igual. Contrato del lector:
-- http.dgx-messages.send-idempotency.v1 (CONTRACTS.yaml de dgx-messages); el de
-- la tabla: db.social-send-idempotency.v1 (aquí).
-- CONTRACT: db.social-send-idempotency.v1
--
--   status: en_curso (tomada, el envío está saliendo), enviado (con `result`, lo
--           que se devuelve en el reintento) o incierto (504, 409 del conector,
--           cualquier error: el cliente puede reintentar con la misma clave).
--   Un en_curso con updated_at de más de 5 min lo retoma el reintento (lo decide
--   dgx-messages, no la tabla).
--
-- Solo catálogo: una tabla nueva, vacía. dgx-messages escribe en whatsappmcp
-- con el rol `whatsappmcp`, dueño de todas las tablas y el mismo que aplica las
-- migraciones, así que no hace falta ningún GRANT. Sin la tabla, dgx-messages
-- envía como antes; con ella la ve en su próximo sondeo (cada 5 min por proceso).
--
-- Sin caducidad: el dictamen (nota-cto-arquitectura-offline.md de DGX-2212) no la
-- pide; una fila por envío con clave. Un barrido, si hiciera falta, lo dictamina cto.
--
-- Bajada (el ledger solo sube; esto es lo que se ejecuta para revertir 057):
--   DROP TABLE IF EXISTS social_send_idempotency;
--   DELETE FROM schema_migrations WHERE version = '057_social_send_idempotency.sql';

CREATE TABLE IF NOT EXISTS social_send_idempotency (
  account_id      text        NOT NULL,
  idempotency_key text        NOT NULL,
  conversation_id text        NOT NULL,
  status          text        NOT NULL DEFAULT 'en_curso'
                              CHECK (status IN ('en_curso', 'enviado', 'incierto')),
  result          jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, idempotency_key)
);
