import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createWebHandler } from '../lib/app.mjs';
import { FakeStore } from './fake-store.mjs';
import { DANI_TELEGRAM_ID, LUCA_TELEGRAM_ID, verifyInitData } from '../lib/verify-telegram.mjs';
import { BOT_TOKEN, DANI, signInitData, makeWebCfg as makeCfg } from './web-helpers.mjs';

const OTHER = 1797068633;
const OTHER_S = String(OTHER);
const VERIFIED = '-1003365295248';
const NOW = () => new Date('2027-01-01T09:00:00Z');

function fakeWorker({ actorAllowed = true, allowIds = [DANI_TELEGRAM_ID, LUCA_TELEGRAM_ID] } = {}) {
  const calls = [];
  let next = { status: 200, json: { ok: true, outcome: 'ok', id: 1 } };
  const w = {
    calls,
    nextResult(r) { next = r; },
    async verifyLogin(payload) {
      const v = payload.method === 'miniapp' ? verifyInitData(payload.initData, BOT_TOKEN) : { ok: false, reason: 'method' };
      if (!v.ok) return { ok: false, reason: v.reason };
      const id = v.user.id;
      return { ok: true, user: { id, username: v.user.username, name: v.user.name }, allowed: actorAllowed && allowIds.includes(id), reason: actorAllowed && allowIds.includes(id) ? null : 'not_allowed' };
    },
    async checkAdmin(userId) { calls.push(['checkAdmin', String(userId)]); return { ok: true, allowed: true }; },
    async getPhoto() { return { status: 404, body: null, contentType: null }; },
    async deduceBanned() { return { deduction: null, reason: null }; },
    async decide(payload) { calls.push(['decide', payload]); return next; },
    async getInviteLink(chatId) { calls.push(['getInviteLink', chatId]); return { ok: true, link: 'https://t.me/+enlace-de-prueba' }; },
  };
  return w;
}

function seedStore(store) {
  store.members = new Map([
    ['10', { user_id: '10', display_name: 'Persona Sin Foto', username: 'sinfoto', is_bot: false, is_admin: false }],
    ['12', { user_id: '12', display_name: 'Persona Nueva', username: null, is_bot: false, is_admin: false }],
  ]);
  store.verdicts = new Map([
    ['10', { verdict: 'sin_cara', audited_at: '2027-01-01T07:00:00Z' }],
  ]);
  store.presenters = new Set();
  store.exemptions = [];
  store.problemRuns = new Map([['2026-12-31', { day: '2026-12-31', status: 'ok', finishedAt: '2027-01-01T00:30:00Z', findings: 0 }]]);
  store.bannedSnapshots = [{
    snapshot_at: new Date('2027-01-01T07:00:00Z'),
    chatId: VERIFIED,
    userId: '501',
    username: 'baneada',
    displayName: 'Persona Baneada',
    kickedById: '900',
    kickedByName: 'Admin Prueba',
    kickedByUsername: null,
    kickedAt: '2026-12-20T10:00:00Z',
  }];
}


const OPEN_CHAT = '-1003672565710';
function seedPartialEchar(store, { kinds = ['foto', 'presentacion'], chats = [{ chatId: VERIFIED, ok: true }, { chatId: '-1003672565710', ok: false }], removeMember = true } = {}) {
  if (removeMember) store.members.delete('10');
  store.decisions.push({
    id: 1, at: '2027-01-01T08:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani', target_user_id: '10',
    action: 'echar', kinds, outcome: 'partial', reason: 'Sin foto o no se le ve la cara',
    chat_ids: [VERIFIED, OPEN_CHAT], detail: { targetName: 'Persona Sin Foto', targetUsername: 'sinfoto', chats },
  });
}

async function withWeb({ cfg = makeCfg(), store = new FakeStore(), worker = fakeWorker(), now = NOW } = {}, fn) {
  const handler = createWebHandler({ cfg, store, worker, now, log: { error() {}, log() {} } });
  const server = createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, store, worker, cfg });
  } finally {
    await new Promise(r => server.close(r));
  }
}

