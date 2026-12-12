import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BoundedMemoryStorage } from './bounded-storage';
import { createTelegramStorage, telegramUpdatesOptions } from './telegram-client';
import { NodeSqliteStorage, NodeSqliteStorageDriver } from './mtcute-node-sqlite-storage';

/**
 * DGX-2202 C1 — the connector must remember where it left off.
 *
 * mtcute's `updates: { catchUp: true }` re-fetches what Telegram holds from the
 * stored update state (kv keys `updates_pts/qts/date/seq`, see
 * @mtcute/core highlevel/storage/service/updates.js). That only works when the
 * state SURVIVES the process: with the house account's BoundedMemoryStorage the
 * kv dies with the pod, so a restart loses everything until the 30-min backfill
 * (the red this test pins). The fix: persistent SQLite storage (node:sqlite,
 * because the image cannot build better-sqlite3) on a volume + catchUp enabled
 * exactly when that storage is in use.
 *
 * The live half of the criterion (a real restart processing updates that
 * arrived while down) is measured post-deploy as C5.
 */

/** The client normally calls driver.setup(); standalone use needs the stub. */
function setupDriver(driver: NodeSqliteStorage['driver']) {
  const log = { mgr: { level: 0 }, verbose: () => {} };
  const platform = { beforeExit: () => () => {} };
  driver.setup({ ...log, create: () => log } as never, platform as never);
}

/** Same encoding mtcute's UpdatesStateService uses (int32 LE). */
function int32(n: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setInt32(0, n, true);
  return buf;
}

/** Same decoding (typed.toDataView in mtcute): the blob may be a view, not a raw buffer. */
function readInt32(v: ArrayBufferView): number {
  return new DataView(v.buffer, v.byteOffset, v.byteLength).getInt32(0, true);
}

test('update state written to a NodeSqliteStorage file survives a new provider on it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mtcute-state-'));
  const file = join(dir, 'mtcute.sqlite');
  try {
    const first = new NodeSqliteStorage(file);
    setupDriver(first.driver);
    await first.driver.load();
    await first.kv.set('updates_pts', int32(1234));
    await first.kv.set('updates_date', int32(1700000000));
    // What the client does on every state save (and on disconnect): flush
    // _writeLater'd rows to the file before the connection closes.
    await first.driver.save();
    await first.driver.destroy();
    // C4: the file carries the auth key — owner-only.
    assert.equal(statSync(file).mode & 0o777, 0o600);

    // Restart: a fresh provider over the same file reads the state back.
    const second = new NodeSqliteStorage(file);
    setupDriver(second.driver);
    await second.driver.load();
    assert.equal(readInt32((await second.kv.get('updates_pts'))!), 1234);
    assert.equal(readInt32((await second.kv.get('updates_date'))!), 1700000000);
    await second.driver.destroy();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the old in-memory storage loses the update state on restart (the red)', async () => {
  const storage = new BoundedMemoryStorage(100, 100);
  await storage.kv.set('updates_pts', int32(1234));
  // A restart builds a NEW provider — the old one's kv is gone with the process.
  const restarted = new BoundedMemoryStorage(100, 100);
  assert.equal(await restarted.kv.get('updates_pts'), null);
});

test('house account with a storage path gets persistent SQLite; without one, the legacy path', () => {
  const persistent = createTelegramStorage(null, () => {}, '/tmp/mtcute.sqlite');
  assert.ok(
    persistent instanceof NodeSqliteStorage,
    'expected NodeSqliteStorage for a house account with a path'
  );
  assert.ok(persistent.driver instanceof NodeSqliteStorageDriver);

  // No path (and the per-sub hooked path) keep the exact legacy storage.
  assert.ok(createTelegramStorage(null, () => {}) instanceof BoundedMemoryStorage);
  const hooked = createTelegramStorage('sub-1', () => {});
  assert.ok(!(hooked instanceof NodeSqliteStorage));
});

test('catchUp is enabled only with persisted state', () => {
  assert.deepEqual(telegramUpdatesOptions(false), { disableNoDispatch: true });
  assert.deepEqual(telegramUpdatesOptions(true), { disableNoDispatch: true, catchUp: true });
});
