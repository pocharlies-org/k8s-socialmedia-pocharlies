import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { createWorkerHandler } from '../lib/worker-app.mjs';
import { FakeStore } from './fake-store.mjs';

const BOT_TOKEN = '123456:TEST';
const SECRET = 'secreto-conector-prueba';
const INTERNAL = 'interno-prueba';
const DANI = 33285833;
const LUCA = 670221471;

function makeCfg(extra = {}) {
  return {
    internalToken: INTERNAL,
    telegramBotToken: BOT_TOKEN,
    connectorSecret: SECRET,
    connectorProUrl: 'http://pro.test',
    connectorPersonalUrl: 'http://per.test',
    verifiedChatId: '-1003365295248',
    allowedIdsRaw: String(DANI),
    adminCacheSeconds: 45,
    ...extra,
  };
}

function signInitData(user, token = BOT_TOKEN, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams({ auth_date: String(authDate), user: JSON.stringify(user) });
  const lines = [...params.entries()].filter(([, v]) => v !== '').sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', createHmac('sha256', secret).update(lines).digest('hex'));
  return params.toString();
}

function fakeFetch({ admins = [DANI], participants = [], photos = { pro: null, per: null }, adminFails = false } = {}) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push(String(url));
    if (String(url).includes('api.telegram.org')) {
      if (String(url).includes('getChatAdministrators')) {
        if (adminFails) return new Response(JSON.stringify({ ok: false, description: 'boom' }), { status: 500 });
        return new Response(JSON.stringify({ ok: true, result: admins.map(id => ({ user: { id, is_bot: false } })) }), { status: 200 });
      }
    }
    if (String(url).includes('/participants')) {
      return new Response(JSON.stringify({ count: participants.length, participants }), { status: 200 });
    }
    if (String(url).includes('/photos')) {
      const which = String(url).startsWith('http://pro.test') ? 'pro' : 'per';
      const p = photos[which];
      if (!p) return new Response(JSON.stringify({ error: 'no_photo' }), { status: 404 });
      return new Response(JSON.stringify({ photos: [{ data: p.toString('base64'), size: p.length }], contentType: 'image/jpeg' }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  return { fn, calls };
}

async function withServer(cfg, store, fetchImpl, fn) {
  const handler = createWorkerHandler({ cfg, store, fetchImpl });
  const server = createServer((req, res) => handler(req, res));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise(r => server.close(r));
  }
}

const authHeaders = { Authorization: `Bearer ${INTERNAL}`, 'Content-Type': 'application/json' };

test('worker: sin token interno no contesta; /health sí', async () => {
  const store = new FakeStore();
  const { fn } = fakeFetch();
  await withServer(makeCfg(), store, fn, async base => {
    const h = await fetch(`${base}/health`);
    assert.equal(h.status, 200);
    const r = await fetch(`${base}/internal/check-admin`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"userId":33285833}' });
    assert.equal(r.status, 401);
  });
});

test('worker: verify-login miniapp con lista solo Dani', async () => {
  const store = new FakeStore();
  const { fn } = fakeFetch({ admins: [DANI, 1797068633] });
  await withServer(makeCfg(), store, fn, async base => {
    const post = body => fetch(`${base}/internal/verify-login`, { method: 'POST', headers: authHeaders, body: JSON.stringify(body) });
    const dani = await (await post({ method: 'miniapp', initData: signInitData({ id: DANI, first_name: 'D', username: 'd' }) })).json();
    assert.equal(dani.ok, true);
    assert.equal(dani.allowed, true);
    const luca = await (await post({ method: 'miniapp', initData: signInitData({ id: LUCA, first_name: 'L' }) })).json();
    assert.equal(luca.ok, true);
    assert.equal(luca.allowed, false);
    assert.equal(luca.reason, 'not_allowed');
    const malo = await (await post({ method: 'miniapp', initData: signInitData({ id: DANI }, 'otro:TOKEN') })).json();
    assert.equal(malo.ok, false);
    assert.equal(malo.reason, 'invalid_signature');
  });
});

test('worker: verify-login widget y check-admin', async () => {
  const store = new FakeStore();
  const { fn } = fakeFetch({ admins: [DANI] });
  await withServer(makeCfg({ allowedIdsRaw: '' }), store, fn, async base => {
    const fields = { id: String(LUCA), first_name: 'L', auth_date: String(Math.floor(Date.now() / 1000)) };
    const lines = Object.keys(fields).sort().map(k => `${k}=${fields[k]}`).join('\n');
    const { createHash } = await import('node:crypto');
    const secret = createHash('sha256').update(BOT_TOKEN).digest();
    fields.hash = createHmac('sha256', secret).update(lines).digest('hex');
    const r = await (await fetch(`${base}/internal/verify-login`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ method: 'widget', fields }) })).json();
    assert.equal(r.allowed, true); // lista vacía: Luca entra
    const chk = await (await fetch(`${base}/internal/check-admin`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ userId: 555 }) })).json();
    assert.equal(chk.allowed, false);
  });
});

