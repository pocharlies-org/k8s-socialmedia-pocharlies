/**
 * INFRA-288 (P1 of INFRA-112) + INFRA-1665: catch-up of the gap between a
 * Baileys disconnect and the reconnect.
 *
 * Criteria, no socket and no DB:
 *  A. volume/batch caps; one anchor per chat ordered by recent activity,
 *     right-edge timestamp in seconds (INFRA-1665 defect 1, DGX-2268).
 *  B. defaults, defensive ceilings and OFF (a 0 flag = zero fetches).
 *  C. the replayed messages are ingested as source=baileys_history_sync with
 *     publishEvent=false, and only while the history window is armed.
 *  D. a cut longer than the old 6h window pages backwards from the right edge
 *     until the outage start (INFRA-1665 defect 2/3, DGX-2268).
 *  G. DGX-2268: the gap after the newest stored message is recovered; the
 *     request uses the PN JID and seconds; bounded backwards paging.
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
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '5000',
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
    // The phone answers each request with an empty history.
    priv(client).sock.fetchMessageHistory = async (count: number, key: any, ts: number) => {
      fetchCalls.push({ count, key, oldestTimestamp: ts });
      setImmediate(() => void handlers['messaging-history.set']({ chats: [], messages: [] }));
      return 'stub';
    };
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
    assert.equal(fetchCalls[0].key.id, '', 'right-edge anchor carries no message key');
    assert.equal(fetchCalls[0].key.remoteJid, '111@s.whatsapp.net');
    const nowSec = Math.floor(Date.now() / 1000);
    assert.ok(
      fetchCalls.every(c => c.oldestTimestamp > nowSec - 10 && c.oldestTimestamp <= nowSec + 2),
      'right-edge anchor timestamp is in seconds at reconnect time'
    );
  } finally {
    restore();
    restoreEnv();
  }
});

// ---------------------------------------------------------------------------
// D. A cut longer than the old 6h window pages backwards to the outage start
// ---------------------------------------------------------------------------

test('a cut longer than the old 6h window closes: pages backwards from the right edge until the outage start', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_BACKFILL_MAX_MESSAGES: '500',
    WA_RECONNECT_BACKFILL_MAX_MINUTES: '0', // no wall-clock cap inside the test
    WA_RECONNECT_BACKFILL_MIN_DOWNTIME_MINUTES: '0',
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '20',
  });
  resetDurableStoreStateForTests();
  const fetchCalls: FetchCall[] = [];
  const ingestCalls: { msg: WAMessage; options: any }[] = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const outageStartSec = nowSec - 20 * 60 * 60; // 20h hole = 3x the old 6h window
  // 170 messages spread over the hole, newest last.
  const phoneMessages: PhoneMessage[] = Array.from({ length: 170 }, (_, i) => ({
    id: `HOLE${i}`,
    fromMe: i % 2 === 0,
    tsSec: outageStartSec + 60 + i * Math.floor((19 * 3600) / 170),
  }));
  const { restore } = stubPool(
    anchorRows([
      {
        conversation_id: 'professional:34600@c.us',
        wa_message_id: 'professional:OLDEST',
        remote_jid: '34600@s.whatsapp.net',
        from_me: false,
        participant_jid: null,
        message_timestamp_ms: new Date((outageStartSec - 60) * 1000),
      },
    ])
  );
  try {
    const { client, handlers } = makeClientWithSock(fetchCalls);
    stubIngest(client, ingestCalls);
    priv(client).lastDisconnectedAt = new Date(outageStartSec * 1000);
    priv(client).sock.fetchMessageHistory = makePhone(
      handlers,
      { '34600@c.us': phoneMessages },
      fetchCalls
    );
    const result = await client.backfillReconnectWindow();

    assert.ok(
      fetchCalls.length >= 4,
      `keeps paging past the old 6h window (got ${fetchCalls.length} batches)`
    );
    assert.equal(
      fetchCalls[0].key.id,
      '',
      'starts from the right edge, never the old newest stored'
    );
    assert.ok(
      Math.abs(fetchCalls[0].oldestTimestamp - nowSec) <= 5,
      `first request anchors at the reconnect edge in seconds (got ${fetchCalls[0].oldestTimestamp})`
    );
    assert.ok(
      fetchCalls.every(c => c.oldestTimestamp < 1e11),
      'every anchor timestamp is seconds'
    );
    assert.equal(ingestCalls.length, 170, 'the whole 20h hole closed');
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

function silentClient(
  fetchCalls: FetchCall[],
  phoneAnswer: 'messages' | 'empty' | 'none',
  serverPing: 'ok' | 'fail' | 'absent' = 'absent',
  pingCalls: any[] = []
) {
  const { client } = makeClientWithSock(fetchCalls);
  const reconnects: string[] = [];
  priv(client).reconnectNow = async (reason: string) => {
    reconnects.push(reason);
  };
  if (serverPing !== 'absent') {
    priv(client).sock.query = async (node: any) => {
      pingCalls.push(node);
      if (serverPing === 'fail') throw new Error('Timed out waiting for response to query');
      return { tag: 'iq', attrs: { id: node?.attrs?.id, type: 'result' } };
    };
  }
  if (phoneAnswer !== 'none') {
    // The phone's messaging-history.set lands through the stream: settle the waiter.
    priv(client).sock.fetchMessageHistory = async (count: number, key: any, ts: number) => {
      fetchCalls.push({ count, key, oldestTimestamp: ts });
      setImmediate(() =>
        priv(client).settleHistoryBatch({
          oldestByChat:
            phoneAnswer === 'messages'
              ? new Map([['chat', { key: { remoteJid: 'chat', id: 'M' } as any, timestampMs: 1 }]])
              : new Map(),
          answered: true,
        })
      );
    };
  }
  return { client, reconnects };
}

test('connected but silent: an answered probe keeps the session; a timeout reconnects only if the server ping also fails; one check per window; 0 disables it', async () => {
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
    const live = silentClient(quiet, 'messages');
    priv(live.client).lastLiveMessageAt = Date.now() - 60_000;
    await priv(live.client).runWatchdog();
    assert.deepEqual(live.reconnects, [], 'a socket with live traffic is left alone');
    assert.equal(quiet.length, 0, 'no probe while live traffic flows');

    // A quiet account, 3h without a live upsert, phone answers the probe.
    const answered: FetchCall[] = [];
    const kept = silentClient(answered, 'messages');
    priv(kept.client).lastLiveMessageAt = Date.now() - 3 * 60 * 60 * 1000;
    await priv(kept.client).runWatchdog();
    assert.equal(answered.length, 1, 'silence sends exactly one probe');
    assert.equal(answered[0].count, 1, 'the probe asks for a single message');
    assert.equal(answered[0].key.id, 'NEWEST', 'anchored on the most active chat');
    assert.deepEqual(kept.reconnects, [], 'an answered probe keeps the session');
    assert.equal(priv(kept.client).forceBackfillOnNextOpen, false, 'and asks for no catch-up');

    // The 01-12 incident: CONNECTED, silent, the phone does not answer and the
    // socket is unreachable at the server too.
    const lost: FetchCall[] = [];
    const dead = silentClient(lost, 'none', 'fail');
    priv(dead.client).lastLiveMessageAt = Date.now() - 3 * 60 * 60 * 1000;
    await priv(dead.client).runWatchdog();
    assert.equal(
      dead.reconnects.length,
      1,
      'an unanswered probe plus failed server ping reconnects'
    );
    assert.match(dead.reconnects[0], /no live messages/);
    assert.equal(priv(dead.client).forceBackfillOnNextOpen, true, 'with its catch-up');

    // A closed websocket forces a reconnect even if the ping stub would answer.
    const closed: FetchCall[] = [];
    const down = silentClient(closed, 'none', 'ok');
    priv(down.client).sock.ws = { isOpen: false };
    priv(down.client).lastLiveMessageAt = Date.now() - 3 * 60 * 60 * 1000;
    await priv(down.client).runWatchdog();
    assert.equal(down.reconnects.length, 1, 'a closed websocket forces a reconnect');

    // Bounded: a second tick inside the same stale window neither probes nor loops.
    await priv(dead.client).runWatchdog();
    await priv(kept.client).runWatchdog();
    assert.equal(dead.reconnects.length, 1, 'at most one forced reconnect per stale window');
    assert.equal(answered.length, 1, 'at most one probe per stale window');
  } finally {
    restore();
    restoreEnv();
  }

  // A probe that throws (socket gone) is checked against the server too.
  const restoreThrow = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_STALE_MESSAGES_MINUTES: '120',
  });
  const { restore: restorePool } = stubPool(sql => (isAnchorSelect(sql) ? probeAnchor : []));
  try {
    const failing = silentClient([], 'none', 'fail');
    priv(failing.client).sock.fetchMessageHistory = async () => {
      throw new Error('Connection Closed');
    };
    priv(failing.client).lastLiveMessageAt = Date.now() - 3 * 60 * 60 * 1000;
    await priv(failing.client).runWatchdog();
    assert.equal(
      failing.reconnects.length,
      1,
      'a probe error with a dead server forces the reconnect'
    );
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
    const { client, reconnects } = silentClient(off, 'messages');
    priv(client).lastLiveMessageAt = Date.now() - 10 * 60 * 60 * 1000;
    await priv(client).runWatchdog();
    assert.deepEqual(reconnects, [], '0 disables the silent-session detection');
    assert.equal(off.length, 0, '0 sends no probe either');
  } finally {
    restoreOff();
  }
});

test('connected but silent: an empty messaging-history.set answer still proves the stream is alive', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_STALE_MESSAGES_MINUTES: '120',
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '5',
  });
  resetDurableStoreStateForTests();
  const { restore } = stubPool(sql => (isAnchorSelect(sql) ? probeAnchor : []));
  try {
    const probe: FetchCall[] = [];
    const { client, reconnects } = silentClient(probe, 'empty');
    priv(client).lastLiveMessageAt = Date.now() - 3 * 60 * 60 * 1000;
    await priv(client).runWatchdog();
    assert.equal(probe.length, 1, 'silence sends the probe');
    assert.deepEqual(reconnects, [], 'an empty answer keeps the session');
    assert.equal(priv(client).forceBackfillOnNextOpen, false, 'and asks for no catch-up');
  } finally {
    restore();
    restoreEnv();
  }
});

test('connected but silent: when the phone does not answer history but the server ping answers, the session is kept', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_STALE_MESSAGES_MINUTES: '120',
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '5',
  });
  resetDurableStoreStateForTests();
  const { restore } = stubPool(sql => (isAnchorSelect(sql) ? probeAnchor : []));
  try {
    const probe: FetchCall[] = [];
    const pings: any[] = [];
    const { client, reconnects } = silentClient(probe, 'none', 'ok', pings);
    priv(client).lastLiveMessageAt = Date.now() - 3 * 60 * 60 * 1000;
    await priv(client).runWatchdog();
    assert.equal(probe.length, 1, 'silence sends the history probe');
    assert.equal(pings.length, 1, 'the timeout falls back to a server ping');
    assert.equal(pings[0].attrs.to, 's.whatsapp.net', 'the ping goes to WhatsApp');
    assert.equal(pings[0].attrs.xmlns, 'w:p', 'same ping stanza as Baileys keepalive');
    assert.equal(pings[0].content[0].tag, 'ping');
    assert.deepEqual(reconnects, [], 'a live server keeps the session when the phone is silent');
    assert.equal(priv(client).forceBackfillOnNextOpen, false, 'and asks for no catch-up');
  } finally {
    restore();
    restoreEnv();
  }
});

test('connected but silent: after 12h with the phone still unanswered the watchdog forces a safety reconnect with catch-up; before that, answered or ping-failing keep their behaviour', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_STALE_MESSAGES_MINUTES: '120',
    WA_RECONNECT_SAFETY_MINUTES: undefined,
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '5',
  });
  resetDurableStoreStateForTests();
  const { restore } = stubPool(sql => (isAnchorSelect(sql) ? probeAnchor : []));
  try {
    // Between 2h and 12h of silence, phone silent, server ping alive: kept.
    for (const ageMin of [120, 11 * 60]) {
      const probe: FetchCall[] = [];
      const { client, reconnects } = silentClient(probe, 'none', 'ok');
      priv(client).lastLiveMessageAt = Date.now() - ageMin * 60_000;
      await priv(client).runWatchdog();
      assert.equal(probe.length, 1, `a probe runs at ${ageMin}m`);
      assert.deepEqual(reconnects, [], `kept before the 12h safety threshold (${ageMin}m)`);
      assert.equal(priv(client).forceBackfillOnNextOpen, false);
    }

    // 12h reached: one warning and one safety reconnect with its catch-up.
    const overdue: FetchCall[] = [];
    const pings: any[] = [];
    const warns: string[] = [];
    const safety = silentClient(overdue, 'none', 'ok', pings);
    priv(safety.client).logger = {
      info() {},
      warn(m: string) {
        warns.push(m);
      },
      error() {},
      debug() {},
    };
    priv(safety.client).lastLiveMessageAt = Date.now() - 12 * 60 * 60 * 1000 - 60_000;
    await priv(safety.client).runWatchdog();
    assert.equal(pings.length, 1, 'the phone is probed before the safety reconnect');
    assert.equal(
      safety.reconnects.length,
      1,
      '12h silent with the phone unanswered forces a reconnect'
    );
    assert.match(safety.reconnects[0], /safety reconnect/);
    assert.equal(priv(safety.client).forceBackfillOnNextOpen, true, 'with its catch-up');
    assert.equal(
      warns.filter(w => /forcing safety reconnect/.test(w)).length,
      1,
      'a clear warning names the safety reconnect'
    );
    // A second tick inside the same stale window does not reconnect again.
    await priv(safety.client).runWatchdog();
    assert.equal(safety.reconnects.length, 1, 'one safety reconnect per window');

    // The phone answering keeps the session even past 12h.
    const answered: FetchCall[] = [];
    const alive = silentClient(answered, 'empty');
    priv(alive.client).lastLiveMessageAt = Date.now() - 13 * 60 * 60 * 1000;
    await priv(alive.client).runWatchdog();
    assert.deepEqual(alive.reconnects, [], 'an answered probe keeps the session past 12h');
    assert.equal(priv(alive.client).forceBackfillOnNextOpen, false);

    // Server unreachable at 13h: the existing forced reconnect path.
    const lost: FetchCall[] = [];
    const dead = silentClient(lost, 'none', 'fail');
    priv(dead.client).lastLiveMessageAt = Date.now() - 13 * 60 * 60 * 1000;
    await priv(dead.client).runWatchdog();
    assert.equal(dead.reconnects.length, 1, 'a dead server still reconnects');
    assert.match(dead.reconnects[0], /no live messages/);
    assert.equal(priv(dead.client).forceBackfillOnNextOpen, true);
  } finally {
    restore();
    restoreEnv();
  }

  const restoreOff = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_STALE_MESSAGES_MINUTES: '120',
    WA_RECONNECT_SAFETY_MINUTES: '0',
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '5',
  });
  resetDurableStoreStateForTests();
  const { restore: restorePool } = stubPool(sql => (isAnchorSelect(sql) ? probeAnchor : []));
  try {
    const probe: FetchCall[] = [];
    const { client, reconnects } = silentClient(probe, 'none', 'ok');
    priv(client).lastLiveMessageAt = Date.now() - 13 * 60 * 60 * 1000;
    await priv(client).runWatchdog();
    assert.equal(probe.length, 1, 'the probe still runs with the safety net off');
    assert.deepEqual(reconnects, [], '0 disables the 12h safety reconnect');
    assert.equal(priv(client).forceBackfillOnNextOpen, false);
  } finally {
    restorePool();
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

// ---------------------------------------------------------------------------
// G. DGX-2268: the phone pages BACKWARDS (Baileys: fetchMessageHistory asks
//    for messages older than the anchor), so a gap that lives AFTER the newest
//    stored message needs the anchor at the RIGHT edge of the dropped window
//    and the loop must page backwards to the window mark.
// ---------------------------------------------------------------------------

interface PhoneMessage {
  id: string;
  fromMe: boolean;
  tsSec: number;
}

/**
 * Fake primary phone that behaves like Baileys documents fetchMessageHistory:
 * it returns up to `count` messages strictly BEFORE the anchor, newest first.
 * A real anchor id locates its message; an empty id anchors on the timestamp
 * boundary (seconds). @lid DMs are never answered (mautrix/whatsapp#969).
 */
