-- migrate:no-transaction
-- 056 — paso 4 del dictamen DGX-2200: índices de messages.ingest_seq sin
-- bloquear la tabla. CONCURRENTLY no cabe en una transacción: la marca de la
-- primera línea hace que el runner (migrate.ts) los ejecute uno a uno en
-- autocommit, con su lock_timeout (SKIRM-261).
--
-- DROP antes de CREATE: una construcción interrumpida deja un índice INVALID
-- que un IF NOT EXISTS se saltaría para siempre en el reintento del Job.
--
-- idx_messages_ingest_seq sirve `ingest_seq > cursor` (after_seq, P2) y el
-- relleno; idx_messages_account_ingest_seq da MAX(ingest_seq) por cuenta (el
-- seq_cursor del latido, P2) desde el extremo del índice, sin seq scan.

DROP INDEX CONCURRENTLY IF EXISTS idx_messages_ingest_seq;
CREATE INDEX CONCURRENTLY idx_messages_ingest_seq ON messages (ingest_seq);
DROP INDEX CONCURRENTLY IF EXISTS idx_messages_account_ingest_seq;
CREATE INDEX CONCURRENTLY idx_messages_account_ingest_seq ON messages (account, ingest_seq);
