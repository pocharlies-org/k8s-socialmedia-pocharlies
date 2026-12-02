/**
 * INFRA-288 (P1 of INFRA-112) + INFRA-1665: catch-up of the gap between a
 * Baileys disconnect and the reconnect.
 *
 * Criteria, no socket and no DB:
 *  A. volume/batch caps; each chat anchored on its NEWEST message, chats by
 *     recent activity (INFRA-1665 defect 1).
 *  B. defaults, defensive ceilings and OFF (a 0 flag = zero fetches).
 *  C. the replayed messages are ingested as source=baileys_history_sync with
 *     publishEvent=false, and only while the history window is armed.
 *  D. a cut longer than the old 6h window pages forward until "now"
 *     (INFRA-1665 defect 2/3).
 *  E. connected but silent forces a reconnect (INFRA-1665 defect 4).
 *
 * The fake sock captures the handlers bindSocketEvents registers, so the
 * connection.update / messaging-history.set branches run exactly as in prod.
 *
 * Run: pnpm --filter @mcp-socialmedia/connector test
 */
import './test-env';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import type { WAMessage } from '@whiskeysockets/baileys';
import { BaileysClient, reconnectBackfillLimitsFromEnv } from './baileys-client';
import { resetDurableStoreStateForTests } from './durable-message-store';

process.env.WA_DIRECT_PRIVACY_PREFLIGHT = 'false';

interface QueryCall {
  sql: string;
  params: unknown[];
}

interface FetchCall {
  count: number;
  key: { remoteJid: string; id: string; fromMe?: boolean };
  oldestTimestamp: number;
}

type Rows = Record<string, unknown>[];

/** Stub pg.Pool#query: `route` picks the rows by SQL; every call is captured. */
function stubPool(route: (sql: string, params: unknown[]) => Rows = () => []): {
  calls: QueryCall[];
  restore: () => void;
} {
  const calls: QueryCall[] = [];
  const original = pg.Pool.prototype.query;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (pg.Pool.prototype as any).query = function (sql: string, params: unknown[] = []) {
    calls.push({ sql, params });
    return Promise.resolve({ rows: route(sql, params) });
  };
  return {
    calls,
    restore: () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (pg.Pool.prototype as any).query = original;
    },
  };
}

const isAnchorSelect = (sql: string): boolean => /FROM whatsapp_message_keys/i.test(sql);

/** One anchor row as pg returns it: the chat's newest known message. */
function anchorRow(i: number, ageMinutes: number, jid = '34600@s.whatsapp.net'): Rows {
  return [
    {
      conversation_id: `professional:${jid}`,
      wa_message_id: `professional:MSG${i}`,
      remote_jid: jid,
      from_me: false,
      participant_jid: null,
      message_timestamp_ms: new Date(Date.now() - ageMinutes * 60_000),
    },
  ];
}

/** Client with a fake sock whose ev.on captures the socket-event handlers. */
function makeClientWithSock(fetchCalls: FetchCall[]): {
  client: BaileysClient;
  handlers: Record<string, (update: any) => unknown>;
} {
  const client = new BaileysClient('/tmp/unused-session', 'k'.repeat(16));
  const handlers: Record<string, (update: any) => unknown> = {};
  const sock = {
    ev: {
      on: (event: string, fn: (update: any) => unknown) => {
        handlers[event] = fn;
      },
    },
    fetchMessageHistory: async (count: number, key: any, oldestTimestamp: number) => {
      fetchCalls.push({ count, key, oldestTimestamp });
      return 'stub';
    },
    end: () => {},
  };
  const internals = client as unknown as { sock: unknown; ready: boolean };
  internals.sock = sock;
  internals.ready = true;
  // Register the real handlers (connection.update, messaging-history.set, …)
  // against the fake sock, exactly as the connect() flow does.
  priv(client).bindSocketEvents(async () => {});
  // Tests never wait the real inter-batch pause.
  priv(client).backfillBatchPause = async () => {};
  return { client, handlers };
}

function priv(client: BaileysClient): any {
  return client as any;
}

