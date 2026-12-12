// DGX-2200 P1, paso 5 del dictamen: numera messages.ingest_seq de las filas
// anteriores a la migración 055. Corre como Job PostSync
// whatsapp-mcp-backfill-ingest-seq: fuera del PreSync, que tiene 300 s
// (SKIRM-261), y sin bloquear la ingesta.
//
// Las filas viejas reciben 1..N en orden (created_at, id), por debajo del
// arranque de la secuencia (pg_sequences.start_value, count(*) + 1M al migrar):
// ninguna fila vieja queda por encima de una nueva. Cada lote es su propia
// transacción corta (autocommit) para no retener bloqueos de fila.
//
// Reanudable: lo ya numerado está por debajo del arranque y sigue el mismo
// orden, así que el siguiente número es max(ingest_seq < arranque) + 1. Sin
// filas NULL sale con dos consultas: por eso puede correr en cada sync.
import { Client } from 'pg';

/** Numbers every NULL ingest_seq; returns how many rows it numbered. */
export async function runIngestSeqBackfill(
  client: Client,
  batch = Number(process.env.INGEST_SEQ_BACKFILL_BATCH ?? 5000),
  // Each row is a non-HOT update in every index of messages: 1.04M rows wrote
  // 7.6 GB of WAL in 294 s on the scratch copy (11 indexes; prod has 21). The
  // pause keeps WAL archiving and the replica ahead of it.
  pauseMs = 2000
): Promise<number> {
  if (!Number.isInteger(batch) || batch < 1)
    throw new Error('INGEST_SEQ_BACKFILL_BATCH must be a positive integer');
  const { rows } = await client.query(
    `SELECT s.start_value::bigint AS start,
            (SELECT COALESCE(max(ingest_seq), 0) FROM messages WHERE ingest_seq < s.start_value) AS done,
            (SELECT count(*) FROM messages WHERE ingest_seq IS NULL) AS pending
       FROM pg_sequences s
      WHERE s.schemaname = 'public' AND s.sequencename = 'messages_ingest_seq'`
  );
  if (!rows.length) throw new Error('messages_ingest_seq missing: migration 055 not applied');
  const start = BigInt(rows[0].start);
  const done = BigInt(rows[0].done);
  const pending = BigInt(rows[0].pending);
  if (pending === 0n) return 0;
  if (done + pending >= start)
    throw new Error(`no room below the sequence start ${start} for ${pending} rows after ${done}`);

  // One sort of the pending rows fixes their numbers; each batch is then a
  // primary-key update. The temp table lives only on this session.
  await client.query(
    `CREATE TEMP TABLE ingest_seq_plan AS
       SELECT id, $1::bigint + row_number() OVER (ORDER BY created_at, id) AS seq
         FROM messages WHERE ingest_seq IS NULL`,
    [done.toString()]
  );
  await client.query('CREATE INDEX ON ingest_seq_plan (seq)');
  let numbered = 0;
  for (let from = done + 1n; from <= done + pending; from += BigInt(batch)) {
    const moved = await client.query(
      `UPDATE messages m SET ingest_seq = p.seq
         FROM ingest_seq_plan p
        WHERE p.seq >= $1 AND p.seq < $2 AND m.id = p.id AND m.ingest_seq IS NULL`,
      [from.toString(), (from + BigInt(batch)).toString()]
    );
    numbered += moved.rowCount ?? 0;
    console.log(`ingest_seq backfill: ${numbered}/${pending}`);
    await new Promise(resolve => setTimeout(resolve, pauseMs));
  }
  await client.query('DROP TABLE ingest_seq_plan');
  return numbered;
}

if (require.main === module) {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  (async () => {
    try {
      if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is unset');
      await client.connect();
      const t0 = Date.now();
      const numbered = await runIngestSeqBackfill(client);
      console.log(`ingest_seq backfill done: ${numbered} rows in ${(Date.now() - t0) / 1000}s`);
    } catch (error) {
      console.error('Backfill failed:', error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    } finally {
      await client.end().catch(() => undefined);
    }
  })();
}