function makePhone(
  handlers: Record<string, (update: any) => unknown>,
  chats: Record<string, PhoneMessage[]>,
  fetchCalls: FetchCall[]
): (count: number, key: any, ts: number) => Promise<string> {
  const norm = (jid: string) =>
    jid.endsWith('@s.whatsapp.net') ? jid.replace('@s.whatsapp.net', '@c.us') : jid;
  return async (count, key, ts) => {
    fetchCalls.push({ count, key, oldestTimestamp: ts });
    const jid: string = key?.remoteJid || '';
    if (jid.endsWith('@lid')) return 'stub';
    const list = chats[norm(jid)] || chats[jid] || [];
    const sorted = [...list].sort((a, b) => b.tsSec - a.tsSec);
    let before: PhoneMessage[];
    if (key.id) {
      const idx = sorted.findIndex(m => m.id === key.id);
      before = idx >= 0 ? sorted.slice(idx + 1) : [];
    } else {
      // Timestamp boundary is seconds; a millisecond value lands nowhere.
      if (ts > 1e11) return 'stub';
      before = sorted.filter(m => m.tsSec <= ts);
    }
    const picked = before.slice(0, count);
    if (picked.length) {
      const messages = picked.reverse().map(
        m =>
          ({
            key: { remoteJid: norm(jid), id: m.id, fromMe: m.fromMe },
            message: { conversation: m.id },
            messageTimestamp: m.tsSec,
          }) as WAMessage
      );
      void Promise.resolve().then(() =>
        handlers['messaging-history.set']({ chats: [], messages, isLatest: false })
      );
    }
    return 'stub';
  };
}

