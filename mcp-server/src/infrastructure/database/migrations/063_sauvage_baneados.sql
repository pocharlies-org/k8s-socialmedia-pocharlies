-- CONTRACT: db.sauvage-admin.v1
-- 063: instantánea diaria de baneados de los dos grupos (INFRA-2500 S2).
--
-- La lista de expulsados la da el conector Telegram (GET /chats/:id/banned):
-- quién lo echó y cuándo. La web guarda una instantánea al día por grupo para
-- poder buscar y enseñar la ficha sin depender del conector en cada visita.
-- Sin nombres ni mensajes reales en el repo: los datos viven en la base.
CREATE TABLE IF NOT EXISTS sauvage_banned_snapshot (
  snapshot_at timestamptz NOT NULL,
  chat_id text NOT NULL,
  user_id text NOT NULL,
  username text,
  display_name text,
  kicked_by_id text,
  kicked_by_name text,
  kicked_by_username text,
  kicked_at timestamptz,
  PRIMARY KEY (snapshot_at, chat_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_sauvage_banned_snapshot_user
  ON sauvage_banned_snapshot (user_id, snapshot_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sauvage_admin') THEN
    GRANT SELECT, INSERT, DELETE ON sauvage_banned_snapshot TO sauvage_admin;
  ELSE
    RAISE NOTICE 'sauvage_admin no existe: crea el rol y repite los GRANT de docs/sauvage-admin.md';
  END IF;
END $$;