async function login(base, user = { id: DANI_TELEGRAM_ID, first_name: 'Dani', username: 'dani' }) {
  const r = await fetch(`${base}/auth/miniapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initData: signInitData(user) }),
  });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return { cookie, json: await r.json() };
}

function csrfOf(html) {
  const m = html.match(/name="csrf" value="([^"]+)"/);
  assert.ok(m, 'csrf en el HTML');
  return m[1];
}

test('S4 Hoy: botones por persona y Se queda guarda la decisión con CSRF', async () => {
  const store = new FakeStore();
  seedStore(store);
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(html, /action="\/decision\/se-queda"/);
    assert.match(html, /Se queda/);
    assert.match(html, /Avisar/);
    assert.match(html, /Echar/);
    assert.match(html, /href="\/decision\/avisar\?userId=10"/);
    assert.doesNotMatch(html, /Aquí todavía no se puede decidir/);
    const csrf = csrfOf(html);
    const r = await fetch(`${base}/decision/se-queda`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, userId: '10' }),
      redirect: 'manual',
    });
    assert.equal(r.status, 303);
    assert.match(r.headers.get('location'), /hecho=se_queda/);
    const call = worker.calls.find(c => c[0] === 'decide')[1];
    assert.equal(call.action, 'se_queda');
    assert.deepEqual(call.kinds, ['foto']);
    assert.equal(call.actorId, DANI);
    assert.equal(call.targetUserId, '10');
    assert.match(call.reason, /No se le ve la cara en la foto/);
    // Con la decisión guardada, «Se queda» quita la tarjeta entera y baja el número.
    store.decisions.push({ id: 1, at: '2027-01-01T09:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani', target_user_id: '10', action: 'se_queda', kinds: ['foto'], outcome: 'ok', reason: 'No se le ve la cara en la foto' });
    const after = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.doesNotMatch(after, /Persona Sin Foto/);
    assert.match(after, /Hoy no hay nada que revisar/);
    // Sin CSRF no decide.
    worker.calls.length = 0;
    const bad = await fetch(`${base}/decision/se-queda`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf: 'mal', userId: '10' }), redirect: 'manual' });
    assert.equal(bad.status, 403);
    assert.equal(worker.calls.filter(c => c[0] === 'decide').length, 0);
  });
});

test('S4 Avisar: confirmación con texto exacto, envío y «No se le ha podido avisar.»', async () => {
  const store = new FakeStore();
  seedStore(store);
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const page = await fetch(`${base}/decision/avisar?userId=10`, { headers: { cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    const esperado = 'Hola, Persona. En el grupo de verificados hace falta una foto de perfil en la que se te vea la cara. ¿Puedes poner una? Si necesitas ayuda, contesta aquí. Gracias.';
    assert.ok(html.includes(esperado), 'texto exacto en la confirmación');
    assert.match(html, /Lo manda Sauvage por privado desde @sauvageadminbot/);
    const csrf = csrfOf(html);
    const ok = await fetch(`${base}/decision/avisar`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, userId: '10', text: esperado }),
      redirect: 'manual',
    });
    assert.equal(ok.status, 303);
    assert.match(ok.headers.get('location'), /hecho=avisar/);
    const call = worker.calls.find(c => c[0] === 'decide')[1];
    assert.equal(call.action, 'avisar');
    assert.equal(call.text, esperado);
    // El conector no puede entregar: la web lo dice con la frase exacta.
    worker.nextResult({ status: 200, json: { ok: false, outcome: 'error', id: 2, error: 'PEER_ID_INVALID' } });
    const ko = await fetch(`${base}/decision/avisar`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, userId: '10', text: esperado }),
      redirect: 'manual',
    });
    assert.match(ko.headers.get('location'), /error=aviso/);
    const flash = await (await fetch(`${base}/hoy?error=aviso&id=10`, { headers: { cookie } })).text();
    assert.match(flash, /No se le ha podido avisar\./);
  });
});

test('S4 Echar: motivo a un toque y «Echar de los dos grupos» sin marcar; solo se ejecuta al confirmar', async () => {
  const store = new FakeStore();
  seedStore(store);
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const page = await fetch(`${base}/decision/echar?userId=10`, { headers: { cookie } });
    const html = await page.text();
    assert.match(html, /Esto es lo que va a pasar/);
    assert.match(html, /sale de Verificados ahora mismo/);
    assert.match(html, /No se le envía ningún mensaje/);
    assert.match(html, /name="reason" value="Sin foto o no se le ve la cara"[^>]*required/);
    assert.match(html, /name="bothGroups" value="1" > Echar de los dos grupos/);
    assert.doesNotMatch(html, /name="bothGroups" value="1"[^>]*checked/);
    const csrf = csrfOf(html);
    // Aún no se ha ejecutado nada por abrir la confirmación.
    assert.equal(worker.calls.filter(c => c[0] === 'decide').length, 0);
    const r = await fetch(`${base}/decision/echar`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, userId: '10', reason: 'Sin foto o no se le ve la cara', chatId: VERIFIED }),
      redirect: 'manual',
    });
    assert.equal(r.status, 303);
    assert.match(r.headers.get('location'), /hecho=echar/);
    const call = worker.calls.find(c => c[0] === 'decide')[1];
    assert.equal(call.action, 'echar');
    assert.equal(call.reason, 'Sin foto o no se le ve la cara');
    assert.equal(call.bothGroups, false);
    assert.equal(call.chatId, VERIFIED);
    // Marcando «Echar de los dos grupos» viaja bothGroups=true.
    worker.calls.length = 0;
    await fetch(`${base}/decision/echar`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, userId: '10', reason: 'Otro motivo', chatId: VERIFIED, bothGroups: '1' }),
      redirect: 'manual',
    });
    assert.equal(worker.calls.find(c => c[0] === 'decide')[1].bothGroups, true);
    // Motivo inventado: 400 y no llama al worker.
    worker.calls.length = 0;
    const bad = await fetch(`${base}/decision/echar`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, userId: '10', reason: 'inventado', chatId: VERIFIED }),
      redirect: 'manual',
    });
    assert.equal(bad.status, 400);
    assert.equal(worker.calls.filter(c => c[0] === 'decide').length, 0);
  });
});

test('S4 Hoy: tras avisar se esconde hasta los 7 días y luego vuelve con la frase exacta; lo decidido por Luca no sale en Hoy y el candado va en Personas', async () => {
  const store = new FakeStore();
  seedStore(store);
  store.decisions.push({ id: 1, at: '2026-12-29T09:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani', target_user_id: '10', action: 'avisar', kinds: ['foto'], outcome: 'ok', reason: 'aviso', text: 'hola' });
  const worker = fakeWorker({ allowIds: [DANI_TELEGRAM_ID, OTHER] });
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.doesNotMatch(html, /Persona Sin Foto/);
    store.decisions[0].at = '2026-12-25T09:00:00.000Z';
    const html7 = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(html7, /Persona Sin Foto/);
    assert.match(html7, /Se le avisó hace 7 días y sigue igual\./);
    // Decisión de Luca (último aviso, ya pasados 7 días): para un admin normal
    // no sale en Hoy; su candado aparece en Personas.
    store.decisions[0].at = '2026-12-20T09:00:00.000Z';
    store.decisions.push({ id: 2, at: '2026-12-24T09:00:00.000Z', actor_id: LUCA_TELEGRAM_ID, actor_name: 'Luca', target_user_id: '10', action: 'avisar', kinds: ['foto'], outcome: 'ok', reason: 'aviso', text: 'hola' });
    const { cookie: cookieOther } = await login(base, { id: OTHER, first_name: 'Marta', username: 'marta' });
    const htmlL = await (await fetch(`${base}/hoy`, { headers: { cookie: cookieOther } })).text();
    assert.doesNotMatch(htmlL, /Persona Sin Foto/);
    assert.doesNotMatch(htmlL, /Lo decidió Luca\./);
    const personas = await (await fetch(`${base}/personas`, { headers: { cookie: cookieOther } })).text();
    assert.match(personas, /Lo decidió Luca\./);
    assert.match(personas, /Solo Luca o Dani pueden cambiarlo/);
  });
});

test('S4 Baneados: Dejar volver explica que no mete ni avisa, enseña el enlace y no lo envía', async () => {
  const store = new FakeStore();
  seedStore(store);
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const ficha = await (await fetch(`${base}/baneados?ver=501`, { headers: { cookie } })).text();
    assert.match(ficha, /href="\/decision\/dejar-volver\?ver=501"/);
    assert.match(ficha, /Dejar volver/);
    assert.match(ficha, /action="\/decision\/que-siga-fuera"/);
    assert.match(ficha, /Que siga fuera/);
    // Abrir Dejar volver no ejecuta nada, no pide enlace y no crea nada en Telegram.
    assert.equal(worker.calls.filter(c => c[0] === 'decide').length, 0);
    const page = await fetch(`${base}/decision/dejar-volver?ver=501`, { headers: { cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /No se le mete en el grupo/);
    assert.match(html, /No se le manda ningún aviso/);
    assert.match(html, /tendrá que entrar por su cuenta/);
    assert.match(html, /Al confirmar se creará un enlace de un solo uso/);
    assert.match(html, /La web no lo envía/);
    assert.doesNotMatch(html, /https:\/\/t\.me\/\+/);
    assert.equal(worker.calls.filter(c => c[0] === 'decide').length, 0);
    assert.equal(worker.calls.some(c => c[0] === 'getInviteLink'), false);
    const csrf = csrfOf(html);
    const r = await fetch(`${base}/decision/dejar-volver`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, ver: '501' }),
      redirect: 'manual',
    });
    assert.equal(r.status, 303);
    assert.match(r.headers.get('location'), /hecho=dejar_volver/);
    const call = worker.calls.find(c => c[0] === 'decide')[1];
    assert.equal(call.action, 'dejar_volver');
    assert.deepEqual(call.kinds, ['baneo']);
    assert.equal(call.targetUserId, '501');
    // El worker refresca la instantánea y la persona sale de la lista de expulsados;
    // la ficha sigue mostrando el resultado en vez de un 404.
    store.bannedSnapshots = [];
    store.decisions.push({
      id: 1, at: '2027-01-01T10:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani',
      target_user_id: '501', action: 'dejar_volver', kinds: ['baneo'], outcome: 'ok',
      reason: 'dejar volver', chat_ids: [VERIFIED],
      detail: { targetName: 'Persona Baneada', targetUsername: 'baneada', links: [{ chatId: VERIFIED, link: 'https://t.me/+enlace-de-un-solo-uso', expiresAt: '2027-01-02T10:00:00.000Z', usageLimit: 1 }] },
    });
    const done = await (await fetch(`${base}/baneados?ver=501&hecho=dejar_volver`, { headers: { cookie } })).text();
    assert.match(done, /Hecho\. Ya puede volver\. No se le ha avisado\./);
    assert.match(done, /Ya puede volver\./);
    assert.match(done, /Persona Baneada/);
    assert.match(done, /https:\/\/t\.me\/\+enlace-de-un-solo-uso/);
    assert.match(done, /Enlace de un solo uso para Verificados/);
    assert.match(done, /La web no lo envía: mándaselo tú/);
  });
});

test('S4 Baneados: Que siga fuera guarda el no y la ficha muestra quién lo decidió', async () => {
  const store = new FakeStore();
  seedStore(store);
  const worker = fakeWorker({ allowIds: [DANI_TELEGRAM_ID, OTHER] });
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base, { id: OTHER, first_name: 'Marta', username: 'marta' });
    const ficha = await (await fetch(`${base}/baneados?ver=501`, { headers: { cookie } })).text();
    const csrf = csrfOf(ficha);
    const r = await fetch(`${base}/decision/que-siga-fuera`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, userId: '501' }),
      redirect: 'manual',
    });
    assert.equal(r.status, 303);
    assert.match(r.headers.get('location'), /hecho=que_siga_fuera/);
    const call = worker.calls.find(c => c[0] === 'decide')[1];
    assert.equal(call.action, 'que_siga_fuera');
    assert.deepEqual(call.kinds, ['baneo']);
    // La ficha con la decisión ya guardada muestra el estado y el candado si es de Dani.
    store.decisions.push({ id: 1, at: '2027-01-01T09:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani', target_user_id: '501', action: 'que_siga_fuera', kinds: ['baneo'], outcome: 'ok', reason: 'que siga fuera' });
    const html = await (await fetch(`${base}/baneados?ver=501`, { headers: { cookie } })).text();
    assert.match(html, /Decidieron que siga fuera/);
    assert.match(html, /Lo decidió Dani\./);
    assert.doesNotMatch(html, /href="\/decision\/dejar-volver\?ver=501"/);
  });
});

test('S4 Hoy: una cuenta eliminada no enseña Avisar', async () => {
  const store = new FakeStore();
  seedStore(store);
  store.members.set('13', { user_id: '13', display_name: 'Deleted Account', username: null, is_bot: false, is_admin: false, is_deleted: true });
  store.verdicts.set('13', { verdict: 'sin_cara', audited_at: '2027-01-01T07:00:00Z' });
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(html, /action="\/decision\/se-queda"/);
    assert.doesNotMatch(html, /href="\/decision\/avisar\?userId=13"/);
    assert.match(html, /href="\/decision\/echar\?userId=13"/);
    const r = await fetch(`${base}/decision/avisar?userId=13`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(r.status, 303);
    assert.match(r.headers.get('location'), /error=deleted/);
  });
});

test('S4 Personas: el «Se queda» dice quién lo decidió de verdad (no siempre Luca)', async () => {
  const store = new FakeStore();
  seedStore(store);
  store.members.set('20', { user_id: '20', display_name: 'Persona Exenta', username: null, is_bot: false, is_admin: false });
  store.exemptions.push({ user_id: '20', kind: 'presentacion', reason: 'se_queda:Marta', created_by: OTHER });
  const worker = fakeWorker({ allowIds: [DANI_TELEGRAM_ID, OTHER] });
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base, { id: OTHER, first_name: 'Marta', username: 'marta' });
    const html = await (await fetch(`${base}/personas`, { headers: { cookie } })).text();
    assert.match(html, /porque lo dijo Marta/);
    assert.doesNotMatch(html, /porque lo dijo Luca/);
  });
});

test('S4 Echar parcial: la tarjeta sigue en Hoy, dice en qué grupo queda y la confirmación apunta al que falta', async () => {
  const store = new FakeStore();
  seedStore(store);
  store.decisions.push({
    id: 1, at: '2027-01-01T08:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani',
    target_user_id: '10', action: 'echar', kinds: ['foto'], outcome: 'partial', reason: 'Sin foto o no se le ve la cara',
    chat_ids: [VERIFIED, '-1003672565710'],
    detail: { chats: [{ chatId: VERIFIED, ok: true }, { chatId: '-1003672565710', ok: false }] },
  });
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const hoy = await (await fetch(`${base}/hoy?hecho=echar_parcial&id=10`, { headers: { cookie } })).text();
    assert.match(hoy, /Persona Sin Foto/);
    assert.match(hoy, /Ya no está en Verificados\. Sigue en Sauvage Club\./);
    const page = await (await fetch(`${base}/decision/echar?userId=10`, { headers: { cookie } })).text();
    assert.match(page, /sale de Sauvage Club ahora mismo/);
    assert.match(page, /name="chatId" value="-1003672565710"/);
    assert.doesNotMatch(page, /name="bothGroups" value="1"[^>]*checked/);
  });
});

test('S4 Dejar volver parcial: dice en qué grupo puede volver y en cuál sigue fuera, con enlace y botón para terminar', async () => {
  const store = new FakeStore();
  seedStore(store);
  const OPEN = '-1003672565710';
  store.bannedSnapshots.push({ snapshot_at: new Date('2027-01-01T07:00:00Z'), chatId: OPEN, userId: '501', username: 'baneada', displayName: 'Persona Baneada', kickedById: '900', kickedByName: 'Admin Prueba', kickedByUsername: null, kickedAt: '2026-12-20T10:00:00Z' });
  store.decisions.push({
    id: 1, at: '2027-01-01T10:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani', target_user_id: '501',
    action: 'dejar_volver', kinds: ['baneo'], outcome: 'partial', reason: 'dejar volver',
    chat_ids: [VERIFIED, OPEN],
    detail: { chats: [{ chatId: VERIFIED, ok: true }, { chatId: OPEN, ok: false }], links: [{ chatId: VERIFIED, link: 'https://t.me/+un-solo-uso', expiresAt: '2027-01-02T10:00:00.000Z', usageLimit: 1 }] },
  });
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const html = await (await fetch(`${base}/baneados?ver=501&hecho=dejar_volver_parcial`, { headers: { cookie } })).text();
    assert.match(html, /Puede volver a Verificados\. Sigue expulsado de Sauvage Club\./);
    assert.match(html, /Sigue expulsado de Sauvage Club\./);
    assert.match(html, /Ya puede volver a Verificados\./);
    assert.doesNotMatch(html, /<b>Ya puede volver\.<\/b>/);
    assert.match(html, /href="\/decision\/dejar-volver\?ver=501"/);
    assert.match(html, /https:\/\/t\.me\/\+un-solo-uso/);
  });
});

test('S4 Baneados: si se vuelve a echar después de «Dejar volver», la ficha ofrece los botones y no dice «Ya puede volver»', async () => {
  const store = new FakeStore();
  seedStore(store);
  store.bannedSnapshots[0].kickedAt = '2027-01-01T11:00:00.000Z';
  store.decisions.push({
    id: 1, at: '2027-01-01T10:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani', target_user_id: '501',
    action: 'dejar_volver', kinds: ['baneo'], outcome: 'ok', reason: 'dejar volver', chat_ids: [VERIFIED],
    detail: { chats: [{ chatId: VERIFIED, ok: true }], links: [{ chatId: VERIFIED, link: 'https://t.me/+viejo', expiresAt: '2027-01-02T10:00:00.000Z', usageLimit: 1 }] },
  });
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const html = await (await fetch(`${base}/baneados?ver=501`, { headers: { cookie } })).text();
    assert.doesNotMatch(html, /Ya puede volver/);
    assert.doesNotMatch(html, /https:\/\/t\.me\/\+viejo/);
    assert.match(html, /href="\/decision\/dejar-volver\?ver=501"/);
    assert.match(html, /action="\/decision\/que-siga-fuera"/);
  });
});

test('S4 Cambiar «Se queda»: vuelve a Hoy, deja el 303 en el registro y está en Personas', async () => {
  const store = new FakeStore();
  seedStore(store);
  store.presenters = new Set(['10']);
  store.decisions.push({ id: 1, at: '2027-01-01T09:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani', target_user_id: '10', action: 'se_queda', kinds: ['foto'], outcome: 'ok', reason: 'No se le ve la cara en la foto' });
  const worker = fakeWorker({ allowIds: [DANI_TELEGRAM_ID, OTHER] });
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const hoy = await (await fetch(`${base}/hoy?hecho=se_queda&id=10`, { headers: { cookie } })).text();
    assert.match(hoy, /action="\/decision\/cambiar-se-queda"/);
    assert.match(hoy, /Deshacer/);
    const personas = await (await fetch(`${base}/personas`, { headers: { cookie } })).text();
    assert.match(personas, /action="\/decision\/cambiar-se-queda"/);
    const csrf = csrfOf(hoy);
    const r = await fetch(`${base}/decision/cambiar-se-queda`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, userId: '10', kinds: 'foto' }),
      redirect: 'manual',
    });
    assert.equal(r.status, 303);
    assert.match(r.headers.get('location'), /hecho=cambiar_se_queda&id=10/);
    const call = worker.calls.find(c => c[0] === 'decide')[1];
    assert.equal(call.action, 'cambiar_se_queda');
    assert.deepEqual(call.kinds, ['foto']);
    assert.ok(store.access.some(a => a.path === '/decision/cambiar-se-queda' && a.status === 303), 'registro de accesos con 303');
    // Para otro admin, una decisión de Dani deja candado y no ofrece Cambiar.
    const { cookie: cookieOther } = await login(base, { id: OTHER, first_name: 'Marta', username: 'marta' });
    const personasOther = await (await fetch(`${base}/personas`, { headers: { cookie: cookieOther } })).text();
    assert.match(personasOther, /Lo decidió Dani/);
    assert.doesNotMatch(personasOther, /action="\/decision\/cambiar-se-queda"/);
  });
});

test('S4 Avisar: el cuadro del mensaje tiene alto suficiente y crece para leerse entero en móvil', async () => {
  const store = new FakeStore();
  seedStore(store);
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const html = await (await fetch(`${base}/decision/avisar?userId=10`, { headers: { cookie } })).text();
    assert.match(html, /<textarea id="texto-aviso"[^>]*rows="8"/);
    assert.match(html, /¿Puedes poner una\? Si necesitas ayuda, contesta aquí\. Gracias\.<\/textarea>/);
  });
});

test('S4 Echar parcial: la tarjeta sigue en Hoy aunque el ban del primer grupo la saque de la foto', async () => {
  const store = new FakeStore();
  seedStore(store);
  store.actions.set('10', [{ user_id: '10', action: 'ban', at: '2027-01-01T08:00:00Z', confirmed: true, motivo: 'Sin foto o no se le ve la cara' }]);
  store.decisions.push({
    id: 1, at: '2027-01-01T08:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani', target_user_id: '10',
    action: 'echar', kinds: ['foto'], outcome: 'partial', reason: 'Sin foto o no se le ve la cara',
    chat_ids: [VERIFIED, '-1003672565710'], detail: { chats: [{ chatId: VERIFIED, ok: true }, { chatId: '-1003672565710', ok: false }] },
  });
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const hoy = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(hoy, /Persona Sin Foto/);
    assert.match(hoy, /Ya no está en Verificados\. Sigue en Sauvage Club\./);
    assert.match(hoy, /href="\/decision\/echar\?userId=10"/);
    const page = await (await fetch(`${base}/decision/echar?userId=10`, { headers: { cookie } })).text();
    assert.match(page, /name="chatId" value="-1003672565710"/);
  });
});

test('S4 Echar parcial: la tarjeta sigue aunque la persona ya no esté en la lista de Verificados', async () => {
  const store = new FakeStore();
  seedStore(store);
  seedPartialEchar(store);
  await withWeb({ store, worker: fakeWorker() }, async ({ base }) => {
    const { cookie } = await login(base);
    const hoy = await (await fetch(`${base}/hoy?hecho=echar_parcial&id=10`, { headers: { cookie } })).text();
    assert.match(hoy, /Persona Sin Foto/);
    assert.match(hoy, /Ya no está en Verificados\. Sigue en Sauvage Club\./);
    assert.match(hoy, /href="\/decision\/echar\?userId=10"/);
  });
});

test('S4 Echar parcial: si falla Verificados y la persona solo tiene foto, la tarjeta sigue y apunta a Verificados', async () => {
  const store = new FakeStore();
  seedStore(store);
  store.actions.set('10', [{ user_id: '10', action: 'ban', at: '2027-01-01T08:00:00Z', confirmed: true, motivo: 'Sin foto o no se le ve la cara' }]);
  seedPartialEchar(store, { kinds: ['foto'], removeMember: false, chats: [{ chatId: VERIFIED, ok: false }, { chatId: '-1003672565710', ok: true }] });
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const hoy = await (await fetch(`${base}/hoy?hecho=echar_parcial&id=10`, { headers: { cookie } })).text();
    assert.match(hoy, /Persona Sin Foto/);
    assert.match(hoy, /Ya no está en Sauvage Club\. Sigue en Verificados\./);
    const page = await (await fetch(`${base}/decision/echar?userId=10`, { headers: { cookie } })).text();
    assert.match(page, /sale de Verificados ahora mismo/);
    assert.match(page, /name="chatId" value="-1003365295248"/);
  });
});

test('S4 Echar: la confirmación y el resultado usan el nombre guardado aunque la persona ya no esté en la lista', async () => {
  const store = new FakeStore();
  seedStore(store);
  seedPartialEchar(store);
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const hoy = await (await fetch(`${base}/hoy?hecho=echar_parcial&id=10`, { headers: { cookie } })).text();
    assert.match(hoy, /Ya no está en Verificados\. Sigue en Sauvage Club\./);
    const page = await (await fetch(`${base}/decision/echar?userId=10`, { headers: { cookie } })).text();
    assert.match(page, /¿Echar a Persona Sin Foto\?/);
    const csrf = csrfOf(page);
    await fetch(`${base}/decision/echar`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, userId: '10', reason: 'Sin foto o no se le ve la cara', chatId: '-1003672565710' }),
      redirect: 'manual',
    });
    const call = worker.calls.find(c => c[0] === 'decide')[1];
    assert.equal(call.targetName, 'Persona Sin Foto');
    assert.equal(call.targetUsername, 'sinfoto');
    const fl = await (await fetch(`${base}/hoy?hecho=echar&id=10`, { headers: { cookie } })).text();
    assert.match(fl, /Has echado a Persona Sin Foto\./);
  });
});

test('S4 Echar parcial: tras un Dejar volver completo la tarjeta de Hoy ya no pide terminar', async () => {
  const store = new FakeStore();
  seedStore(store);
  store.decisions.push(
    { id: 1, at: '2027-01-01T08:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani', target_user_id: '10', action: 'echar', kinds: ['foto'], outcome: 'partial', chat_ids: [VERIFIED, '-1003672565710'], detail: { chats: [{ chatId: VERIFIED, ok: true }, { chatId: '-1003672565710', ok: false }] } },
    { id: 2, at: '2027-01-01T09:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani', target_user_id: '10', action: 'dejar_volver', kinds: ['baneo'], outcome: 'ok', chat_ids: [VERIFIED, '-1003672565710'], detail: { chats: [{ chatId: VERIFIED, ok: true }, { chatId: "-1003672565710", ok: true }] } }
  );
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    const hoy = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.doesNotMatch(hoy, /Ya no está en Verificados\. Sigue en Sauvage Club\./);
  });
});

test('S4 punto 4: tras dejar volver, una persona que vuelve a salir sin cara vuelve a estar en Hoy', async () => {
  const store = new FakeStore();
  seedStore(store);
  store.decisions.push(
    { id: 1, at: '2027-01-01T08:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani', target_user_id: '10', action: 'echar', kinds: ['foto'], outcome: 'ok', chat_ids: [VERIFIED, '-1003672565710'], detail: { chats: [{ chatId: VERIFIED, ok: true }, { chatId: '-1003672565710', ok: true }] } },
    { id: 2, at: '2027-01-01T09:00:00.000Z', actor_id: DANI_TELEGRAM_ID, actor_name: 'Dani', target_user_id: '10', action: 'dejar_volver', kinds: ['baneo'], outcome: 'ok', chat_ids: [VERIFIED, '-1003672565710'], detail: { chats: [{ chatId: VERIFIED, ok: true }, { chatId: '-1003672565710', ok: true }], links: [] } }
  );
  await withWeb({ store, worker: fakeWorker() }, async ({ base }) => {
    const { cookie } = await login(base);
    const hoy = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(hoy, /id="c-10"/);
    assert.match(hoy, /Persona Sin Foto/);
  });
});
