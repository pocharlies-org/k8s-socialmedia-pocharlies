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
 *  E. connected but silent sends a probe; only an unanswered probe forces a
 *     reconnect (INFRA-1665 defect 4, INFRA-1740).
 *  F. downtime gate (DGX-2122): only a real cut asks for catch-up; the
 *     watchdog's silent-session reconnect still gets its catch-up.
 *
 * The fake sock captures the handlers bindSocketEvents registers, so the
 * connection.update / messaging-history.set branches run exactly as in prod.
 *
 * Run: pnpm --filter @mcp-socialmedia/connector test
 */
import './test-env';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WAMessage } from '@whiskeysockets/baileys';
import { BaileysClient, reconnectBackfillLimitsFromEnv } from './baileys-client';
import { resetDurableStoreStateForTests } from './durable-message-store';
import {
  fireOpenAwaitBackfill,
  isAnchorSelect,
  makeClientWithSock,
  priv,
  stubPool,
  useBackfillEnv,
  type FetchCall,
  type Rows,
} from './test-support/backfill';

process.env.WA_DIRECT_PRIVACY_PREFLIGHT = 'false';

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
// E. Connected but silent: probe first, reconnect only if unanswered
//    (INFRA-1665 defect 4, INFRA-1740)
// ---------------------------------------------------------------------------

const probeAnchor: Rows = [
  {
    conversation_id: 'professional:34600000001@s.whatsapp.net',
    wa_message_id: 'professional:NEWEST',
    remote_jid: '34600000001@s.whatsapp.net',
    from_me: false,
    participant_jid: null,
    message_timestamp_ms: '1796990000000',
  },
];

function silentClient(fetchCalls: FetchCall[], phoneAnswers: boolean) {
  const { client } = makeClientWithSock(fetchCalls);
  const reconnects: string[] = [];
  priv(client).reconnectNow = async (reason: string) => {
    reconnects.push(reason);
  };
  if (phoneAnswers) {
    // The phone's messaging-history.set lands through the stream: settle the waiter.
    priv(client).sock.fetchMessageHistory = async (count: number, key: any, ts: number) => {
      fetchCalls.push({ count, key, oldestTimestamp: ts });
      setImmediate(() => priv(client).settleHistoryBatch(new Map([['chat', 1]])));
    };
  }
  return { client, reconnects };
}

test('connected but silent: an answered probe keeps the session, an unanswered one reconnects; one check per window; 0 disables it', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_STALE_MESSAGES_MINUTES: '120',
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '5',
  });
  resetDurableStoreStateForTests();
  const { restore } = stubPool(sql => (isAnchorSelect(sql) ? probeAnchor : []));
  try {
    // Live traffic: the socket is delivering, nothing is asked.
    const quiet: FetchCall[] = [];
    const live = silentClient(quiet, true);
    priv(live.client).lastLiveMessageAt = Date.now() - 60_000;
    await priv(live.client).runWatchdog();
    assert.deepEqual(live.reconnects, [], 'a socket with live traffic is left alone');
    assert.equal(quiet.length, 0, 'no probe while live traffic flows');

    // A quiet account, 3h without a live upsert, phone answers the probe.
    const answered: FetchCall[] = [];
    const kept = silentClient(answered, true);
    priv(kept.client).lastLiveMessageAt = Date.now() - 3 * 60 * 60 * 1000;
    await priv(kept.client).runWatchdog();
    assert.equal(answered.length, 1, 'silence sends exactly one probe');
    assert.equal(answered[0].count, 1, 'the probe asks for a single message');
    assert.equal(answered[0].key.id, 'NEWEST', 'anchored on the most active chat');
    assert.deepEqual(kept.reconnects, [], 'an answered probe keeps the session');
    assert.equal(priv(kept.client).forceBackfillOnNextOpen, false, 'and asks for no catch-up');

    // The 01-12 incident: CONNECTED, silent, the probe never comes back.
    const lost: FetchCall[] = [];
    const dead = silentClient(lost, false);
    priv(dead.client).lastLiveMessageAt = Date.now() - 3 * 60 * 60 * 1000;
    await priv(dead.client).runWatchdog();
    assert.equal(dead.reconnects.length, 1, 'an unanswered probe forces a reconnect');
    assert.match(dead.reconnects[0], /no live messages/);
    assert.equal(priv(dead.client).forceBackfillOnNextOpen, true, 'with its catch-up');

    // Bounded: a second tick inside the same stale window neither probes nor loops.
    await priv(dead.client).runWatchdog();
    await priv(kept.client).runWatchdog();
    assert.equal(dead.reconnects.length, 1, 'at most one forced reconnect per stale window');
    assert.equal(answered.length, 1, 'at most one probe per stale window');
  } finally {
    restore();
    restoreEnv();
  }

  // A probe that throws (socket gone) is a failed probe, not a crash.
  const restoreThrow = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_STALE_MESSAGES_MINUTES: '120',
  });
  const { restore: restorePool } = stubPool(sql => (isAnchorSelect(sql) ? probeAnchor : []));
  try {
    const failing = silentClient([], false);
    priv(failing.client).sock.fetchMessageHistory = async () => {
      throw new Error('Connection Closed');
    };
    priv(failing.client).lastLiveMessageAt = Date.now() - 3 * 60 * 60 * 1000;
    await priv(failing.client).runWatchdog();
    assert.equal(failing.reconnects.length, 1, 'a probe error forces the reconnect');
  } finally {
    restorePool();
    restoreThrow();
  }

  const restoreOff = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_STALE_MESSAGES_MINUTES: '0',
  });
  try {
    const off: FetchCall[] = [];
    const { client, reconnects } = silentClient(off, true);
    priv(client).lastLiveMessageAt = Date.now() - 10 * 60 * 60 * 1000;
    await priv(client).runWatchdog();
    assert.deepEqual(reconnects, [], '0 disables the silent-session detection');
    assert.equal(off.length, 0, '0 sends no probe either');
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
    minDowntimeMs: 15 * 60 * 1000,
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
  // DGX-2122 downtime gate: default 15m, defensive ceiling 120m,
  // 0/negative = no gate (catch up on every open, the pre-gate behaviour).
  assert.equal(
    reconnectBackfillLimitsFromEnv({ WA_RECONNECT_BACKFILL_MIN_DOWNTIME_MINUTES: '0' })!
      .minDowntimeMs,
    0
  );
  assert.equal(
    reconnectBackfillLimitsFromEnv({ WA_RECONNECT_BACKFILL_MIN_DOWNTIME_MINUTES: '-3' })!
      .minDowntimeMs,
    0
  );
  assert.equal(
    reconnectBackfillLimitsFromEnv({ WA_RECONNECT_BACKFILL_MIN_DOWNTIME_MINUTES: '1000' })!
      .minDowntimeMs,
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

// ---------------------------------------------------------------------------
// F. Downtime gate (DGX-2122): WHEN to catch up, never how much
// ---------------------------------------------------------------------------

/** DGX-2122: one anchored chat, the gate at `minDowntime`, no socket and no DB. */
function gateHarness(minDowntime: string, extra: Record<string, string> = {}) {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_BACKFILL_MAX_MESSAGES: '200',
    WA_RECONNECT_BACKFILL_MIN_DOWNTIME_MINUTES: minDowntime,
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '5',
    ...extra,
  });
  resetDurableStoreStateForTests();
  const fetchCalls: FetchCall[] = [];
  const { restore } = stubPool(sql => (isAnchorSelect(sql) ? anchorRow(1, 30) : []));
  const { client, handlers } = makeClientWithSock(fetchCalls);
  return { client, handlers, fetchCalls, restore, restoreEnv };
}