/** Set the reconnect-backfill env for one test, restoring it afterwards. */
function useBackfillEnv(env: Record<string, string | undefined>): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/** Fire connection.update "open" and await the fire-and-forget backfill it starts. */
async function fireOpenAwaitBackfill(
  client: BaileysClient,
  handlers: Record<string, (update: any) => unknown>
): Promise<void> {
  const orig = priv(client).backfillReconnectWindow.bind(client);
  let started: Promise<unknown> | null = null;
  priv(client).backfillReconnectWindow = () => {
    started = orig();
    return started;
  };
  try {
    await handlers['connection.update']({ connection: 'open' });
    assert.ok(started, 'connection.update open must start the backfill');
    await started;
  } finally {
    delete priv(client).backfillReconnectWindow;
  }
}

// ---------------------------------------------------------------------------
// A. Volume cap, batch cap, newest anchor per chat, recent activity first
// ---------------------------------------------------------------------------

test('reconnect backfill caps total volume at MAX_MESSAGES in batches of <=50, freshest chat first', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_BACKFILL_MAX_MESSAGES: '120',
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '5',
  });
  resetDurableStoreStateForTests();
  const fetchCalls: FetchCall[] = [];
  // Rows as the SQL returns them: the freshest chat first.
  const { calls, restore } = stubPool(sql =>
    isAnchorSelect(sql)
      ? [
          ...anchorRow(1, 30, '111@s.whatsapp.net'),
          ...anchorRow(2, 90, '222@s.whatsapp.net'),
          ...anchorRow(3, 150, '333@s.whatsapp.net'),
        ]
      : []
  );
  try {
    const { client, handlers } = makeClientWithSock(fetchCalls);
    await fireOpenAwaitBackfill(client, handlers);

    assert.equal(fetchCalls.length, 3, 'one fetch per chat anchor, stopping at the volume cap');
    assert.deepEqual(
      fetchCalls.map(c => c.count),
      [50, 50, 20],
      'batch of 50 with the last request trimmed to the cap'
    );
    assert.deepEqual(
      fetchCalls.map(c => c.key.remoteJid),
      ['111@s.whatsapp.net', '222@s.whatsapp.net', '333@s.whatsapp.net'],
      'chats are visited in recent-activity order, never alphabetically'
    );
    assert.ok(
      fetchCalls.reduce((s, c) => s + c.count, 0) <= 120,
      'total asked never exceeds WA_RECONNECT_BACKFILL_MAX_MESSAGES'
    );
    assert.ok(
      fetchCalls.every(c => c.count <= 50),
      'no individual request exceeds the 50-message batch'
    );

    const anchorQuery = calls.find(c => isAnchorSelect(c.sql))!;
    assert.match(
      anchorQuery.sql,
      /ORDER BY latest\.message_timestamp_ms DESC/,
      'per-chat newest anchors ordered by recent activity'
    );
    assert.match(anchorQuery.sql, /k\.message_timestamp_ms DESC/, 'the anchor is the chat NEWEST');
    assert.doesNotMatch(anchorQuery.sql, /message_timestamp_ms ASC/i);
    // Shared DB: anchors must be scoped to THIS connector's account (the table
    // has no account column; the join on messages carries it).
    assert.match(
      anchorQuery.sql,
      /m\.account = \$1/,
      'anchors scoped to this connector account via messages join'
    );
    assert.equal(anchorQuery.params[0], 'professional');
    // The wire key is the bare id (namespaced rows stripped once).
    assert.equal(fetchCalls[0].key.id, 'MSG1');
    assert.equal(fetchCalls[0].key.remoteJid, '111@s.whatsapp.net');
  } finally {
    restore();
    restoreEnv();
  }
});

// ---------------------------------------------------------------------------
// D. A cut longer than the old 6h window pages forward until "now"
// ---------------------------------------------------------------------------

