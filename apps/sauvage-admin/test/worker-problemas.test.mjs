import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createWorkerHandler } from '../lib/worker-app.mjs';
import { FakeStore } from './fake-store.mjs';
import { INTERNAL, DANI, LUCA, makeWorkerCfg as makeCfg } from './worker-helpers.mjs';

const VERIFIED = '-1003365295248';
const OPEN = '-1003672565710';
const VCONV = `professional:tg_${VERIFIED}`;
const OCONV = `professional:tg_${OPEN}`;

function makeCfgProblems(extra = {}) {
  return makeCfg({
    llmBaseUrl: 'http://llm.test/v1',
    llmApiKey: 'clave-prueba',
    problemsEnabled: true,
    problemsModel: 'modelo-prueba',
    problemsMaxMessages: 600,
    problemsBatchSize: 30,
    problemsRunHour: 0,
    problemsNotifyLuca: false,
    problemsLucaChatId: String(LUCA),
    timezone: 'Europe/Madrid',
    ...extra,
  });
}

function makeStore() {
  const store = new FakeStore();
  store.members = new Map([
    ['99', { user_id: '99', display_name: 'Bot Ejemplo', username: null, is_bot: true, is_admin: false, fetched_at: new Date() }],
  ]);
  const at = '2027-01-01T10:00:00Z';
  const row = (id, conversation_id, content, extra = {}) => ({
    id, conversation_id, message_type: 'TEXT', is_deleted: false, topic_id: null,
    content, sender_wa_id: `professional:tg_${extra.sender || '10'}`, sender_name: extra.name || 'Persona Diez',
    wa_message_id: `wa-${id}`, telegram_message_id: String(1000 + id), wa_timestamp: extra.at || at, ...extra,
  });
  store.problemMessages = [
    row(1, VCONV, 'hola a todos'),
    row(2, VCONV, 'soy admin', { sender: '11' }),
    row(3, VCONV, 'soy bot', { sender: '99' }),
    row(4, VCONV, '/reglas'),
    row(5, VCONV, 'https://t.me/c/1003365295248/906/12'),
    row(6, VCONV, 'presentación', { topic_id: '906' }),
    row(7, VCONV, 'borrado', { is_deleted: true }),
    row(8, VCONV, 'eres un tonto', { name: 'Persona Ocho' }),
    row(9, OCONV, 'buenas', { sender: '20', name: 'Persona Veinte' }),
    row(10, OCONV, 'compra mi curso', { sender: '20', name: 'Persona Veinte' }),
    row(11, OCONV, 'soy admin del abierto', { sender: '42' }),
    row(12, OCONV, 'foto', { message_type: 'PHOTO', content: '' }),
    row(13, OCONV, 'tema 2', { sender: '20', topic_id: '2' }),
    row(14, OCONV, 'otro día', { sender: '20', at: '2027-01-02T10:00:00Z' }),
  ];
  return store;
}

function fakeEnv({ llmFails = false, failOn = null, failOnce = null } = {}) {
  const calls = [];
  const postCalls = [];
  let failOnceLeft = 1;
  const fn = async (url, opts = {}) => {
    const u = String(url);
    calls.push(`${opts.method || 'GET'} ${u}`);
    if (u.includes('api.telegram.org')) {
      const chat = new URL(u).searchParams.get('chat_id');
      const admins = chat === OPEN ? [DANI, LUCA, 42] : [DANI, 11];
      return new Response(JSON.stringify({ ok: true, result: admins.map(id => ({ user: { id, is_bot: false } })) }), { status: 200 });
    }
    if (u.includes('/chat/completions')) {
      const body = JSON.parse(opts.body || '{}');
      const user = body.messages?.find(m => m.role === 'user')?.content || '';
      if (llmFails || (failOn && user.includes(failOn))) return new Response(JSON.stringify({ error: 'modelo caído' }), { status: 500 });
      if (failOnce && failOnceLeft > 0 && user.includes(failOnce)) { failOnceLeft--; return new Response(JSON.stringify({ error: 'timeout' }), { status: 500 }); }
      const findings = [];
      for (const line of user.split('\n')) {
        const m = line.match(/^\[id=(\d+)\]\s*(.*)$/);
        if (!m) continue;
        if (line.includes('tonto')) findings.push({ id: Number(m[1]), kind: 'insulto_acoso', verdict: 'problema', reason: 'Insulta a otro usuario' });
        if (line.includes('compra mi curso')) findings.push({ id: Number(m[1]), kind: 'publicidad', verdict: 'dudoso', reason: 'Puede ser publicidad' });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(findings) } }] }), { status: 200 });
    }
    if (opts.method === 'POST') postCalls.push({ url: u, body: JSON.parse(opts.body || '{}') });
    if (u.includes('/api/v1/messages/')) return new Response(JSON.stringify({ success: true, messageId: 77 }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  return { fn, calls, postCalls };
}

async function withWorker({ cfg = makeCfgProblems(), store = makeStore(), env = fakeEnv(), now = () => new Date('2027-01-02T03:00:00Z') } = {}, fn) {
  const handler = createWorkerHandler({ cfg, store, fetchImpl: env.fn, now, log: { error() {}, log() {} } });
  const server = createServer((req, res) => handler(req, res));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${INTERNAL}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    await fn({ post, store, env, base });
  } finally {
    await new Promise(r => server.close(r));
  }
}

