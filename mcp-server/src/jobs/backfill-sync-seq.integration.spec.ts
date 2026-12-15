// DGX-2200 P1 (+ DGX-2212 decision 3) against a disposable PostgreSQL with
// pgvector, synthetic data only: each case creates its own empty database.
// Skipped unless SYNC_SEQ_TEST_DATABASE_URL points at that server.
import { copyFileSync, mkdtempSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from 'pg';
import { runMigrations } from '../infrastructure/database/migrate';
import { runSyncSeqBackfill } from './backfill-sync-seq';

const url = process.env.SYNC_SEQ_TEST_DATABASE_URL;
const integration = url ? it : it.skip;

async function freshDatabase(): Promise<Client> {
  const admin = new Client({ connectionString: url });
  await admin.connect();
  const name = `sync_seq_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const target = new URL(url!);
  target.pathname = `/${name}`;
  const client = new Client({ connectionString: target.toString() });
  await client.connect();
  return client;
}

const INSERT = `INSERT INTO messages (conversation_id, wa_message_id, wa_timestamp, direction,
                                      sender_wa_id, content_hash, message_type, platform, account, content)
                VALUES ('seq:chat', $1, $2, 'INBOUND', 'synthetic', 'qa', 'TEXT', 'whatsapp', 'personal', 'hola')
                RETURNING id, sync_seq`;

function stagedBefore055(): string {
  const source = join(__dirname, '../infrastructure/database/migrations');
  const dir = mkdtempSync(join(tmpdir(), 'pre-055-'));
  for (const file of readdirSync(source).filter(f => /^\d+.*\.sql$/.test(f) && f < '055'))
    copyFileSync(join(source, file), join(dir, file));
  return dir;
}

/** Migrations up to 054, `count` messages and 3 conversations of history, then 055-056. */
async function migratedWithHistory(client: Client, count: number): Promise<void> {
  await runMigrations(client, stagedBefore055());
  await client.query(
    `INSERT INTO conversations (id, wa_chat_id, type, name, account, created_at)
     SELECT id, id || ':wa', 'INDIVIDUAL', 'Synthetic', 'personal', now() - n * interval '1 day'
       FROM (VALUES ('seq:chat', 3), ('seq:other', 1), ('seq:third', 2)) v(id, n)`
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

const seqOf = async (client: Client, table: string, id: string): Promise<number> =>
  Number((await client.query(`SELECT sync_seq FROM ${table} WHERE id = $1`, [id])).rows[0].sync_seq);

integration(
  'old rows get 1..N (conversations, then messages, each in (created_at, id) order), below every live change',
  async () => {
    const client = await freshDatabase();
    try {
      await migratedWithHistory(client, 250);
      const live = await client.query(INSERT, ['live-1', new Date('2020-01-01')]);

      expect(await runSyncSeqBackfill(client, 40)).toBe(253);
      const conversations = await client.query(
        `SELECT sync_seq FROM conversations ORDER BY created_at, id`
      );
      expect(conversations.rows.map(r => Number(r.sync_seq))).toEqual([1, 2, 3]);
      const old = await client.query(
        `SELECT sync_seq FROM messages WHERE wa_message_id LIKE 'old-%' ORDER BY created_at, id`
      );
      expect(old.rows.map(r => Number(r.sync_seq))).toEqual(
        Array.from({ length: 250 }, (_, i) => i + 4)
      );

      // The DGX-2200 case: a late message with a year-old provider date still outranks history.
      const late = await client.query(INSERT, ['late-1', new Date('2025-01-01')]);
      expect(Number(late.rows[0].sync_seq)).toBeGreaterThan(Number(live.rows[0].sync_seq));
      expect(Number(live.rows[0].sync_seq)).toBeGreaterThan(253);

      expect(await runSyncSeqBackfill(client, 40)).toBe(0);
      const nulls = await client.query(
        `SELECT (SELECT count(*) FROM messages WHERE sync_seq IS NULL)
              + (SELECT count(*) FROM conversations WHERE sync_seq IS NULL) AS n`
      );
      expect(Number(nulls.rows[0].n)).toBe(0);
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
    // A Job killed after numbering the conversations and the oldest 30 messages.
    await client.query(
      `UPDATE conversations c SET sync_seq = o.n
         FROM (SELECT id, row_number() OVER (ORDER BY created_at, id) AS n FROM conversations) o
        WHERE c.id = o.id`
    );
    await client.query(
      `UPDATE messages m SET sync_seq = 3 + o.n
         FROM (SELECT id, row_number() OVER (ORDER BY created_at, id) AS n FROM messages) o
        WHERE m.id = o.id AND o.n <= 30`
    );
    expect(await runSyncSeqBackfill(client, 25)).toBe(70);
    const seqs = await client.query(`SELECT sync_seq FROM messages ORDER BY created_at, id`);
    expect(seqs.rows.map(r => Number(r.sync_seq))).toEqual(
      Array.from({ length: 100 }, (_, i) => i + 4)
    );
  } finally {
    await client.end();
  }
}, 120000);

integration('a change to a sync column advances the sequence; any other column does not', async () => {
  const client = await freshDatabase();
  try {
    await migratedWithHistory(client, 0);
    const { id } = (await client.query(INSERT, ['m-1', new Date()])).rows[0];
    let last = await seqOf(client, 'messages', id);
    for (const change of [
      `status = 'read'`,
      `is_edited = true, content = 'editado'`,
      `metadata = metadata || '{"deleted_for_me": true}'`,
      `is_deleted = true`,
    ]) {
      await client.query(`UPDATE messages SET ${change} WHERE id = $1`, [id]);
      const now = await seqOf(client, 'messages', id);
      expect(now).toBeGreaterThan(last);
      last = now;
    }
    for (const change of [
      `reactions = '{"👍": ["me"]}'`,
      `metadata = metadata || '{"media_status": "stored"}'`,
      `status = 'read'`, // same value: nothing changed
      `updated_at = now()`,
    ]) {
      await client.query(`UPDATE messages SET ${change} WHERE id = $1`, [id]);
      expect(await seqOf(client, 'messages', id)).toBe(last);
    }

    // Conversations: insert, archive, pin, mute, rename and merge (borrar) advance it.
    const conv = 'seq:new';
    await client.query(
      `INSERT INTO conversations (id, wa_chat_id, type, name, account)
       VALUES ('seq:new', 'seq:new:wa', 'INDIVIDUAL', 'Nueva', 'personal')`
    );
    last = await seqOf(client, 'conversations', conv);
    expect(last).toBeGreaterThan(0);
    for (const change of [
      `archived = true`,
      `pinned_at = now()`,
      `muted = true, mute_until = now() + interval '1 hour'`,
      `name = 'Renombrada'`,
      `merged_into = 'seq:chat'`,
    ]) {
      await client.query(`UPDATE conversations SET ${change} WHERE id = $1`, [conv]);
      const now = await seqOf(client, 'conversations', conv);
      expect(now).toBeGreaterThan(last);
      last = now;
    }
    await client.query(`UPDATE conversations SET unread_count = 7, avatar_url = 'x' WHERE id = $1`, [conv]);
    expect(await seqOf(client, 'conversations', conv)).toBe(last);
  } finally {
    await client.end();
  }
}, 120000);

integration('an UPDATE of any other column never calls the trigger function (WHEN clause)', async () => {
  const client = await freshDatabase();
  try {
    await migratedWithHistory(client, 0);
    const triggers = await client.query(
      `SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger
        WHERE tgname LIKE 'trg\\_%sync\\_seq\\_update' ORDER BY tgname`
    );
    expect(triggers.rows.map(r => r.tgname)).toEqual([
      'trg_conversations_sync_seq_update',
      'trg_messages_sync_seq_update',
    ]);
    for (const { def } of triggers.rows) expect(def).toMatch(/ WHEN \(/);
  } finally {
    await client.end();
  }
}, 120000);

integration('the backfill neither advances the sequence nor announces anything', async () => {
  const client = await freshDatabase();
  try {
    await migratedWithHistory(client, 50);
    const seen: string[] = [];
    client.on('notification', n => seen.push(n.channel));
    for (const channel of ['messages_new', 'message_updated', 'message_status', 'conversation_updated'])
      await client.query(`LISTEN ${channel}`);
    const before = (await client.query(`SELECT last_value FROM social_sync_seq`)).rows[0].last_value;
    expect(await runSyncSeqBackfill(client, 20)).toBe(53);
    await client.query('SELECT 1');
    expect((await client.query(`SELECT last_value FROM social_sync_seq`)).rows[0].last_value).toBe(before);
    expect(seen).toEqual([]);
  } finally {
    await client.end();
  }
}, 120000);

integration('the four change notices carry sync_seq next to their existing keys', async () => {
  const client = await freshDatabase();
  try {
    await migratedWithHistory(client, 0);
    const seen: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    client.on('notification', n => seen.push({ channel: n.channel, payload: JSON.parse(n.payload!) }));
    for (const channel of ['messages_new', 'message_updated', 'message_status', 'conversation_updated'])
      await client.query(`LISTEN ${channel}`);
    const { id } = (await client.query(INSERT, ['rt-1', new Date()])).rows[0];
    await client.query(`UPDATE messages SET status = 'delivered' WHERE id = $1`, [id]);
    await client.query(`UPDATE messages SET is_edited = true, content = 'otra' WHERE id = $1`, [id]);
    await client.query(`UPDATE conversations SET archived = true WHERE id = 'seq:chat'`);
    await client.query('SELECT 1');

    const by = (channel: string) => seen.find(s => s.channel === channel)!.payload;
    expect(Object.keys(by('messages_new')).sort()).toEqual(
      ['conversation_id', 'direction', 'id', 'message_type', 'platform', 'sync_seq', 'wa_timestamp'].sort()
    );
    expect(Object.keys(by('message_status')).sort()).toEqual(
      ['conversation_id', 'id', 'status', 'status_at', 'sync_seq'].sort()
    );
    expect(Object.keys(by('message_updated')).sort()).toEqual(['conversation_id', 'id', 'kind', 'sync_seq'].sort());
    expect(Object.keys(by('conversation_updated')).sort()).toEqual(
      ['archived', 'has_avatar', 'id', 'last_message_at', 'sync_seq', 'unread_count'].sort()
    );
    // Each notice carries the number the row holds after that change.
    expect(by('message_updated').sync_seq).toBe(await seqOf(client, 'messages', id));
    expect(by('conversation_updated').sync_seq).toBe(await seqOf(client, 'conversations', 'seq:chat'));
    expect(Number(by('message_status').sync_seq)).toBeGreaterThan(Number(by('messages_new').sync_seq));
  } finally {
    await client.end();
  }
}, 120000);
