-- 061 — «Vaciar chat», Favoritos y listas de chats (MSG-64).
--
-- Vaciar chat: la consola marca aquí la fecha y sus lecturas de mensajes filtran
-- `wa_timestamp > cleared_at`. No se borra ninguna fila de `messages`; un mensaje viejo
-- reingestado (wa_timestamp <= cleared_at) no aparece. La conversación sigue en la lista.
-- Es distinto de `chat_deleted_at` (060), que esconde la conversación hasta un mensaje nuevo.
--
-- Favoritos y listas son de Messages+ (Baileys 7.1.0 no tiene favorito de chat y sus etiquetas
-- son de WhatsApp Business; mtcute 0.29.7 no tiene favorito de chat y sus carpetas no son las
-- listas de la consola): la pantalla dice que no se ven en el teléfono.
--
-- EXPAND only, idempotente. Bajada: DROP TABLE chat_list_items, chat_lists, conversation_favorites;
-- ALTER TABLE conversations DROP COLUMN IF EXISTS cleared_at;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMPTZ;

-- Favoritos: un chat está en favoritos si tiene fila.
CREATE TABLE IF NOT EXISTS conversation_favorites (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Listas de chats de Messages+: su nombre visible y los chats que llevan dentro.
CREATE TABLE IF NOT EXISTS chat_lists (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS chat_list_items (
  list_id         TEXT NOT NULL REFERENCES chat_lists(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  added_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (list_id, conversation_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_list_items_conversation
  ON chat_list_items (conversation_id);