function stubIngest(client: BaileysClient, calls: { msg: WAMessage; options: any }[]): void {
  priv(client).ingestMessage = async (msg: WAMessage, options: any) => {
    calls.push({ msg, options });
    const jid = String(msg.key.remoteJid || '');
    const conversationId = jid.endsWith('@s.whatsapp.net')
      ? jid.replace('@s.whatsapp.net', '@c.us')
      : jid;
    return {
      inserted: 1,
      waMessage: {
        waMessageId: `professional:${msg.key.id}`,
        waTimestamp: new Date(Number(msg.messageTimestamp) * 1000),
        conversationId,
        senderWaId: conversationId,
        content: null,
        messageType: 'TEXT',
        isForwarded: false,
      },
    };
  };
}

function captureBackfillLogs(client: BaileysClient): string[] {
  const logs: string[] = [];
  const record = (m: unknown) => logs.push(String(m));
  priv(client).logger = { info: record, warn: record, error: record, debug: record };
  return logs;
}

function anchorRows(rows: Rows): (sql: string) => Rows {
  return sql => (isAnchorSelect(sql) ? rows : []);
}

test('DGX-2268 C1/C2: a message newer than the newest stored one enters through the reconnect backfill', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_BACKFILL_MIN_DOWNTIME_MINUTES: '0',
    WA_RECONNECT_BACKFILL_MAX_MESSAGES: '200',
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '20',
  });
  resetDurableStoreStateForTests();
  const nowSec = Math.floor(Date.now() / 1000);
  const holaSec = nowSec - 600;
  const perdidoSec = nowSec - 300;
  const oldSec = nowSec - 3600;
  const fetchCalls: FetchCall[] = [];
  const ingestCalls: { msg: WAMessage; options: any }[] = [];
  const { restore } = stubPool(
    anchorRows([
      {
        conversation_id: 'professional:34600@c.us',
        wa_message_id: 'professional:HOLA',
        remote_jid: '34600@s.whatsapp.net',
        from_me: true,
        participant_jid: null,
        message_timestamp_ms: new Date(holaSec * 1000),
      },
    ])
  );
  try {
    const { client, handlers } = makeClientWithSock(fetchCalls);
    stubIngest(client, ingestCalls);
    priv(client).sock.fetchMessageHistory = makePhone(
      handlers,
      {
        '34600@c.us': [
          { id: 'OLD', fromMe: false, tsSec: oldSec },
          { id: 'HOLA', fromMe: true, tsSec: holaSec },
          { id: 'PERDIDO', fromMe: true, tsSec: perdidoSec },
        ],
      },
      fetchCalls
    );
    await client.backfillReconnectWindow();
    assert.ok(
      ingestCalls.some(c => c.msg.key.id === 'PERDIDO'),
      `the message newer than the newest saved one must enter (fetched: ${JSON.stringify(
        fetchCalls.map(f => [f.key.id, f.oldestTimestamp])
      )})`
    );
  } finally {
    restore();
    restoreEnv();
  }
});

