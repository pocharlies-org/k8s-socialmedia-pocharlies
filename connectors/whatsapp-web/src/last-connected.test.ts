/**
 * MSG-66: the last time the session was connected survives a restart, so the
 * DGX-2122 downtime gate also applies to the first open of a process, and a
 * longer outage is asked for from that mark. No socket and no DB.
 *
 * Messages that arrive during a short stop are not the catch-up's job: WhatsApp
 * delivers them on resume as a `messages.upsert` of type `append`.
 */
import './test-env';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resetDurableStoreStateForTests } from './durable-message-store';
import {
  fireOpenAwaitBackfill,
  isAnchorSelect,
  makeClientWithSock,
  priv,
  stubPool,
  useBackfillEnv,
  type FetchCall,
} from './test-support/backfill';

process.env.WA_DIRECT_PRIVACY_PREFLIGHT = 'false';

const minutesAgo = (m: number): Date => new Date(Date.now() - m * 60_000);

function anchor(jid: string) {
  return {
    conversation_id: `professional:${jid}`,
    wa_message_id: `professional:${jid}-1`,
    remote_jid: jid,
    from_me: false,
    participant_jid: null,
    message_timestamp_ms: minutesAgo(90),
  };
}

/** A fresh process over `sessionPath`, its marks loaded as connect() does. */
async function harness(sessionPath: string) {
  const restoreEnv = useBackfillEnv({
    CONNECTOR_ACCOUNT: 'professional',
    WA_RECONNECT_BACKFILL_MIN_DOWNTIME_MINUTES: '15',
    WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS: '5',
  });
  resetDurableStoreStateForTests();
  const { restore } = stubPool(sql =>
    isAnchorSelect(sql) ? [anchor('111@s.whatsapp.net'), anchor('222@s.whatsapp.net')] : []
  );
  const fetchCalls: FetchCall[] = [];
  const { client, handlers } = makeClientWithSock(fetchCalls);
  priv(client).sessionPath = sessionPath;
  await priv(client).loadLastConnected(join(sessionPath, 'baileys-auth'));
  return {
    client,
    handlers,
    fetchCalls,
    done: () => {
      restore();
      restoreEnv();
    },
  };
}

async function session(): Promise<{ path: string; mark: (at: Date) => Promise<void> }> {
  const path = await mkdtemp(join(tmpdir(), 'wa-last-connected-'));
  return { path, mark: at => writeFile(join(path, 'last-connected-at'), at.toISOString()) };
}

test('a restart after a short stop asks the phone for nothing', async () => {
  const s = await session();
  await s.mark(minutesAgo(2));
  const h = await harness(s.path);
  try {
    await fireOpenAwaitBackfill(h.client, h.handlers);
    assert.equal(h.fetchCalls.length, 0);
  } finally {
    h.done();
    await rm(s.path, { recursive: true, force: true });
  }
});

test('a restart after more than 15 minutes asks; an unanswering phone is asked once', async () => {
  const s = await session();
  await s.mark(minutesAgo(40));
  const h = await harness(s.path);
  try {
    await fireOpenAwaitBackfill(h.client, h.handlers);
    assert.equal(h.fetchCalls.length, 1, 'the second chat is not asked after a timeout');
    assert.equal(h.fetchCalls[0].count, 50);
  } finally {
    h.done();
    await rm(s.path, { recursive: true, force: true });
  }
});

test('first start of this version: the mark comes from the newest auth file', async () => {
  const s = await session();
  const { mkdir } = await import('node:fs/promises');
  const auth = join(s.path, 'baileys-auth');
  await mkdir(auth);
  for (const [name, age] of [
    ['creds.json', 600],
    ['session-1.json', 3],
  ] as const) {
    await writeFile(join(auth, name), '{}');
    await utimes(join(auth, name), minutesAgo(age), minutesAgo(age));
  }
  const h = await harness(s.path);
  try {
    await fireOpenAwaitBackfill(h.client, h.handlers);
    assert.equal(h.fetchCalls.length, 0, 'seen 3 minutes ago: short stop');
  } finally {
    h.done();
    await rm(s.path, { recursive: true, force: true });
  }
});

test('failed retries do not move the outage start; a live drop stores the mark', async () => {
  const s = await session();
  await s.mark(minutesAgo(40));
  const h = await harness(s.path);
  try {
    priv(h.client).scheduleReconnect = () => {};
    const start = priv(h.client).lastDisconnectedAt.getTime();
    priv(h.client).ready = false;
    await h.handlers['connection.update']({ connection: 'close' });
    assert.equal(priv(h.client).lastDisconnectedAt.getTime(), start);

    priv(h.client).ready = true;
    await h.handlers['connection.update']({ connection: 'close' });
    const stored = Date.parse(await readFile(join(s.path, 'last-connected-at'), 'utf8'));
    assert.ok(stored > Date.now() - 5_000);
  } finally {
    h.done();
    await rm(s.path, { recursive: true, force: true });
  }
});

test('the mark is not advanced while a catch-up is running', async () => {
  const s = await session();
  const before = minutesAgo(40);
  await s.mark(before);
  const h = await harness(s.path);
  try {
    priv(h.client).reconnectBackfillInFlight = true;
    priv(h.client).saveLastConnected();
    assert.equal(await readFile(join(s.path, 'last-connected-at'), 'utf8'), before.toISOString());
  } finally {
    h.done();
    await rm(s.path, { recursive: true, force: true });
  }
});