test("DGX-2122: a seconds-long blip asks for nothing; a real cut asks with Dani's budget", async () => {
  const h = gateHarness('15');
  try {
    // The socket was down 30 s: WhatsApp re-delivers those on resume, and a
    // full request is what the phone shows as "sincronizándose".
    priv(h.client).lastDisconnectedAt = new Date(Date.now() - 30_000);
    await fireOpenAwaitBackfill(h.client, h.handlers);
    assert.equal(h.fetchCalls.length, 0, 'a blip never asks for the budget');

    // Down 20 min: the hole is real — same budget, same loop as before.
    priv(h.client).lastDisconnectedAt = new Date(Date.now() - 20 * 60_000);
    await fireOpenAwaitBackfill(h.client, h.handlers);
    assert.equal(h.fetchCalls.length, 1, 'a cut past the gate asks for catch-up');
    assert.equal(h.fetchCalls[0].count, 50, 'batch of 50 from the chat anchor');
  } finally {
    h.restore();
    h.restoreEnv();
  }
});

test('DGX-2122: MIN_DOWNTIME 0 disables the gate — a blip asks like before the gate', async () => {
  const h = gateHarness('0');
  try {
    priv(h.client).lastDisconnectedAt = new Date(Date.now() - 30_000);
    await fireOpenAwaitBackfill(h.client, h.handlers);
    assert.equal(h.fetchCalls.length, 1, 'gate off: the blip asks as it did pre-DGX-2122');
  } finally {
    h.restore();
    h.restoreEnv();
  }
});

test('DGX-2122: the silent-session watchdog keeps its catch-up despite the seconds-long forced blip', async () => {
  const h = gateHarness('15', { WA_RECONNECT_STALE_MESSAGES_MINUTES: '120' });
  try {
    // The 01-12 incident: CONNECTED for 3 h with nothing arriving. The
    // watchdog forces a reconnect whose close→open lasts only seconds —
    // without the forced flag the downtime gate would swallow this catch-up.
    priv(h.client).reconnectNow = async () => {
      priv(h.client).lastDisconnectedAt = new Date();
    };
    priv(h.client).lastLiveMessageAt = Date.now() - 3 * 60 * 60 * 1000;
    await priv(h.client).runWatchdog();
    await fireOpenAwaitBackfill(h.client, h.handlers);
    // INFRA-1740: first the unanswered one-message probe, then the catch-up.
    assert.deepEqual(
      h.fetchCalls.map(c => c.count),
      [1, 50],
      'the watchdog declares the hole; the gate does not eat it'
    );
  } finally {
    h.restore();
    h.restoreEnv();
  }
});