test('DGX-2268 C3: the request carries the user (PN) JID and timestamp in seconds, and the phone answers', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_BACKFILL_MIN_DOWNTIME_MINUTES: '0',
    WA_RECONNECT_BACKFILL_MAX_MESSAGES: '200',
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '20',
  });
  resetDurableStoreStateForTests();
  const nowSec = Math.floor(Date.now() / 1000);
  const lid = '34600000001@lid';
  const pn = '34600000001@s.whatsapp.net';
  const fetchCalls: FetchCall[] = [];
  const ingestCalls: { msg: WAMessage; options: any }[] = [];
  const { restore } = stubPool(
    anchorRows([
      {
        conversation_id: `professional:${lid}`,
        wa_message_id: 'professional:HOLA',
        remote_jid: lid,
        from_me: true,
        participant_jid: null,
        message_timestamp_ms: new Date((nowSec - 600) * 1000),
        wa_chat_id: `professional:${pn}`,
      },
    ])
  );
  try {
    const { client, handlers } = makeClientWithSock(fetchCalls);
    stubIngest(client, ingestCalls);
    priv(client).sock.fetchMessageHistory = makePhone(
      handlers,
      {
        '34600000001@c.us': [
          { id: 'OLD', fromMe: false, tsSec: nowSec - 3600 },
          { id: 'HOLA', fromMe: true, tsSec: nowSec - 600 },
          { id: 'PERDIDO', fromMe: true, tsSec: nowSec - 300 },
        ],
      },
      fetchCalls
    );
    await client.backfillReconnectWindow();
    assert.ok(fetchCalls.length >= 1, 'the backfill asked the phone');
    const first = fetchCalls[0];
    assert.equal(first.key.remoteJid, pn, 'PN JID on the wire, never @lid');
    assert.equal(first.key.id, '', 'right-edge anchor (no message key)');
    assert.ok(
      first.oldestTimestamp > 1e9 && first.oldestTimestamp < 1e11,
      `timestamp in seconds (got ${first.oldestTimestamp})`
    );
    assert.ok(ingestCalls.length > 0, 'the phone answered non-empty for a chat with messages');
    assert.ok(ingestCalls.some(c => c.msg.key.id === 'PERDIDO'));
  } finally {
    restore();
    restoreEnv();
  }
});

