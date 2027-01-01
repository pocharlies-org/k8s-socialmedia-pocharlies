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
    publicUrl: 'https://sauvage-admin.e-dani.com',
    photoMinIntervalMs: 0,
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

function fakeFetch({ admins = [DANI], participants = [], photos = { pro: null, per: null }, adminFails = false, menu = {} } = {}) {
  const calls = [];
  const menuState = { default: menu.default || { type: 'default' }, chats: { ...(menu.chats || {}) }, set: [] };
  const fn = async (url, opts = {}) => {
    calls.push(String(url));
    if (String(url).includes('getChatMenuButton')) {
      const body = opts.body ? JSON.parse(opts.body) : {};
      if (body.chat_id === undefined) return new Response(JSON.stringify({ ok: true, result: menuState.default }), { status: 200 });
      const id = String(body.chat_id);
      if (menu.notFound && menu.notFound.includes(Number(body.chat_id))) {
        return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true, result: menuState.chats[id] || { type: 'default' } }), { status: 200 });
    }
    if (String(url).includes('setChatMenuButton')) {
      const body = opts.body ? JSON.parse(opts.body) : {};
      const btn = typeof body.menu_button === 'string' ? JSON.parse(body.menu_button) : body.menu_button;
      menuState.set.push({ chatId: Number(body.chat_id), button: btn });
      menuState.chats[String(body.chat_id)] = btn;
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }
    if (String(url).includes('api.telegram.org')) {
      if (String(url).includes('getChatAdministrators')) {
        if (adminFails) return new Response(JSON.stringify({ ok: false, description: 'boom' }), { status: 500 });
        return new Response(JSON.stringify({ ok: true, result: admins.map(id => ({ user: { id, is_bot: false } })) }), { status: 200 });
      }
    }
    if (String(url).includes('/participants')) {
      return new Response(JSON.stringify({ total: participants.length, count: participants.length, participants }), { status: 200 });
    }
    if (String(url).includes('/photos')) {
      const which = String(url).startsWith('http://pro.test') ? 'pro' : 'per';
      const p = photos[which];
      if (!p) return new Response(JSON.stringify({ error: 'no_photo' }), { status: 404 });
      return new Response(JSON.stringify({ photos: [{ data: p.toString('base64'), size: p.length }], contentType: 'image/jpeg' }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  return { fn, calls, menu: menuState };
}

async function withServer(cfg, store, fetchImpl, fn, extra = {}) {
  const handler = createWorkerHandler({ cfg, store, fetchImpl, ...extra });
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
    assert.equal(luca.allowed, false); // la lista es solo Dani: Luca no entra
    assert.equal(luca.reason, 'not_allowed');
    const malo = await (await post({ method: 'miniapp', initData: signInitData({ id: DANI }, 'otro:TOKEN') })).json();
    assert.equal(malo.ok, false);
    assert.equal(malo.reason, 'invalid_signature');
  });
});

