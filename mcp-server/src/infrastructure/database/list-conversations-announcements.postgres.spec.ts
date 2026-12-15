/**
 * DGX-2172 regression: a community's announcement channel is registered in
 * `conversations` by the connector at connect (DGX-2119) and has no messages
 * until an admin posts. The mcp-server listing must return it exactly like a
 * neighbour group that does have messages — without inventing chats, without
 * duplicating the community or parent rows, and with account isolation intact.
 *
 * The repo's jest harness has no DB by default (all other specs run on fakes),
 * so this suite runs ONLY when LISTING_TEST_DATABASE_URL points at a
 * reachable disposable database and is skipped otherwise — CI without a DB
 * stays green and simply does not exercise these (same convention as
 * credential-store.postgres.spec.ts).
 *
 * Local ephemeral DB used for the PR evidence:
 *   docker run -d --name dgx2172-listing-test -p 55433:5432 \
 *     -e POSTGRES_USER=listingtest -e POSTGRES_PASSWORD=listingtest \
 *     -e POSTGRES_DB=listing_test postgres:16-alpine
 *   LISTING_TEST_DATABASE_URL=postgresql://listingtest:listingtest@localhost:55433/listing_test \
 *     pnpm --filter @mcp-socialmedia/server test list-conversations-announcements
 */
import { Client } from 'pg';
import { createHash } from 'node:crypto';
import { runMigrations } from './migrate';
import { DatabaseRepository } from './repository';

const TEST_DATABASE_URL = process.env.LISTING_TEST_DATABASE_URL || '';
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

// The community as measured in prod (Agentic IA center): the announcement
// group exists in `conversations` with zero messages; its neighbour group has
// traffic. Ids are synthetic in shape but mirror the real JID layout.
const COMMUNITY = '120363412967808469@g.us';
const ANNOUNCEMENTS = '120363412967808468@g.us';
const NEIGHBOUR = '120363412967808470@g.us';
const PROFESSIONAL_GROUP = '120363412967808471@g.us';
const GHOST_CHAT = '120363412967808499@g.us'; // never inserted: must not list

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