test('DGX-2268 C3: a @lid chat without wa_chat_id resolves its PN through Baileys lidMapping', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_BACKFILL_MIN_DOWNTIME_MINUTES: '0',
    WA_RECONNECT_BACKFILL_MAX_MESSAGES: '200',
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '20',
  });
  resetDurableStoreStateForTests();
  const nowSec = Math.floor(Date.now() / 1000);
  const lid = '34600000002@lid';
  const pn = '34600000002@s.whatsapp.net';
  const fetchCalls: FetchCall[] = [];
  const ingestCalls: { msg: WAMessage; options: any }[] = [];
  const { restore } = stubPool(
    anchorRows([
      {
        conversation_id: `professional:${lid}`,
        wa_message_id: 'professional:HOLA',
        remote_jid: lid,
        from_me: true,
        participant_jid: null,
        message_timestamp_ms: new Date((nowSec - 600) * 1000),
        wa_chat_id: null,
      },
    ])
  );
  try {
    const { client, handlers } = makeClientWithSock(fetchCalls);
    stubIngest(client, ingestCalls);
    priv(client).sock.signalRepository = {
      lidMapping: { getPNForLID: async (jid: string) => (jid === lid ? pn : null) },
    };
    priv(client).sock.fetchMessageHistory = makePhone(
      handlers,
      {
        '34600000002@c.us': [{ id: 'PERDIDO', fromMe: true, tsSec: nowSec - 300 }],
      },
      fetchCalls
    );
    await client.backfillReconnectWindow();
    assert.ok(fetchCalls.length >= 1);
    assert.equal(fetchCalls[0].key.remoteJid, pn, 'LID resolved to PN before the wire');
    assert.ok(ingestCalls.some(c => c.msg.key.id === 'PERDIDO'));
  } finally {
    restore();
    restoreEnv();
  }
});