test('worker: verify-login solo admite miniapp y check-admin', async () => {
  const store = new FakeStore();
  const { fn } = fakeFetch({ admins: [DANI] });
  await withServer(makeCfg({ allowedIdsRaw: '' }), store, fn, async base => {
    const w = await fetch(`${base}/internal/verify-login`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ method: 'widget', fields: {} }) });
    assert.equal(w.status, 400);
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

test('worker: foto prueba personal por @usuario antes que por id (como la pasada)', async () => {
  const store = new FakeStore();
  store.members.set('880', { user_id: '880', username: 'usuario_ejemplo', display_name: 'Ejemplo', is_bot: false, is_admin: false });
  const img = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const calls = [];
  const fn = async url => {
    calls.push(String(url));
    if (String(url).includes('/participants')) return new Response(JSON.stringify({ total: 0, participants: [] }), { status: 200 });
    if (String(url).includes('/photos')) {
      if (String(url).startsWith('http://pro.test')) return new Response(JSON.stringify({ error: 'No photos' }), { status: 404 });
      if (decodeURIComponent(String(url)).includes('/peers/usuario_ejemplo/photos')) {
        return new Response(JSON.stringify({ photos: [{ data: img.toString('base64'), size: img.length }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'No photos' }), { status: 404 });
    }
    return new Response('{}', { status: 404 });
  };
  await withServer(makeCfg(), store, fn, async base => {
    const r = await fetch(`${base}/internal/photo/880`, { headers: { Authorization: `Bearer ${INTERNAL}` } });
    assert.equal(r.status, 200);
    assert.ok(calls.some(u => u.includes('http://per.test/api/v1/peers/usuario_ejemplo/photos')));
    assert.ok(!calls.some(u => u.includes('http://per.test/api/v1/peers/880/photos')), 'no pide por id si ya encontró por @usuario');
  });
});

test('worker: una conexión rechazada se reintenta y si sigue fallando da 502 (no 404)', async () => {
  const store = new FakeStore();
  store.members.set('881', { user_id: '881', username: null, display_name: 'Ejemplo', is_bot: false, is_admin: false });
  const img = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  let intentos = 0;
  const fn = async url => {
    if (String(url).includes('/photos')) {
      intentos++;
      if (intentos < 3) throw new TypeError('fetch failed: ECONNREFUSED');
      return new Response(JSON.stringify({ photos: [{ data: img.toString('base64'), size: img.length }] }), { status: 200 });
    }
    if (String(url).includes('/participants')) return new Response(JSON.stringify({ total: 0, participants: [] }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  await withServer(makeCfg(), store, fn, async base => {
    const r = await fetch(`${base}/internal/photo/881`, { headers: { Authorization: `Bearer ${INTERNAL}` } });
    assert.equal(r.status, 200);
    assert.equal(intentos, 3);
  });
  const store2 = new FakeStore();
  store2.members.set('882', { user_id: '882', username: null, display_name: 'Ejemplo', is_bot: false, is_admin: false });
  const log = { log() {}, error() {} };
  const fn2 = async url => {
    if (String(url).includes('/participants')) return new Response(JSON.stringify({ total: 0, participants: [] }), { status: 200 });
    throw new TypeError('fetch failed: ECONNREFUSED');
  };
  await withServer(makeCfg(), store2, fn2, async base => {
    const r = await fetch(`${base}/internal/photo/882`, { headers: { Authorization: `Bearer ${INTERNAL}` } });
    assert.equal(r.status, 502);
  }, { log });
});

test('worker: la foto se guarda en memoria y se tira cuando la pasada es más nueva', async () => {
  const store = new FakeStore();
  store.members.set('883', { user_id: '883', username: null, display_name: 'Ejemplo', is_bot: false, is_admin: false });
  const img = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  let proCalls = 0;
  const fn = async url => {
    if (String(url).includes('/photos')) {
      if (String(url).startsWith('http://pro.test')) proCalls++;
      return new Response(JSON.stringify({ photos: [{ data: img.toString('base64'), size: img.length }] }), { status: 200 });
    }
    if (String(url).includes('/participants')) return new Response(JSON.stringify({ total: 0, participants: [] }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  let t = Date.now();
  store.lastPasada = new Date(t - 60_000);
  const now = () => t;
  await withServer(makeCfg(), store, fn, async base => {
    const h = { headers: { Authorization: `Bearer ${INTERNAL}` } };
    assert.equal((await fetch(`${base}/internal/photo/883`, h)).status, 200);
    assert.equal((await fetch(`${base}/internal/photo/883`, h)).status, 200);
    assert.equal(proCalls, 1, 'la segunda vez sale de la caché');
    t += 60_000;
    store.lastPasada = new Date(t - 1000);
    assert.equal((await fetch(`${base}/internal/photo/883`, h)).status, 200);
    assert.equal(proCalls, 2, 'otra pasada invalida la foto guardada');
  }, { now });
});

test('worker: no sirve una foto que no sea jpeg/png/webp de verdad', async () => {
  const store = new FakeStore();
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const { fn } = fakeFetch({ photos: { pro: svg, per: svg } });
  await withServer(makeCfg(), store, fn, async base => {
    const r = await fetch(`${base}/internal/photo/${LUCA}`, { headers: { Authorization: `Bearer ${INTERNAL}` } });
    assert.equal(r.status, 502);
    assert.doesNotMatch(await r.text(), /<svg/);
  });
});

test('worker: botón de menú web_app por chat solo para autorizados; no toca el de por defecto', async () => {
  const store = new FakeStore();
  const f = fakeFetch({ admins: [DANI] });
  await withServer(makeCfg(), store, f.fn, async base => {
    const r = await fetch(`${base}/internal/members/refresh`, { method: 'POST', headers: authHeaders, body: '{}' });
    const j = await r.json();
    assert.deepEqual(j.menuButtons.set, [DANI]);
    assert.equal(j.menuButtons.defaultType, 'default');
    assert.equal(f.menu.set.length, 1);
    assert.equal(f.menu.set[0].chatId, DANI);
    assert.equal(f.menu.set[0].button.type, 'web_app');
    assert.equal(f.menu.set[0].button.web_app.url, 'https://sauvage-admin.e-dani.com/');
    assert.equal(f.menu.default.type, 'default');
    assert.deepEqual(store.settings.get('webapp_menu_chats').value.ids, [DANI]);
    // updated_by de sauvage_admin_settings es bigint (o null): nunca un string.
    assert.equal(store.settings.get('webapp_menu_chats').updated_by, null);
    // Segunda pasada: ya es nuestro, no se vuelve a poner.
    const r2 = await (await fetch(`${base}/internal/members/refresh`, { method: 'POST', headers: authHeaders, body: '{}' })).json();
    assert.deepEqual(r2.menuButtons.kept, [DANI]);
    assert.equal(f.menu.set.length, 1);
  });
});

test('worker: botón de menú devuelve al valor por defecto a quien deja de estar autorizado', async () => {
  const store = new FakeStore();
  store.settings.set('webapp_menu_chats', { value: { ids: [DANI, 777] } });
  const ours = { type: 'web_app', text: 'Abrir Sauvage', web_app: { url: 'https://sauvage-admin.e-dani.com/' } };
  const f = fakeFetch({ admins: [DANI], menu: { chats: { [DANI]: ours, 777: ours } } });
  await withServer(makeCfg(), store, f.fn, async base => {
    const j = await (await fetch(`${base}/internal/members/refresh`, { method: 'POST', headers: authHeaders, body: '{}' })).json();
    assert.deepEqual(j.menuButtons.kept, [DANI]);
    assert.deepEqual(j.menuButtons.set, []);
    assert.deepEqual(j.menuButtons.reset, [777]);
    const reset = f.menu.set.find(x => x.chatId === 777);
    assert.equal(reset.button.type, 'default');
    assert.deepEqual(store.settings.get('webapp_menu_chats').value.ids, [DANI]);
  });
});

test('worker: botón de menú no pisa otro botón propio y avisa si el chat no existe', async () => {
  const store = new FakeStore();
  const ajeno = { type: 'web_app', text: 'Otra', web_app: { url: 'https://otra.e-dani.com/' } };
  const f = fakeFetch({ admins: [DANI], menu: { chats: { [DANI]: ajeno } } });
  await withServer(makeCfg(), store, f.fn, async base => {
    const j = await (await fetch(`${base}/internal/members/refresh`, { method: 'POST', headers: authHeaders, body: '{}' })).json();
    assert.equal(j.menuButtons.conflicts.length, 1);
    assert.equal(j.menuButtons.conflicts[0].id, DANI);
    assert.equal(f.menu.set.length, 0);
    assert.ok(!store.settings.has('webapp_menu_chats'));
  });
  const store2 = new FakeStore();
  const f2 = fakeFetch({ admins: [DANI], menu: { notFound: [DANI] } });
  await withServer(makeCfg(), store2, f2.fn, async base => {
    const j = await (await fetch(`${base}/internal/members/refresh`, { method: 'POST', headers: authHeaders, body: '{}' })).json();
    assert.deepEqual(j.menuButtons.needsStart, [DANI]);
    assert.equal(j.menuButtons.error, null);
  });
});

test('worker: participantes pagina por total aunque la pagina sea corta', async () => {
  const store = new FakeStore();
  const pages = [
    [{ id: DANI, firstName: 'Uno', isBot: false }],
    [{ id: 555, firstName: 'Dos', isBot: false }],
  ];
  const fn = async url => {
    if (String(url).includes('getChatAdministrators')) return new Response(JSON.stringify({ ok: true, result: [{ user: { id: DANI, is_bot: false } }] }), { status: 200 });
    if (String(url).includes('getChatMenuButton')) return new Response(JSON.stringify({ ok: true, result: { type: 'default' } }), { status: 200 });
    if (String(url).includes('setChatMenuButton')) return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    if (String(url).includes('/participants')) {
      const off = Number(new URL(String(url)).searchParams.get('offset') || 0);
      const page = off === 0 ? pages[0] : pages[1];
      return new Response(JSON.stringify({ total: 2, participants: off >= 2 ? [] : page }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  await withServer(makeCfg(), store, fn, async base => {
    const r = await fetch(`${base}/internal/members/refresh`, { method: 'POST', headers: authHeaders, body: '{}' });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.members, 2);
    assert.ok(store.members.has('555'));
  });
});

test('worker: allowlist malformada no entra nadie (ni Dani ni Luca) y no pone botón', async () => {
  const store = new FakeStore();
  const f = fakeFetch({ admins: [DANI] });
  await withServer(makeCfg({ allowedIdsRaw: 'no-es-un-id' }), store, f.fn, async base => {
    const post = body => fetch(`${base}/internal/verify-login`, { method: 'POST', headers: authHeaders, body: JSON.stringify(body) });
    const dani = await (await post({ method: 'miniapp', initData: signInitData({ id: DANI, first_name: 'D' }) })).json();
    assert.equal(dani.allowed, false);
    const luca = await (await post({ method: 'miniapp', initData: signInitData({ id: LUCA, first_name: 'L' }) })).json();
    assert.equal(luca.allowed, false);
    const chk = await (await fetch(`${base}/internal/check-admin`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ userId: LUCA }) })).json();
    assert.equal(chk.allowed, false);
    const j = await (await fetch(`${base}/internal/members/refresh`, { method: 'POST', headers: authHeaders, body: '{}' })).json();
    assert.deepEqual(j.menuButtons.set, []);
    assert.equal(f.menu.set.length, 0);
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
