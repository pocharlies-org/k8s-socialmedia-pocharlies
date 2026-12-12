-- migrate:no-transaction
-- 056 — paso 4 del dictamen DGX-2200: índices de sync_seq sin bloquear las
-- tablas. CONCURRENTLY no cabe en una transacción: la marca de la primera
-- línea hace que el runner (migrate.ts) los ejecute uno a uno en autocommit,
-- con su lock_timeout (SKIRM-261).
--
-- DROP antes de CREATE: una construcción interrumpida deja un índice INVALID
-- que un IF NOT EXISTS se saltaría para siempre en el reintento del Job.
--
-- (account, sync_seq) en las dos tablas da el cursor por cuenta (seq_cursor
-- del latido, P2) desde el extremo del índice y sirve `after_seq` por cuenta;
-- messages (sync_seq) sirve `after_seq` sin cuenta y el relleno.

DROP INDEX CONCURRENTLY IF EXISTS idx_messages_sync_seq;
CREATE INDEX CONCURRENTLY idx_messages_sync_seq ON messages (sync_seq);
DROP INDEX CONCURRENTLY IF EXISTS idx_messages_account_sync_seq;
CREATE INDEX CONCURRENTLY idx_messages_account_sync_seq ON messages (account, sync_seq);
DROP INDEX CONCURRENTLY IF EXISTS idx_conversations_account_sync_seq;
CREATE INDEX CONCURRENTLY idx_conversations_account_sync_seq ON conversations (account, sync_seq);