test('DGX-2268 C2/C4: pages backwards in batches until the window mark and stops at the budget; the log names the bound', async () => {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_BACKFILL_MIN_DOWNTIME_MINUTES: '0',
    WA_RECONNECT_BACKFILL_MAX_MESSAGES: '200',
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '20',
  });
  resetDurableStoreStateForTests();
  const nowSec = Math.floor(Date.now() / 1000);
  const phoneMessages: PhoneMessage[] = Array.from({ length: 130 }, (_, i) => ({
    id: `M${i}`,
    fromMe: i % 2 === 0,
    tsSec: nowSec - 10 - i * 20,
  }));
  const fetchCalls: FetchCall[] = [];
  const ingestCalls: { msg: WAMessage; options: any }[] = [];
  const { restore } = stubPool(
    anchorRows([
      {
        conversation_id: 'professional:34600@c.us',
        wa_message_id: 'professional:OLDEST',
        remote_jid: '34600@s.whatsapp.net',
        from_me: false,
        participant_jid: null,
        message_timestamp_ms: new Date((nowSec - 7200) * 1000),
      },
    ])
  );
  try {
    const { client, handlers } = makeClientWithSock(fetchCalls);
    const logs = captureBackfillLogs(client);
    stubIngest(client, ingestCalls);
    priv(client).lastDisconnectedAt = new Date((nowSec - 3600) * 1000);
    priv(client).sock.fetchMessageHistory = makePhone(
      handlers,
      {
        '34600@c.us': phoneMessages,
      },
      fetchCalls
    );
    const result = await client.backfillReconnectWindow();
    assert.equal(result.chats, 1);
    assert.ok(result.requested <= 200, `bounded by MAX_MESSAGES (got ${result.requested})`);
    assert.deepEqual(
      fetchCalls.map(c => c.key.id),
      ['', 'M49', 'M99', 'M129'],
      'first anchors the right edge; each next batch anchors on the previous oldest'
    );
    assert.equal(ingestCalls.length, 130, 'every message in the gap entered');
    const summary = logs.find(l => l.startsWith('reconnect backfill requested='))!;
    assert.match(
      summary,
      /requested=200 chats=1 maxMessages=200 maxRunMs=900000 stopped=max_messages/,
      `log names the bound and its effect (got: ${summary})`
    );
  } finally {
    restore();
    restoreEnv();
  }
});