describeDb('DGX-2172 listConversations on a real Postgres', () => {
  let db: Client;

  beforeAll(async () => {
    db = new Client({ connectionString: TEST_DATABASE_URL });
    await db.connect();
    await runMigrations(db);
    await db.query('BEGIN');
    // Community parent and announcement channel: registered rows, no messages.
    await db.query(
      `INSERT INTO conversations (id, name, is_group, participant_count, last_message_at, account, account_id, external_id)
       VALUES ($1, 'Agentic IA center', TRUE, 3, '2026-08-01T00:00:00Z', 'personal', 'whatsapp:personal', $1),
              ($2, 'Avisos',            TRUE, 3, '2026-09-01T00:00:00Z', 'personal', 'whatsapp:personal', $2)`,
      [COMMUNITY, ANNOUNCEMENTS]
    );
    // Neighbour group of the same community: one message, as any live chat.
    await db.query(
      `INSERT INTO conversations (id, name, is_group, participant_count, last_message_at, account, account_id, external_id)
       VALUES ($1, 'Canal general', TRUE, 3, '2026-10-01T00:00:00Z', 'personal', 'whatsapp:personal', $1)`,
      [NEIGHBOUR]
    );
    await db.query(
      `INSERT INTO messages (conversation_id, wa_message_id, wa_timestamp, direction, sender_wa_id, content, content_hash, message_type, platform, account, account_id)
       VALUES ($1, 'neigh-1', '2026-10-01T00:00:00Z', 'INBOUND', '34600000001@s.whatsapp.net', 'hola', $2, 'text', 'whatsapp', 'personal', 'whatsapp:personal')`,
      [NEIGHBOUR, hash('neigh-1')]
    );
    // Same-shaped row under another social account: must never leak here.
    await db.query(
      `INSERT INTO conversations (id, name, is_group, participant_count, last_message_at, account, account_id, external_id)
       VALUES ($1, 'Avisos profesional', TRUE, 3, '2026-09-15T00:00:00Z', 'professional', 'whatsapp:professional', $2)`,
      [`professional:${PROFESSIONAL_GROUP}`, PROFESSIONAL_GROUP]
    );
    // Instagram thread of the real shape (ig_<account>_thread_…, namespace
    // 'personal'): the legacy `account` scope must still exclude it from a
    // WhatsApp listing, where the messages-platform EXISTS is the guard.
    await db.query(
      `INSERT INTO conversations (id, name, is_group, last_message_at, account)
       VALUES ('ig_personal_thread_1', 'dm-ig', FALSE, '2026-10-02T00:00:00Z', 'personal')`
    );
    await db.query(
      `INSERT INTO messages (conversation_id, wa_message_id, wa_timestamp, direction, sender_wa_id, content, content_hash, message_type, platform, account)
       VALUES ('ig_personal_thread_1', 'ig_personal_1', '2026-10-02T00:00:00Z', 'INBOUND', '111', 'hola ig', $1, 'text', 'instagram', 'personal')`,
      [hash('ig-1')]
    );
  }, 60000);

  afterAll(async () => {
    if (db) {
      await db.query('ROLLBACK');
      await db.end();
    }
  });

  const list =(options: Parameters<DatabaseRepository['listConversations']>[0]) =>
    new DatabaseRepository(db as any).listConversations({ includeParticipants: false, ...options });

  test('returns the announcement channel with its id and name, like the neighbour, each row once', async () => {
    const conversations = await list({ account: 'personal', channel: 'whatsapp', limit: 50 });
    const byWaChatId = conversations.filter(c => c.waChatId === ANNOUNCEMENTS);
    expect(byWaChatId).toHaveLength(1);
    expect(byWaChatId[0].name).toBe('Avisos');
    expect(byWaChatId[0].type).toBe('GROUP');
    expect(conversations.filter(c => c.waChatId === NEIGHBOUR)).toHaveLength(1);
    // No duplicated community / parent rows: every conversation id appears once.
    const ids = conversations.map(c => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(conversations.filter(c => c.waChatId === COMMUNITY)).toHaveLength(1);
  });

  test('a chat without a row in the base does not appear', async () => {
    const conversations = await list({ account: 'personal', channel: 'whatsapp', limit: 50 });
    expect(conversations.some(c => c.waChatId === GHOST_CHAT)).toBe(false);
  });

  test('account isolation holds: other social accounts never leak into the listing', async () => {
    const conversations = await list({ account: 'personal', channel: 'whatsapp', limit: 50 });
    expect(conversations.some(c => c.id.startsWith('professional:'))).toBe(false);
    expect(conversations.some(c => c.waChatId === PROFESSIONAL_GROUP)).toBe(false);
    const professional = await list({ account: 'professional', channel: 'whatsapp', limit: 50 });
    expect(professional.map(c => c.waChatId)).toEqual([PROFESSIONAL_GROUP]);
  });

  test('filters and pagination keep working with the empty channel present', async () => {
    const groups = await list({ account: 'personal', channel: 'whatsapp', type: 'GROUP', limit: 50 });
    expect(groups.map(c => c.waChatId).sort()).toEqual([ANNOUNCEMENTS, COMMUNITY, NEIGHBOUR].sort());
    const searched = await list({ account: 'personal', channel: 'whatsapp', query: 'Avisos', limit: 50 });
    expect(searched.map(c => c.waChatId)).toEqual([ANNOUNCEMENTS]);
    // Page 1 by last_message_at DESC: the neighbour (October) leads.
    const page = await list({ account: 'personal', channel: 'whatsapp', limit: 1 });
    expect(page.map(c => c.waChatId)).toEqual([NEIGHBOUR]);
  });

  test('legacy account scope still excludes the Instagram thread of the same namespace', async () => {
    const conversations = await list({ account: 'personal', limit: 50 });
    expect(conversations.some(c => c.id === 'ig_personal_thread_1')).toBe(false);
  });
});