test('a cut longer than the old 6h window pages forward until the chat is caught up with now', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_BACKFILL_MAX_MESSAGES: '500',
    WA_RECONNECT_BACKFILL_MAX_MINUTES: '0', // no wall-clock cap inside the test
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '5',
  });
  resetDurableStoreStateForTests();
  const fetchCalls: FetchCall[] = [];
  const now = Date.now();
  const cutStart = now - 20 * 60 * 60 * 1000; // 20h hole = 3x the old 6h window
  let newestTs = cutStart;
  const rowsForChat = (tsMs: number): Rows => [
    {
      conversation_id: 'professional:34600@s.whatsapp.net',
      wa_message_id: `professional:MSG@${tsMs}`,
      remote_jid: '34600@s.whatsapp.net',
      from_me: false,
      participant_jid: null,
      message_timestamp_ms: new Date(tsMs),
    },
  ];
  const { restore } = stubPool(sql => {
    if (/k\.conversation_id = \$1/.test(sql)) return rowsForChat(newestTs);
    if (isAnchorSelect(sql)) return rowsForChat(cutStart);
    return [];
  });
  try {
    const { client } = makeClientWithSock(fetchCalls);
    // Each answered batch advances what the DB knows by 3h — the phone answers
    // a contiguous chunk, newest known message moves forward, and the loop asks
    // again from there. The last chunks land at "now".
    priv(client).sock.fetchMessageHistory = async (
      count: number,
      key: any,
      oldestTimestamp: number
    ) => {
      fetchCalls.push({ count, key, oldestTimestamp });
      newestTs = Math.min(now, newestTs + 3 * 60 * 60 * 1000);
      priv(client).settleHistoryBatch(new Map([['34600@c.us', newestTs]]));
      return 'stub';
    };

    const result = await client.backfillReconnectWindow();

    assert.ok(
      fetchCalls.length >= 7,
      `keeps paging past the old 6h window (got ${fetchCalls.length} batches)`
    );
    assert.ok(
      fetchCalls[0].oldestTimestamp <= cutStart + 1000,
      `first request starts from the real last known message, not now - 6h (got ${new Date(
        fetchCalls[0].oldestTimestamp
      ).toISOString()})`
    );
    assert.ok(
      fetchCalls.at(-1)!.oldestTimestamp >= now - 3 * 60 * 60 * 1000,
      'the last request starts from within 3h of now: the hole closed'
    );
    assert.equal(result.chats, 1);
  } finally {
    restore();
    restoreEnv();
  }
});

// ---------------------------------------------------------------------------
// E. Connected but silent forces a reconnect (defect 4)
// ---------------------------------------------------------------------------

test('connected but silent: no live message for the stale window forces a reconnect, bounded; 0 disables it', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_STALE_MESSAGES_MINUTES: '120',
  });
  resetDurableStoreStateForTests();
  const fetchCalls: FetchCall[] = [];
  const { restore } = stubPool();
  try {
    const { client } = makeClientWithSock(fetchCalls);
    const reconnects: string[] = [];
    priv(client).reconnectNow = async (reason: string) => {
      reconnects.push(reason);
    };

    // Live traffic: the socket is delivering, leave it alone.
    priv(client).lastLiveMessageAt = Date.now() - 60_000;
    await priv(client).runWatchdog();
    assert.deepEqual(reconnects, [], 'a socket with live traffic is left alone');

    // CONNECTED for 3h without a single live upsert (the 01-12 incident).
    priv(client).lastLiveMessageAt = Date.now() - 3 * 60 * 60 * 1000;
    await priv(client).runWatchdog();
    assert.equal(reconnects.length, 1, 'a silent connected session is forced to reconnect');
    assert.match(reconnects[0], /no live messages/);

    // Bounded: a second tick inside the same stale window does not loop.
    await priv(client).runWatchdog();
    assert.equal(reconnects.length, 1, 'at most one forced reconnect per stale window');
  } finally {
    restore();
    restoreEnv();
  }

  const restoreOff = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_STALE_MESSAGES_MINUTES: '0',
  });
  try {
    const { client } = makeClientWithSock([]);
    const reconnects: string[] = [];
    priv(client).reconnectNow = async (reason: string) => {
      reconnects.push(reason);
    };
    priv(client).lastLiveMessageAt = Date.now() - 10 * 60 * 60 * 1000;
    await priv(client).runWatchdog();
    assert.deepEqual(reconnects, [], '0 disables the silent-session detection');
  } finally {
    restoreOff();
  }
});

// ---------------------------------------------------------------------------
// B. Defaults, ceilings and OFF
// ---------------------------------------------------------------------------