test('worker: si Telegram falla, fail-closed', async () => {
  const store = new FakeStore();
  const { fn } = fakeFetch({ adminFails: true });
  await withServer(makeCfg(), store, fn, async base => {
    const r = await fetch(`${base}/internal/check-admin`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ userId: DANI }) });
    assert.equal(r.status, 503);
    const v = await fetch(`${base}/internal/verify-login`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ method: 'miniapp', initData: signInitData({ id: DANI }) }) });
    assert.equal(v.status, 503);
  });
});

test('worker: members/refresh guarda participantes con marca de admin', async () => {
  const store = new FakeStore();
  const { fn } = fakeFetch({
    admins: [DANI],
    participants: [
      { id: DANI, firstName: 'Uno', lastName: 'Dos', username: 'uno', isBot: false },
      { id: LUCA, firstName: 'Luca', isBot: false },
      { id: 99, firstName: 'Bot', isBot: true },
    ],
  });
  await withServer(makeCfg(), store, fn, async base => {
    const r = await fetch(`${base}/internal/members/refresh`, { method: 'POST', headers: authHeaders, body: '{}' });
    assert.equal(r.status, 200);
    assert.equal(store.members.get(String(LUCA)).display_name, 'Luca');
    assert.equal(store.members.get(String(DANI)).is_admin, true);
    assert.equal(store.members.get(String(LUCA)).is_admin, false);
    assert.equal(store.members.get('99').is_bot, true);
  });
});

test('worker: foto sale del conector professional y si no, del personal', async () => {
  const store = new FakeStore();
  const img = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const { fn, calls } = fakeFetch({ photos: { pro: null, per: img } });
  await withServer(makeCfg(), store, fn, async base => {
    const r = await fetch(`${base}/internal/photo/${LUCA}`, { headers: { Authorization: `Bearer ${INTERNAL}` } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), img);
    assert.ok(calls.some(u => u.startsWith('http://pro.test/api/v1/peers/670221471/photos')));
    assert.ok(calls.some(u => u.startsWith('http://per.test/api/v1/peers/670221471/photos')));
    const none = await fetch(`${base}/internal/photo/${LUCA}`, { headers: { Authorization: 'Bearer mal' } });
    assert.equal(none.status, 401);
  });
});

test('worker: la firma HMAC del conector es la de la casa', async () => {
  const store = new FakeStore();
  let seen = null;
  const fn = async (url, opts) => {
    seen = { url: String(url), headers: opts.headers };
    return new Response(JSON.stringify({ photos: [] }), { status: 404 });
  };
  await withServer(makeCfg(), store, fn, async base => {
    await fetch(`${base}/internal/photo/123`, { headers: { Authorization: `Bearer ${INTERNAL}` } });
    const ts = seen.headers['x-connector-timestamp'];
    const expected = createHmac('sha256', SECRET).update(`${ts}:{}`).digest('hex');
    assert.equal(seen.headers['x-connector-signature'], `sha256=${expected}`);
  });
});


test('worker: lista de permitidos malformada no deja entrar a nadie', async () => {
  const store = new FakeStore();
  const { fn } = fakeFetch({ admins: [DANI] });
  await withServer(makeCfg({ allowedIdsRaw: '33285833abc' }), store, fn, async base => {
    const r = await (await fetch(`${base}/internal/check-admin`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ userId: DANI }) })).json();
    assert.equal(r.allowed, false);
    const v = await (await fetch(`${base}/internal/verify-login`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ method: 'miniapp', initData: signInitData({ id: DANI }) }) })).json();
    assert.equal(v.allowed, false);
  });
});

test('worker: no sirve una foto que no sea jpeg/png/webp de verdad', async () => {
  const store = new FakeStore();
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const { fn } = fakeFetch({ photos: { pro: svg, per: svg } });
  await withServer(makeCfg(), store, fn, async base => {
    const r = await fetch(`${base}/internal/photo/${LUCA}`, { headers: { Authorization: `Bearer ${INTERNAL}` } });
    assert.equal(r.status, 404);
  });
});

test('worker: baneados snapshot y deducción IA', async () => {
  const store = new FakeStore();
  store.userMessages = [{ userId: '501', conversation_id: 'tg_-1003365295248', content: 'hola', wa_timestamp: new Date(), telegram_message_id: 1 }];
  const fn = async (url, opts = {}) => {
    if (String(url).includes('/banned')) {
      return new Response(JSON.stringify({ count: 1, participants: [{ id: 501, firstName: 'Persona', username: 'spamero', kickedBy: 900, kickedByName: 'Admin Ejemplo', date: '2026-12-30T10:00:00Z' }] }), { status: 200 });
    }
    if (String(url).includes('/chat/completions')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Probable publicidad.' } }] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  const cfg = makeCfg({ openChatId: '-1003672565710', llmBaseUrl: 'http://llm.test/v1', llmApiKey: 'k', llmModel: 'm' });
  await withServer(cfg, store, fn, async base => {
    const r = await fetch(`${base}/internal/banned/refresh`, { method: 'POST', headers: authHeaders, body: '{}' });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.banned, 2);
    assert.equal(store.bannedSnapshots.length, 2);
    assert.ok(store.bannedSnapshots.some(b => b.chatId === '-1003672565710'));
    const d = await fetch(`${base}/internal/banned/deduce`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ userId: '501' }) });
    const dj = await d.json();
    assert.equal(dj.deduction, 'Probable publicidad.');
  });
});
