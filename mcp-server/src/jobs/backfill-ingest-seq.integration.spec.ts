// DGX-2200 P1 against a disposable PostgreSQL with pgvector, synthetic data
// only: each case creates its own empty database. Skipped unless
// INGEST_SEQ_TEST_DATABASE_URL points at that server.
import { copyFileSync, mkdtempSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from 'pg';
import { runMigrations } from '../infrastructure/database/migrate';
import { runIngestSeqBackfill } from './backfill-ingest-seq';

const url = process.env.INGEST_SEQ_TEST_DATABASE_URL;
const integration = url ? it : it.skip;

async function freshDatabase(): Promise<Client> {
  const admin = new Client({ connectionString: url });
  await admin.connect();
  const name = `ingest_seq_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const target = new URL(url!);
  target.pathname = `/${name}`;
  const client = new Client({ connectionString: target.toString() });
  await client.connect();
  return client;
}

const INSERT = `INSERT INTO messages (conversation_id, wa_message_id, wa_timestamp, direction,
                                      sender_wa_id, content_hash, message_type, platform, account)
                VALUES ('seq:chat', $1, $2, 'INBOUND', 'synthetic', 'qa', 'TEXT', 'whatsapp', 'personal')
                RETURNING ingest_seq`;

/** Migrations up to 054, `count` messages with shuffled created_at, then 055-056. */
async function migratedWithHistory(client: Client, count: number): Promise<void> {
  await runMigrations(client, stagedBefore055());
  await client.query(
    `INSERT INTO conversations (id, wa_chat_id, type, name, account)
     VALUES ('seq:chat', 'seq:wa', 'INDIVIDUAL', 'Synthetic', 'personal')`
  );
  await client.query(
    `INSERT INTO messages (conversation_id, wa_message_id, wa_timestamp, direction, sender_wa_id,
                           content_hash, message_type, platform, account, created_at)
     SELECT 'seq:chat', 'old-' || g, now(), 'INBOUND', 'synthetic', 'qa', 'TEXT', 'whatsapp',
            'personal', now() - ((g * 7) % $1) * interval '1 minute'
       FROM generate_series(1, $1) g`,
    [count]
  );
  await runMigrations(client);
}

function stagedBefore055(): string {
  const source = join(__dirname, '../infrastructure/database/migrations');
  const dir = mkdtempSync(join(tmpdir(), 'pre-055-'));
  for (const file of readdirSync(source).filter(f => /^\d+.*\.sql$/.test(f) && f < '055'))
    copyFileSync(join(source, file), join(dir, file));
  return dir;
}

integration(
  'old rows get 1..N in (created_at, id) order, below every new insert, and a rerun is a no-op',
  async () => {
    const client = await freshDatabase();
    try {
      await migratedWithHistory(client, 250);
      // A row that arrives between the migration and the backfill: Postgres numbers it.
      const live = await client.query(INSERT, ['live-1', new Date('2020-01-01')]);

      expect(await runIngestSeqBackfill(client, 40, 0)).toBe(250);
      const old = await client.query(
        `SELECT ingest_seq FROM messages WHERE wa_message_id LIKE 'old-%' ORDER BY created_at, id`
      );
      expect(old.rows.map(r => Number(r.ingest_seq))).toEqual(
        Array.from({ length: 250 }, (_, i) => i + 1)
      );

      // The DGX-2200 case: a late message with a year-old provider date still outranks history.
      const late = await client.query(INSERT, ['late-1', new Date('2025-01-01')]);
      expect(Number(late.rows[0].ingest_seq)).toBeGreaterThan(Number(live.rows[0].ingest_seq));
      expect(Number(live.rows[0].ingest_seq)).toBeGreaterThan(250);

      expect(await runIngestSeqBackfill(client, 40, 0)).toBe(0);
      const nulls = await client.query(`SELECT count(*)::int AS n FROM messages WHERE ingest_seq IS NULL`);
      expect(nulls.rows[0].n).toBe(0);
    } finally {
      await client.end();
    }
  },
  120000
);

integration('an interrupted backfill resumes where it stopped', async () => {
  const client = await freshDatabase();
  try {
    await migratedWithHistory(client, 100);
    // Simulate a Job killed after its first batch: the oldest 30 rows are numbered.
    await client.query(
      `UPDATE messages m SET ingest_seq = o.n
         FROM (SELECT id, row_number() OVER (ORDER BY created_at, id) AS n FROM messages) o
        WHERE m.id = o.id AND o.n <= 30`
    );
    expect(await runIngestSeqBackfill(client, 25, 0)).toBe(70);
    const seqs = await client.query(`SELECT ingest_seq FROM messages ORDER BY created_at, id`);
    expect(seqs.rows.map(r => Number(r.ingest_seq))).toEqual(
      Array.from({ length: 100 }, (_, i) => i + 1)
    );
  } finally {
    await client.end();
  }
}, 120000);

integration('messages_new carries ingest_seq next to the 049 keys', async () => {
  const client = await freshDatabase();
  try {
    await migratedWithHistory(client, 0);
    const seen: Array<Record<string, unknown>> = [];
    client.on('notification', n => seen.push(JSON.parse(n.payload!)));
    await client.query('LISTEN messages_new');
    const row = await client.query(INSERT, ['rt-1', new Date()]);
    await client.query('SELECT 1');
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]).sort()).toEqual(
      ['conversation_id', 'direction', 'id', 'ingest_seq', 'message_type', 'platform', 'wa_timestamp'].sort()
    );
    expect(seen[0].ingest_seq).toBe(Number(row.rows[0].ingest_seq));
  } finally {
    await client.end();
  }
}, 120000);
