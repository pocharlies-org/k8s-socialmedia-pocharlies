// DGX-2200 P2 (DGX-2212 decision 4): migration 057 against a disposable PostgreSQL with
// pgvector, synthetic data only. The queries are the ones dgx-messages runs
// (http.dgx-messages.send-idempotency.v1, dgx_messages/routes_messages.py).
// Skipped unless SYNC_SEQ_TEST_DATABASE_URL points at that server.
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { runMigrations } from './migrate';

const url = process.env.SYNC_SEQ_TEST_DATABASE_URL;
const integration = url ? it : it.skip;
const MIGRATION = join(__dirname, 'migrations/057_social_send_idempotency.sql');

async function freshDatabase(): Promise<Client> {
  const admin = new Client({ connectionString: url });
  await admin.connect();
  const name = `send_idem_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const target = new URL(url!);
  target.pathname = `/${name}`;
  const client = new Client({ connectionString: target.toString() });
  await client.connect();
  return client;
}

const PROBE = `SELECT 1 FROM information_schema.tables
               WHERE table_schema = current_schema() AND table_name = $1`;
const CLAIM = `INSERT INTO social_send_idempotency (account_id, idempotency_key, conversation_id)
               VALUES ($1, $2, $3) ON CONFLICT (account_id, idempotency_key) DO NOTHING RETURNING 1`;
const PREV = `SELECT status, result, updated_at > NOW() - INTERVAL '300.0 seconds' AS vivo
              FROM social_send_idempotency WHERE account_id = $1 AND idempotency_key = $2`;
const SET = `UPDATE social_send_idempotency SET status = $3, result = $4::jsonb, updated_at = NOW()
             WHERE account_id = $1 AND idempotency_key = $2`;

/** The rollback written in the migration header, as executable statements. */
function rollbackStatements(): string[] {
  const header = readFileSync(MIGRATION, 'utf8').split('\n');
  const start = header.findIndex(l => l.startsWith('-- Bajada'));
  const lines: string[] = [];
  for (const line of header.slice(start + 1)) {
    if (!line.startsWith('--   ')) break;
    lines.push(line.slice(5));
  }
  return lines;
}

describe('057 social_send_idempotency (DGX-2200 P2)', () => {
  let client: Client;
  beforeEach(async () => {
    if (url) client = await freshDatabase();
  });
  afterEach(async () => {
    if (url) await client.end();
  });

  integration('applies empty and serves the exact dgx-messages claim, replay and settle', async () => {
    await runMigrations(client);
    expect((await client.query(PROBE, ['social_send_idempotency'])).rowCount).toBe(1);
    expect(Number((await client.query('SELECT count(*) FROM social_send_idempotency')).rows[0].count)).toBe(0);

    const k = ['personal', 'uuid-sintetico-1', 'seq:chat'];
    expect((await client.query(CLAIM, k)).rowCount).toBe(1);
    expect((await client.query(CLAIM, k)).rowCount).toBe(0);
    const inFlight = (await client.query(PREV, k.slice(0, 2))).rows[0];
    expect(inFlight).toMatchObject({ status: 'en_curso', result: null, vivo: true });

    // Same key on another account is another send.
    expect((await client.query(CLAIM, ['professional', k[1], 'professional:seq:chat'])).rowCount).toBe(1);

    await client.query(SET, [...k.slice(0, 2), 'enviado', JSON.stringify({ sent: true, message_id: 'm1' })]);
    const done = (await client.query(PREV, k.slice(0, 2))).rows[0];
    expect(done).toMatchObject({ status: 'enviado', result: { sent: true, message_id: 'm1' } });

    await client.query(SET, [...k.slice(0, 2), 'incierto', null]);
    expect((await client.query(PREV, k.slice(0, 2))).rows[0].status).toBe('incierto');
  });

  integration('rejects a status outside en_curso|enviado|incierto and a missing account', async () => {
    await runMigrations(client);
    await client.query(CLAIM, ['personal', 'uuid-sintetico-2', 'seq:chat']);
    await expect(client.query(SET, ['personal', 'uuid-sintetico-2', 'sent', null])).rejects.toThrow(/check/i);
    await expect(client.query(CLAIM, [null, 'uuid-sintetico-3', 'seq:chat'])).rejects.toThrow(/null/i);
  });

  integration('the written rollback drops it and the dgx-messages probe sees it gone', async () => {
    await runMigrations(client);
    const down = rollbackStatements();
    expect(down.length).toBeGreaterThan(0);
    for (const sql of down) await client.query(sql);
    expect((await client.query(PROBE, ['social_send_idempotency'])).rowCount).toBe(0);
  });
});
