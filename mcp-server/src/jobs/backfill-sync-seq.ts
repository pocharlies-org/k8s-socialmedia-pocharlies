// DGX-2200 P1, paso 5 del dictamen (ampliado por DGX-2212): numera sync_seq de
// las conversaciones y los mensajes anteriores a la migración 055. Corre como
// Job PostSync whatsapp-mcp-backfill-sync-seq: fuera del PreSync, que tiene
// 300 s (SKIRM-261), y sin bloquear la ingesta.
//
// Lo viejo recibe 1..N por debajo del arranque de la secuencia
// (pg_sequences.start_value): primero las conversaciones y luego los mensajes,
// cada tabla en orden (created_at, id). Nada viejo queda por encima de un
// cambio nuevo. El UPDATE solo nombra sync_seq, así que el trigger de la 055 no
// entra y no sale ningún aviso. Cada lote es su propia transacción corta
// (autocommit), y no sale mientras el WAL sin archivar o retenido por slots
// pase de 1 GiB.
//
// Reanudable: lo ya numerado está por debajo del arranque y sigue ese mismo
// orden, así que el siguiente número es max(sync_seq < arranque) + 1. Sin
// filas NULL sale con una consulta: por eso puede correr en cada sync.
import { Client } from 'pg';

// Each row is a non-HOT update in every index of messages: 1.04M rows wrote
// 7.6 GB of WAL in 294 s on the scratch copy (11 indexes; prod has 21). The
// shared cluster's WAL volume is 20 Gi with max_wal_size 16 GB: Postgres keeps
// up to ~16 GB between checkpoints, so what this job may add on top — WAL not
// yet archived or held by a replication slot — stays under 1 GiB of the ~4 GiB
// left. Before every batch it waits until that drops below the limit.
const MAX_RETAINED_WAL = 1024 ** 3;

const SEGMENT_NAME = /^[0-9A-F]{24}$/;

/** WAL the server cannot recycle yet: ready-but-unarchived segments, or what a slot retains. */
export function retainedWalBytes(wal: {
  current: string;
  archived: string | null;
  segment: number;
  slotLag: number | null;
}): number {
  const segno = (name: string): number =>
    parseInt(name.slice(8, 16), 16) * (2 ** 32 / wal.segment) + parseInt(name.slice(16, 24), 16);
  const archiveLag =
    wal.archived && SEGMENT_NAME.test(wal.archived)
      ? (segno(wal.current) - segno(wal.archived) - 1) * wal.segment
      : 0;
  return Math.max(archiveLag, wal.slotLag ?? 0, 0);
}

async function readRetainedWal(client: Client): Promise<number> {
  // All readable by the plain application role (measured on prod 12-12).
  const { rows } = await client.query(
    `SELECT pg_walfile_name(pg_current_wal_lsn()) AS current,
            (SELECT last_archived_wal FROM pg_stat_archiver) AS archived,
            (SELECT setting::bigint FROM pg_settings WHERE name = 'wal_segment_size') AS segment,
            (SELECT max(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) FROM pg_replication_slots) AS slot_lag`
  );
  const r = rows[0];
  return retainedWalBytes({
    current: r.current,
    archived: r.archived,
    segment: Number(r.segment),
    slotLag: r.slot_lag === null ? null : Number(r.slot_lag),
  });
}

/** Holds the next batch while retained WAL is over the limit. */
export async function waitForWal(
  read: () => Promise<number>,
  maxBytes: number,
  waitMs: number
): Promise<void> {
  for (let retained = await read(); retained > maxBytes; retained = await read()) {
    console.log(`sync_seq backfill: ${retained} bytes of WAL retained, waiting for archiving`);
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
}

// Conversations first, then messages: the order the numbers are handed out in.
const TABLES = ['conversations', 'messages'] as const;

/** Numbers every NULL sync_seq; returns how many rows it numbered. */
export async function runSyncSeqBackfill(
  client: Client,
  batch = Number(process.env.SYNC_SEQ_BACKFILL_BATCH ?? 5000),
  maxRetainedWal = MAX_RETAINED_WAL,
  waitMs = 30_000
): Promise<number> {
  if (!Number.isInteger(batch) || batch < 1)
    throw new Error('SYNC_SEQ_BACKFILL_BATCH must be a positive integer');
  const { rows } = await client.query(
    `SELECT s.start_value::bigint AS start,
            greatest((SELECT max(sync_seq) FROM conversations WHERE sync_seq < s.start_value),
                     (SELECT max(sync_seq) FROM messages WHERE sync_seq < s.start_value), 0) AS done,
            (SELECT count(*) FROM conversations WHERE sync_seq IS NULL) AS conversations,
            (SELECT count(*) FROM messages WHERE sync_seq IS NULL) AS messages
       FROM pg_sequences s
      WHERE s.schemaname = 'public' AND s.sequencename = 'social_sync_seq'`
  );
  if (!rows.length) throw new Error('social_sync_seq missing: migration 055 not applied');
  const start = BigInt(rows[0].start);
  let next = BigInt(rows[0].done);
  const pending = BigInt(rows[0].conversations) + BigInt(rows[0].messages);
  if (pending === 0n) return 0;
  if (next + pending >= start)
    throw new Error(`no room below the sequence start ${start} for ${pending} rows after ${next}`);

  let numbered = 0;
  for (const table of TABLES) {
    const count = BigInt(rows[0][table]);
    if (count === 0n) continue;
    // One sort of the pending rows fixes their numbers; each batch is then a
    // primary-key update. The temp table lives only on this session.
    await client.query(
      `CREATE TEMP TABLE sync_seq_plan AS
         SELECT id, $1::bigint + row_number() OVER (ORDER BY created_at, id) AS seq
           FROM ${table} WHERE sync_seq IS NULL`,
      [next.toString()]
    );
    await client.query('CREATE INDEX ON sync_seq_plan (seq)');
    for (let from = next + 1n; from <= next + count; from += BigInt(batch)) {
      await waitForWal(() => readRetainedWal(client), maxRetainedWal, waitMs);
      const moved = await client.query(
        `UPDATE ${table} t SET sync_seq = p.seq
           FROM sync_seq_plan p
          WHERE p.seq >= $1 AND p.seq < $2 AND t.id = p.id AND t.sync_seq IS NULL`,
        [from.toString(), (from + BigInt(batch)).toString()]
      );
      numbered += moved.rowCount ?? 0;
      console.log(`sync_seq backfill: ${table} ${numbered}/${pending}`);
    }
    await client.query('DROP TABLE sync_seq_plan');
    next += count;
  }
  return numbered;
}

if (require.main === module) {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  (async () => {
    try {
      if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is unset');
      await client.connect();
      const t0 = Date.now();
      const numbered = await runSyncSeqBackfill(client);
      console.log(`sync_seq backfill done: ${numbered} rows in ${(Date.now() - t0) / 1000}s`);
    } catch (error) {
      console.error('Backfill failed:', error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    } finally {
      await client.end().catch(() => undefined);
    }
  })();
}
