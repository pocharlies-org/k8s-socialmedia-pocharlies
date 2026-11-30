-- DGX-1999 (Dani 29-11): política de notificaciones iOS por chat.
-- chat_id = el conversationId del evento NATS (jid de WhatsApp o id de chat de Telegram).
-- Sin fila = silent (no se notifica nada). `digest` lo consume el CronJob digest-notificaciones.
CREATE TABLE IF NOT EXISTS notification_policies (
  chat_id      TEXT PRIMARY KEY,
  mode         TEXT NOT NULL CHECK (mode IN ('instant', 'silent', 'digest')),
  coalesce_s   INTEGER NOT NULL DEFAULT 0 CHECK (coalesce_s >= 0 AND coalesce_s <= 3600),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
