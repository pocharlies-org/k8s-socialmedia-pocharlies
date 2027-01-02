-- CONTRACT: db.sauvage-admin.v1
-- 065: decisiones de la web de Sauvage y auditoría (INFRA-2502, S4).
--
-- `sauvage_admin_decisions` guarda cada decisión de un admin (quién, cuándo,
-- qué, por qué, en qué grupos y con qué resultado). Es la tabla propia de
-- auditoría acordada con INFRA-2496; `savage_actions` sigue siendo la única
-- verdad de la pasada de fotos (aquí se escribe su fila decision/ban/dm con
-- las funciones de abajo, sin dar acceso directo a la tabla cruda).
-- `moderation_audit` se escribe con dos funciones acotadas a los dos grupos de
-- Sauvage: abrir la fila antes de mutar y cerrarla con el resultado.
--
-- EXPAND only, idempotente. El rol `sauvage_admin` lo crea el operador.

-- Cuenta eliminada de Telegram: la web no ofrece «Avisar» (no se puede entregar).
ALTER TABLE sauvage_members_cache ADD COLUMN IF NOT EXISTS is_deleted boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS sauvage_admin_decisions (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  actor_id bigint NOT NULL,
  actor_name text,
  actor_username text,
  target_user_id bigint NOT NULL,
  action text NOT NULL CHECK (action IN ('se_queda', 'avisar', 'echar', 'dejar_volver', 'que_siga_fuera', 'cambiar_se_queda')),
  kinds text[] NOT NULL DEFAULT '{}',
  reason text,
  text text,
  chat_ids text[] NOT NULL DEFAULT '{}',
  outcome text NOT NULL DEFAULT 'pending',
  error text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_sauvage_admin_decisions_target
  ON sauvage_admin_decisions (target_user_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_sauvage_admin_decisions_at
  ON sauvage_admin_decisions (at DESC);

-- Escribe una fila en `savage_actions` (tabla cruda del bot de verificación)
-- sin conceder permisos generales sobre ella. Solo acciones conocidas.
CREATE OR REPLACE FUNCTION sauvage_admin_add_savage_action(
  p_user_id text,
  p_action text,
  p_confirmed boolean,
  p_motivo text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_user_id IS NULL OR p_user_id !~ '^[0-9]{1,20}$' THEN
    RAISE EXCEPTION 'sauvage_admin: user_id invalido';
  END IF;
  IF p_action NOT IN ('decision', 'ban', 'unban', 'add', 'dm', 'candidato', 'pendiente', 'cancelacion', 'omitido', 'link', 'confirmado') THEN
    RAISE EXCEPTION 'sauvage_admin: accion invalida';
  END IF;
  INSERT INTO savage_actions (user_id, action, at, confirmed, motivo)
  VALUES (p_user_id, p_action, clock_timestamp(), coalesce(p_confirmed, false), p_motivo);
END;
$$;

-- Abre una fila en moderation_audit solo para los dos grupos de Sauvage y
-- acciones de moderación que hace la web (ban/unban). Devuelve el id.
CREATE OR REPLACE FUNCTION sauvage_admin_moderation_open(
  p_actor text,
  p_chat_id text,
  p_target text,
  p_action text,
  p_reason text
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id bigint;
BEGIN
  IF p_chat_id NOT IN ('-1003365295248', '-1003672565710') THEN
    RAISE EXCEPTION 'sauvage_admin: chat fuera de Sauvage';
  END IF;
  IF p_action NOT IN ('ban', 'unban') THEN
    RAISE EXCEPTION 'sauvage_admin: accion de moderacion invalida';
  END IF;
  IF p_target IS NULL OR p_target !~ '^[0-9]{1,20}$' THEN
    RAISE EXCEPTION 'sauvage_admin: target invalido';
  END IF;
  INSERT INTO moderation_audit
    (actor, account_id, platform, chat_id, target_user_id, action, reason, outcome)
  VALUES
    (p_actor, 'telegram:professional', 'telegram', p_chat_id, p_target, p_action, p_reason, 'pending')
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION sauvage_admin_moderation_close(
  p_id bigint,
  p_outcome text,
  p_telegram_error text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE moderation_audit
     SET outcome = coalesce(nullif(p_outcome, ''), 'error'),
         telegram_error = p_telegram_error
   WHERE id = p_id
     AND chat_id IN ('-1003365295248', '-1003672565710');
END;
$$;

REVOKE ALL ON FUNCTION
  sauvage_admin_add_savage_action(text, text, boolean, text),
  sauvage_admin_moderation_open(text, text, text, text, text),
  sauvage_admin_moderation_close(bigint, text, text)
FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sauvage_admin') THEN
    GRANT USAGE ON SCHEMA public TO sauvage_admin;
    GRANT SELECT, INSERT, UPDATE ON sauvage_admin_decisions TO sauvage_admin;
    GRANT USAGE, SELECT ON SEQUENCE sauvage_admin_decisions_id_seq TO sauvage_admin;
    GRANT EXECUTE ON FUNCTION
      sauvage_admin_add_savage_action(text, text, boolean, text),
      sauvage_admin_moderation_open(text, text, text, text, text),
      sauvage_admin_moderation_close(bigint, text, text)
    TO sauvage_admin;
  ELSE
    RAISE NOTICE 'sauvage_admin no existe: crea el rol y repite los GRANT de docs/sauvage-admin.md';
  END IF;
END $$;