test('S3 worker: repaso diario clasifica solo los mensajes elegibles y guarda hallazgos', async () => {
  const store = makeStore();
  const env = fakeEnv();
  await withWorker({ store, env }, async ({ post }) => {
    const r = await post('/internal/problems/run', { day: '2027-01-01' });
    const j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.status, 'ok');
    assert.equal(j.total, 4);
    assert.equal(j.classified, 4);
    assert.equal(j.findings, 2);
    assert.equal(j.failedBatches, 0);
    const run = await store.getProblemRun('2027-01-01');
    assert.equal(run.status, 'ok');
    assert.equal(run.model, 'modelo-prueba');
    assert.equal(run.promptVersion, 'v4');
    assert.equal(run.totalMessages, 4);
    assert.equal(run.classifiedMessages, 4);
    assert.equal(run.findings, 2);
    const fs = await store.getProblemDay('2027-01-01');
    assert.deepEqual(fs.findings.map(f => [f.messageId, f.kind, f.verdict]).sort(), [['10', 'publicidad', 'dudoso'], ['8', 'insulto_acoso', 'problema']].sort());
    const f8 = fs.findings.find(f => f.messageId === '8');
    assert.equal(f8.messageText, 'eres un tonto');
    assert.equal(f8.senderName, 'Persona Ocho');
    assert.equal(f8.model, 'modelo-prueba');
    assert.equal(f8.promptVersion, 'v4');
    assert.equal(f8.telegramMessageId, '1008');
    assert.equal(env.postCalls.filter(c => c.url.includes('/api/v1/messages/')).length, 0, 'aviso apagado por defecto');
  });
});

test('S3 worker: el aviso a Luca va por el conector y solo si está encendido', async () => {
  const store = makeStore();
  const env = fakeEnv();
  await withWorker({ store, env, cfg: makeCfgProblems({ problemsNotifyLuca: true }) }, async ({ post }) => {
    const r = await post('/internal/problems/run', { day: '2027-01-01' });
    assert.equal(r.status, 200);
    const msgs = env.postCalls.filter(c => c.url.includes('/api/v1/messages/'));
    assert.equal(msgs.length, 1);
    assert.match(msgs[0].url, /\/api\/v1\/messages\/670221471$/);
    assert.match(msgs[0].body.text, /^Problemas de ayer \(2027-01-01\): 2/);
    assert.ok(msgs[0].body.text.includes('Persona Ocho'));
    const run = await store.getProblemRun('2027-01-01');
    assert.ok(run.notifiedAt, 'marca de aviso enviado');
  });
});

test('S3 worker: fallo del modelo deja el día en error sin tumbar la web', async () => {
  const store = makeStore();
  const env = fakeEnv({ llmFails: true });
  await withWorker({ store, env }, async ({ post }) => {
    const r = await post('/internal/problems/run', { day: '2027-01-01' });
    const j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.status, 'error');
    assert.equal(j.ok, false);
    const run = await store.getProblemRun('2027-01-01');
    assert.equal(run.status, 'error');
    assert.equal(run.error, 'problems_model_failed');
    assert.equal(run.findings, 0);
  });
});

test('S3 worker: un lote que falla deja el repaso parcial con lo que sí se clasificó', async () => {
  const store = makeStore();
  const env = fakeEnv({ failOn: 'compra mi curso' });
  await withWorker({ store, env, cfg: makeCfgProblems({ problemsBatchSize: 1 }) }, async ({ post }) => {
    const r = await post('/internal/problems/run', { day: '2027-01-01' });
    const j = await r.json();
    assert.equal(j.status, 'partial');
    assert.equal(j.failedBatches, 1);
    assert.equal(j.classified, 3);
    const run = await store.getProblemRun('2027-01-01');
    assert.equal(run.status, 'partial');
    assert.equal(run.error, 'problems_model_partial');
    const fs = await store.getProblemDay('2027-01-01');
    assert.deepEqual(fs.findings.map(f => f.messageId), ['8']);
  });
});

