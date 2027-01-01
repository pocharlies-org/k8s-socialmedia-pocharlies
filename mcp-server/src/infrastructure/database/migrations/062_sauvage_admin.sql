-- CONTRACT: db.sauvage-admin.v1
-- 062: web de Sauvage para admins (INFRA-2497 S1).
--
-- El rol `sauvage_admin` (que usan la web y su proceso interno) NO se crea aquí:
-- el usuario de migraciones (whatsappmcp) no tiene CREATEROLE. Lo crea una vez
-- el operador y le pone la contraseña del item `sauvage-admin` (runbook:
-- docs/sauvage-admin.md). Este script crea las vistas y las tablas propias y
-- concede los permisos si el rol ya existe; si todavía no existe deja un NOTICE
-- y la aplicación no arranca hasta que el operador lo cree y repita la concesión
-- (bloque idempotente al final del runbook).
--
-- La tabla `messages` tiene también mensajes personales: `sauvage_admin` NO
-- recibe permiso sobre ella, solo sobre `sauvage_messages`, que filtra por los
-- dos grupos de Sauvage (verificado -1003365295248 y abierto -1003672565710).
-- Prueba automática: apps/sauvage-admin/test/migration-role.test.mjs.

CREATE OR REPLACE VIEW sauvage_messages AS
SELECT
  m.id,
  m.conversation_id,
  m.account,
  m.wa_message_id,
  m.external_id,
  m.sender_wa_id,
  m.wa_timestamp,
  m.content,
  m.message_type,
  m.is_deleted,
  m.is_forwarded,
  m.metadata->>'topic_id' AS topic_id,
  m.metadata->>'telegram_message_id' AS telegram_message_id,
  m.metadata->>'sender_name' AS sender_name,
  m.status
FROM messages m
WHERE m.conversation_id IN (
  'tg_-1003365295248',
  'professional:tg_-1003365295248',
  'tg_-1003672565710',
  'professional:tg_-1003672565710'
);

CREATE OR REPLACE VIEW sauvage_verdicts AS
SELECT
  v.account,
  v.user_id,
  v.verdict,
  v.raw_text,
  v.audited_at
FROM savage_verdicts v;

-- Último veredicto de siempre por persona (el que usa la moderación).
CREATE OR REPLACE VIEW sauvage_latest_verdicts AS
SELECT DISTINCT ON (v.user_id)
  v.user_id,
  v.account,
  v.verdict,
  v.raw_text,
  v.audited_at
FROM savage_verdicts v
WHERE v.account = 'professional'
ORDER BY v.user_id, v.audited_at DESC;

CREATE OR REPLACE VIEW sauvage_actions AS
SELECT
  a.user_id,
  a.action,
  a.at,
  a.confirmed,
  a.motivo
FROM savage_actions a;

CREATE OR REPLACE VIEW sauvage_pasadas AS
SELECT
  p.id,
  p.account,
  p.pasada_at
FROM savage_pasadas p;

CREATE OR REPLACE VIEW sauvage_moderation_audit AS
SELECT
  a.id,
  a.ts,
  a.actor,
  a.account_id,
  a.chat_id,
  a.target_user_id,
  a.action,
  a.reason,
  a.outcome
FROM moderation_audit a
WHERE a.chat_id IN ('-1003365295248', '-1003672565710');

-- Tablas propias de la web (el rol sauvage_admin escribe solo aquí).

CREATE TABLE sauvage_admin_sessions (
  id text PRIMARY KEY,
  telegram_user_id bigint NOT NULL,
  username text,
  display_name text,
  login_method text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  ip text,
  user_agent text
);

CREATE TABLE sauvage_admin_access_log (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  telegram_user_id bigint,
  method text NOT NULL,
  path text NOT NULL,
  status integer NOT NULL,
  ip text,
  user_agent text,
  detail text
);

CREATE TABLE sauvage_admin_audit (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor_telegram_id bigint NOT NULL,
  actor_username text,
  actor_name text,
  action text NOT NULL,
  target_user_id bigint,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE sauvage_admin_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by bigint
);

-- Instantánea de los miembros del grupo verificado, escrita por el proceso
-- interno al refrescar desde el conector.
CREATE TABLE sauvage_members_cache (
  user_id bigint PRIMARY KEY,
  username text,
  display_name text,
  is_bot boolean NOT NULL DEFAULT false,
  is_admin boolean NOT NULL DEFAULT false,
  fetched_at timestamptz NOT NULL DEFAULT now()
);

-- Personas que ya no salen por un motivo (hoy: presentación «se quedan todos
-- los de ahora»). No es la decisión de foto: esa vive en savage_actions.
CREATE TABLE sauvage_admin_exemptions (
  user_id bigint NOT NULL,
  kind text NOT NULL DEFAULT 'presentacion',
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by bigint,
  PRIMARY KEY (user_id, kind)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sauvage_admin') THEN
    GRANT USAGE ON SCHEMA public TO sauvage_admin;
    GRANT SELECT ON
      sauvage_messages,
      sauvage_verdicts,
      sauvage_latest_verdicts,
      sauvage_actions,
      sauvage_pasadas,
      sauvage_moderation_audit
    TO sauvage_admin;
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      sauvage_admin_sessions,
      sauvage_admin_access_log,
      sauvage_admin_audit,
      sauvage_admin_settings,
      sauvage_members_cache,
      sauvage_admin_exemptions
    TO sauvage_admin;
    GRANT USAGE, SELECT ON SEQUENCE
      sauvage_admin_access_log_id_seq,
      sauvage_admin_audit_id_seq
    TO sauvage_admin;
  ELSE
    RAISE NOTICE 'sauvage_admin no existe: crea el rol y repite los GRANT de docs/sauvage-admin.md antes de arrancar la web';
  END IF;
END $$;
