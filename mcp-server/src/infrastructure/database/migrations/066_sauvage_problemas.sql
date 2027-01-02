-- CONTRACT: db.sauvage-admin.v1
-- 066: problemas de los dos grupos (INFRA-2501, S3).
--
-- Tablas propias del rol `sauvage_admin`: el repaso diario de problemas de
-- los temas generales de los dos grupos de Sauvage y sus hallazgos. Aditivas:
-- no tocan nada existente. Si el rol ya existe, se le conceden los permisos
-- aquí (si no, el runbook de docs/sauvage-admin.md los repite).

CREATE TABLE IF NOT EXISTS sauvage_problem_runs (
  day date PRIMARY KEY,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'partial', 'error')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  model text,
  prompt_version text NOT NULL,
  total_messages integer NOT NULL DEFAULT 0,
  classified_messages integer NOT NULL DEFAULT 0,
  findings integer NOT NULL DEFAULT 0,
  error text,
  notified_at timestamptz
);

CREATE TABLE IF NOT EXISTS sauvage_problem_findings (
  id bigserial PRIMARY KEY,
  day date NOT NULL,
  conversation_id text NOT NULL,
  message_id bigint NOT NULL,
  wa_message_id text,
  telegram_message_id text,
  topic_id text,
  sender_wa_id text,
  sender_name text,
  message_text text NOT NULL,
  message_at timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('insulto_acoso', 'publicidad', 'spam', 'competencia', 'privado_sin_permiso', 'otro')),
  verdict text NOT NULL CHECK (verdict IN ('problema', 'dudoso')),
  reason text NOT NULL,
  model text,
  prompt_version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (day, conversation_id, message_id, kind)
);

CREATE INDEX IF NOT EXISTS sauvage_problem_findings_day_chat
  ON sauvage_problem_findings (day, conversation_id, message_at);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sauvage_admin') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      sauvage_problem_runs,
      sauvage_problem_findings
    TO sauvage_admin;
    GRANT USAGE, SELECT ON SEQUENCE sauvage_problem_findings_id_seq TO sauvage_admin;
  ELSE
    RAISE NOTICE 'sauvage_admin no existe: crea el rol y repite los GRANT de docs/sauvage-admin.md antes de arrancar la web';
  END IF;
END $$;
