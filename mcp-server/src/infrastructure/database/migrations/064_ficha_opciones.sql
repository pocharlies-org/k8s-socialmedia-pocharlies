-- CONTRACT: db.ficha-opciones.v1
-- 064 — Opciones de la Ficha completa (MSG-65): Estilo del chat, Guardar en Fotos,
-- Destacados de mensajes, Chat limitado, Restringir chat por dispositivo y WebAuthn.
--
-- Todas son de Messages+ (la consola), no de la red social: no viajan a WhatsApp,
-- Telegram ni Instagram y la otra persona no las ve. `conversation_chat_limited` la
-- cumple la consola en el servidor (la IA no lee el chat, no se exporta ni se guarda
-- en Fotos; las fotos y vídeos siguen viéndose en el hilo y en Archivos) y el emisor de avisos
-- calla nombre y texto si el chat está
-- restringido en algún dispositivo.
--
-- EXPAND only, idempotente. Bajada: DROP TABLE dispositivo_sesiones,
-- dispositivo_credenciales, dispositivos_restringidos, message_highlights,
-- conversation_chat_limited, conversation_save_to_photos, chat_styles;

-- Estilo del chat: fondo (azul|verde|arena|noche o vacío) y color de tus mensajes (#RRGGBB o vacío).
CREATE TABLE IF NOT EXISTS chat_styles (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  background      TEXT NOT NULL DEFAULT '',
  bubble_color    TEXT NOT NULL DEFAULT '',
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Guardar en Fotos: default | always | never.
CREATE TABLE IF NOT EXISTS conversation_save_to_photos (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  mode            TEXT NOT NULL DEFAULT 'default' CHECK (mode IN ('default', 'always', 'never')),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Chat limitado: con limited = true la IA no lee el chat, no se exporta y sus medios no se descargan.
CREATE TABLE IF NOT EXISTS conversation_chat_limited (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  limited         BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Destacados de mensajes de Messages+ (no la estrella de WhatsApp): una fila por mensaje.
-- message_id toma el tipo de messages.id: uuid en instalaciones UUID y bigint en las del autor.
DO $highlights$
DECLARE
  id_type text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod) INTO id_type
  FROM pg_attribute a
  WHERE a.attrelid = 'messages'::regclass AND a.attname = 'id' AND NOT a.attisdropped;
  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS message_highlights ('
    '  message_id      %s NOT NULL REFERENCES messages(id) ON DELETE CASCADE,'
    '  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,'
    '  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),'
    '  PRIMARY KEY (message_id)'
    ')', id_type);
END $highlights$;

CREATE INDEX IF NOT EXISTS idx_message_highlights_conversation
  ON message_highlights (conversation_id);

-- Restringir chat: oculta el chat SOLO en ese dispositivo. El aviso push calla nombre y texto.
CREATE TABLE IF NOT EXISTS dispositivos_restringidos (
  dispositivo_id  TEXT NOT NULL,
  account_id      TEXT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (dispositivo_id, conversation_id)
);

CREATE INDEX IF NOT EXISTS idx_dispositivos_restringidos_conversation
  ON dispositivos_restringidos (conversation_id);

-- Claves WebAuthn (Touch ID o llave) dadas de alta por dispositivo para abrir Chats restringidos.
CREATE TABLE IF NOT EXISTS dispositivo_credenciales (
  dispositivo_id TEXT NOT NULL,
  credential_id  TEXT NOT NULL,
  public_key     BYTEA NOT NULL,
  sign_count     BIGINT NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at   TIMESTAMPTZ,
  PRIMARY KEY (dispositivo_id, credential_id)
);

-- Sesiones cortas de dispositivo: solo se guarda el sha256 del token, nunca el token en claro.
CREATE TABLE IF NOT EXISTS dispositivo_sesiones (
  token_hash     TEXT PRIMARY KEY,
  dispositivo_id TEXT NOT NULL,
  expires_at     TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dispositivo_sesiones_expira
  ON dispositivo_sesiones (expires_at);
