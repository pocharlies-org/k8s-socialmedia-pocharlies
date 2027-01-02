import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { purgeOld, retentionCuts } from '../lib/retention.mjs';
import { createWorkerHandler } from '../lib/worker-app.mjs';
import { FakeStore } from './fake-store.mjs';
import { INTERNAL, makeWorkerCfg as makeCfg } from './worker-helpers.mjs';

const VERIFIED = '-1003365295248';
const OPEN = '-1003672565710';

test('S6 retención: cortes por defecto (90 accesos, 7 sesiones, 365 hallazgos, 90 baneados) en Madrid', () => {
  const now = Date.parse('2027-01-02T12:00:00Z');
  const c = retentionCuts({ cfg: { verifiedChatId: VERIFIED, openChatId: OPEN }, now });
  assert.deepEqual(c.days, { access: 90, sessions: 7, problems: 365, banned: 90 });
  assert.equal(c.today, '2027-01-02');
  assert.equal(c.todayStart, '2027-01-01T23:00:00.000Z');
  assert.equal(c.accessBefore, '2026-10-04T12:00:00.000Z');
  assert.equal(c.sessionsBefore, '2026-12-26T12:00:00.000Z');
  assert.equal(c.problemsBeforeDay, '2026-01-02');
  assert.equal(c.bannedBefore, '2026-10-04T12:00:00.000Z');
});

test('S6 retención: 0 días apaga la purga de esa tabla y el resto sigue', async () => {
  const store = new FakeStore();
  const now = Date.parse('2027-01-02T12:00:00Z');
  const cfg = { verifiedChatId: VERIFIED, openChatId: OPEN, retentionAccessDays: 0, retentionSessionsDays: 7, retentionProblemsDays: 0, retentionBannedDays: 0 };
  const r = await purgeOld({ store, cfg, now, log: { error() {} } });
  assert.equal(r.skipped.access, 'off');
  assert.equal(r.skipped.problems, 'off');
  assert.equal(r.skipped.banned, 'off');
  assert.equal(r.deleted.sessions, 2);
  assert.deepEqual(store.purgeCalls.map(c => c[0]), ['sessions']);
});

test('S6 retención: si la instantánea de baneados no está fresca no se borra ninguna', async () => {
  const store = new FakeStore();
  store.bannedFresh = false;
  const now = Date.parse('2027-01-02T12:00:00Z');
  const r = await purgeOld({ store, cfg: { verifiedChatId: VERIFIED, openChatId: OPEN }, now, log: { error() {} } });
  assert.equal(r.skipped.banned, 'snapshot_missing');
  assert.equal(r.deleted.banned, undefined);
  assert.deepEqual(store.purgeCalls.map(c => c[0]), ['access', 'sessions', 'problems', 'fresh']);
  const freshCall = store.purgeCalls.find(c => c[0] === 'fresh')[1];
  assert.deepEqual(freshCall.chats, [VERIFIED, OPEN]);
  assert.equal(freshCall.since, '2027-01-01T23:00:00.000Z');
});

test('S6 retención: con instantánea fresca borra baneados con el corte y los dos grupos', async () => {
  const store = new FakeStore();
  const now = Date.parse('2027-01-02T12:00:00Z');
  const r = await purgeOld({ store, cfg: { verifiedChatId: VERIFIED, openChatId: OPEN }, now, log: { error() {} } });
  assert.equal(r.deleted.banned, 4);
  assert.equal(r.deleted.access, 3);
  const bannedCall = store.purgeCalls.find(c => c[0] === 'banned')[1];
  assert.equal(bannedCall.before, '2026-10-04T12:00:00.000Z');
  assert.deepEqual(bannedCall.chats, [VERIFIED, OPEN]);
});

test('S6 retención: un fallo en una tabla no impide las demás y queda en errors', async () => {
  const store = new FakeStore();
  store.purgeAccessLog = async () => { throw new Error('permiso denegado'); };
  const errors = [];
  const now = Date.parse('2027-01-02T12:00:00Z');
  const r = await purgeOld({ store, cfg: { verifiedChatId: VERIFIED, openChatId: OPEN }, now, log: { error: m => errors.push(m) } });
  assert.match(r.errors.access, /permiso denegado/);
  assert.equal(r.deleted.sessions, 2);
  assert.equal(r.deleted.banned, 4);
  assert.equal(errors.length, 1);
});

function makeCfgRetention(extra = {}) {
  return makeCfg({
    timezone: 'Europe/Madrid',
    verifiedChatId: VERIFIED,
    openChatId: OPEN,
    retentionEnabled: true,
    ...extra,
  });
}

async function withWorker({ cfg = makeCfgRetention(), store = new FakeStore(), now = () => Date.parse('2027-01-02T12:00:00Z') } = {}, fn) {
  const handler = createWorkerHandler({ cfg, store, fetchImpl: async () => new Response('{}'), now, log: { error() {}, log() {} } });
  const server = createServer((req, res) => handler(req, res));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body = {}) => fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${INTERNAL}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    await fn({ post, store, base });
  } finally {
    await new Promise(r => server.close(r));
  }
}

test('S6 worker: la purga corre una vez al día; force la repite; sin token 401', async () => {
  const store = new FakeStore();
  await withWorker({ store }, async ({ post, base }) => {
    const r1 = await (await post('/internal/retention/purge')).json();
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.skipped, {});
    assert.equal(r1.deleted.access, 3);
    assert.equal(store.purgeCalls.filter(c => c[0] === 'access').length, 1);
    const r2 = await (await post('/internal/retention/purge')).json();
    assert.equal(r2.skipped, 'already');
    assert.equal(store.purgeCalls.filter(c => c[0] === 'access').length, 1);
    const r3 = await (await post('/internal/retention/purge', { force: true })).json();
    assert.equal(r3.ok, true);
    assert.equal(store.purgeCalls.filter(c => c[0] === 'access').length, 2);
    const r401 = await fetch(`${base}/internal/retention/purge`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r401.status, 401);
  });
});

test('S6 worker: si falta la instantánea de baneados el día no se da por hecho y se reintenta', async () => {
  const store = new FakeStore();
  store.bannedFresh = false;
  await withWorker({ store }, async ({ post }) => {
    const r1 = await (await post('/internal/retention/purge')).json();
    assert.equal(r1.skipped.banned, 'snapshot_missing');
    assert.equal(store.purgeCalls.filter(c => c[0] === 'banned').length, 0);
    // Llega la instantánea buena: el siguiente intento del día ya puede purgar baneados.
    store.bannedFresh = true;
    const r2 = await (await post('/internal/retention/purge')).json();
    assert.equal(r2.ok, true);
    assert.equal(r2.deleted.banned, 4);
    assert.equal(store.purgeCalls.filter(c => c[0] === 'banned').length, 1);
    // Y con el día ya hecho, no se repite.
    const r3 = await (await post('/internal/retention/purge')).json();
    assert.equal(r3.skipped, 'already');
    assert.equal(store.purgeCalls.filter(c => c[0] === 'banned').length, 1);
  });
});

test('S6 worker: apagada por env no purga nada', async () => {
  const store = new FakeStore();
  await withWorker({ store, cfg: makeCfgRetention({ retentionEnabled: false }) }, async ({ post }) => {
    const r = await (await post('/internal/retention/purge')).json();
    assert.equal(r.skipped, 'disabled');
    assert.equal(store.purgeCalls.length, 0);
  });
});