test('S3 worker: el automático respeta la hora y no repite un día ya hecho; sin tabla falla en blando', async () => {
  const store = makeStore();
  const env = fakeEnv();
  let clock = new Date('2027-01-01T23:10:00Z'); // 00:10 Madrid del 2: aún no toca
  await withWorker({ store, env, now: () => clock }, async ({ post }) => {
    let r = await post('/internal/problems/run', { auto: true });
    let j = await r.json();
    assert.equal(j.skipped, 'not_yet');
    clock = new Date('2027-01-01T23:25:00Z'); // 00:25 Madrid
    r = await post('/internal/problems/run', { auto: true });
    j = await r.json();
    assert.equal(j.status, 'ok');
    assert.equal(j.day, '2027-01-01');
    r = await post('/internal/problems/run', { auto: true });
    j = await r.json();
    assert.equal(j.skipped, 'already');
  });
  const emptyStore = makeStore();
  emptyStore.getProblemRun = async () => { const e = new Error('relation does not exist'); e.code = '42P01'; throw e; };
  await withWorker({ store: emptyStore, env }, async ({ post }) => {
    const r = await post('/internal/problems/run', { auto: true });
    const j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.skipped, 'table_missing');
  });
});

test('S3 worker: límite de mensajes por grupo marca el repaso como parcial', async () => {
  const store = makeStore();
  const env = fakeEnv();
  await withWorker({ store, env, cfg: makeCfgProblems({ problemsMaxMessages: 1 }) }, async ({ post }) => {
    const r = await post('/internal/problems/run', { day: '2027-01-01' });
    const j = await r.json();
    assert.equal(j.status, 'partial');
    assert.equal(j.truncated, true);
    assert.equal(j.total, 2);
  });
});

test('S3 worker: /internal/problems/run sin Bearer es 401 y no ejecuta nada', async () => {
  const store = makeStore();
  const env = fakeEnv();
  await withWorker({ store, env }, async ({ base }) => {
    const r = await fetch(`${base}/internal/problems/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ day: '2027-01-01' }) });
    assert.equal(r.status, 401);
    assert.equal(env.calls.filter(c => String(c.url || '').includes('/chat/completions')).length, 0);
  });
});

test('S3 worker: /internal/problems/run con día inválido responde 400', async () => {
  const store = makeStore();
  const env = fakeEnv();
  await withWorker({ store, env }, async ({ post }) => {
    const r = await post('/internal/problems/run', { day: 'ayer' });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, 'invalid_day');
  });
});

test('S3 worker: reintenta solo los lotes que fallan y termina ok', async () => {
  const store = makeStore();
  const env = fakeEnv({ failOnce: 'compra mi curso' });
  await withWorker({ store, env }, async ({ post }) => {
    const r = await post('/internal/problems/run', { day: '2027-01-01' });
    const j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.status, 'ok');
    assert.equal(j.classified, 4);
    assert.equal(j.failedBatches, 0);
    const llm = env.calls.filter(c => c.includes('/chat/completions')).length;
    assert.equal(llm, 3, 'dos lotes + un reintento del que falló');
  });
});

test('S3 worker: el mismo mensaje en las dos cuentas cuenta una vez y el hallazgo es de la cuenta professional', async () => {
  const store = makeStore();
  const at = '2027-01-01T10:00:00Z';
  const row = (id, conversation_id, content, telegram_message_id) => ({
    id, conversation_id, message_type: 'TEXT', is_deleted: false, topic_id: null,
    content, sender_wa_id: conversation_id.startsWith('professional:') ? 'professional:tg_20' : 'tg_20', sender_name: 'Persona Veinte',
    wa_message_id: `wa-${id}`, telegram_message_id, wa_timestamp: at,
  });
  store.problemMessages = [
    row(10, OCONV, 'compra mi curso', '1010'),
    row(16, `tg_${OPEN}`, 'compra mi curso', '1010'),
  ];
  store.members = new Map();
  const env = fakeEnv();
  await withWorker({ store, env }, async ({ post }) => {
    const j = await (await post('/internal/problems/run', { day: '2027-01-01' })).json();
    assert.equal(j.total, 1);
    assert.equal(j.classified, 1);
    assert.equal(j.findings, 1);
    const f = store.problemFindings.get('2027-01-01')[0];
    assert.equal(f.conversationId, OCONV);
    assert.equal(f.telegramMessageId, '1010');
  });
});

test('S3 worker: dos repasos a la vez; el segundo se salta mientras el primero sigue', async () => {
  const store = makeStore();
  const base = fakeEnv();
  let release;
  const gate = new Promise(r => { release = r; });
  let first = true;
  const fn = async (url, opts) => {
    if (String(url).includes('/chat/completions') && first) { first = false; await gate; }
    return base.fn(url, opts);
  };
  const env = { fn, calls: base.calls, postCalls: base.postCalls };
  await withWorker({ store, env }, async ({ post }) => {
    const p1 = post('/internal/problems/run', { day: '2027-01-01' });
    await new Promise(r => setTimeout(r, 50));
    const r2 = await post('/internal/problems/run', { day: '2027-01-01' });
    const j2 = await r2.json();
    assert.equal(r2.status, 200);
    assert.equal(j2.skipped, 'running');
    release();
    const j1 = await (await p1).json();
    assert.equal(j1.status, 'ok');
    assert.equal(j1.classified, 4);
  });
});