test('reconnectBackfillLimitsFromEnv: defaults, ceilings and 0/negative = OFF', () => {
  assert.deepEqual(reconnectBackfillLimitsFromEnv({}), {
    maxMessages: 2000,
    maxRunMs: 15 * 60 * 1000,
    batchSize: 50,
  });
  assert.equal(reconnectBackfillLimitsFromEnv({ WA_RECONNECT_BACKFILL_MAX_MESSAGES: '0' }), null);
  assert.equal(reconnectBackfillLimitsFromEnv({ WA_RECONNECT_BACKFILL_MAX_MESSAGES: '-5' }), null);
  // The time cap is the new knob: 0/negative leaves the run uncapped, it does
  // not turn the feature off (that is MAX_MESSAGES' job).
  assert.equal(
    reconnectBackfillLimitsFromEnv({ WA_RECONNECT_BACKFILL_MAX_MINUTES: '0' })!.maxRunMs,
    0
  );
  assert.equal(
    reconnectBackfillLimitsFromEnv({ WA_RECONNECT_BACKFILL_MAX_MINUTES: '-1' })!.maxRunMs,
    0
  );
  // Defensive ceilings: a misconfigured flag never asks for more than 20k / 2h.
  assert.equal(
    reconnectBackfillLimitsFromEnv({ WA_RECONNECT_BACKFILL_MAX_MESSAGES: '50000' })!.maxMessages,
    20000
  );
  assert.equal(
    reconnectBackfillLimitsFromEnv({ WA_RECONNECT_BACKFILL_MAX_MINUTES: '1000' })!.maxRunMs,
    120 * 60 * 1000
  );
});

test('with MAX_MESSAGES at 0 (OFF) connection.open fetches nothing and the backfill is a no-op', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_BACKFILL_MAX_MESSAGES: '0',
  });
  resetDurableStoreStateForTests();
  const fetchCalls: FetchCall[] = [];
  const { restore } = stubPool();
  try {
    const { client, handlers } = makeClientWithSock(fetchCalls);
    await fireOpenAwaitBackfill(client, handlers);
    assert.equal(fetchCalls.length, 0, 'OFF means zero fetches, never unbounded history');
    assert.deepEqual(await client.backfillReconnectWindow(), { requested: 0, chats: 0 });
  } finally {
    restore();
    restoreEnv();
  }
});

// ---------------------------------------------------------------------------
// C. Replay is ingested as history-sync, not as live traffic
// ---------------------------------------------------------------------------

function historyMessage(id: string): WAMessage {
  return {
    key: { remoteJid: '34600@s.whatsapp.net', id, fromMe: false },
    message: { conversation: 'hola' },
    messageTimestamp: Math.floor(Date.now() / 1000) - 120,
  } as WAMessage;
}

test('messaging-history.set during the armed window ingests with source=baileys_history_sync and publishEvent=false, and with the window disarmed ingests nothing', async () => {
  const restoreEnv = useBackfillEnv({ CONNECTOR_ACCOUNT: 'professional' });
  resetDurableStoreStateForTests();
  const fetchCalls: FetchCall[] = [];
  const ingestCalls: { msg: WAMessage; options: any }[] = [];
  const { restore } = stubPool();
  try {
    const { client, handlers } = makeClientWithSock(fetchCalls);
    priv(client).ingestMessage = async (msg: WAMessage, options: any) => {
      ingestCalls.push({ msg, options });
      return { inserted: 0, waMessage: undefined };
    };

    // Window armed (same as backfillReconnectWindow does before fetching).
    priv(client).historyBackfillRequestedUntil = Date.now() + 60_000;
    await handlers['messaging-history.set']({
      chats: [],
      messages: [historyMessage('H1')],
      isLatest: false,
    });
    assert.equal(ingestCalls.length, 1);
    assert.equal(ingestCalls[0].msg.key.id, 'H1');
    assert.equal(ingestCalls[0].options.source, 'baileys_history_sync');
    assert.equal(ingestCalls[0].options.publishEvent, false);
    assert.equal(ingestCalls[0].options.isLatest, false);

    // Window disarmed: the same event is dropped (live traffic only path).
    priv(client).historyBackfillRequestedUntil = 0;
    await handlers['messaging-history.set']({
      chats: [],
      messages: [historyMessage('H2')],
      isLatest: false,
    });
    assert.equal(ingestCalls.length, 1, 'no ingest outside the armed window');
  } finally {
    restore();
    restoreEnv();
  }
});
