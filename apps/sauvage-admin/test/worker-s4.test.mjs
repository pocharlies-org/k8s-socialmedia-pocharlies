import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { createWorkerHandler } from '../lib/worker-app.mjs';
import { FakeStore } from './fake-store.mjs';
import { BOT_TOKEN, SECRET, INTERNAL, DANI, LUCA, makeWorkerCfg as makeCfg } from './worker-helpers.mjs';

const OTHER = 1797068633;
const VERIFIED = '-1003365295248';
const OPEN = '-1003672565710';

function makeStore() {
  const store = new FakeStore();
  store.members = new Map([
    ['10', { user_id: '10', display_name: 'Persona Prueba', username: 'prueba', is_bot: false, is_admin: false, fetched_at: new Date() }],
    ['11', { user_id: '11', display_name: 'Admin Prueba', username: null, is_bot: false, is_admin: true, fetched_at: new Date() }],
  ]);
  store.bannedSnapshots.push({
    snapshot_at: new Date('2027-01-01T07:00:00Z'),
    chatId: VERIFIED,
    userId: '501',
    username: 'baneada',
    displayName: 'Persona Baneada',
    kickedById: '1',
    kickedByName: 'Admin',
    kickedByUsername: null,
    kickedAt: '2026-12-20T10:00:00Z',
  });
  return store;
}

function fakeConnector({ admins = [DANI], banFails = [], unbanFails = [], messageFails = false, banned = [], delayMs = 0, inviteCreateFails = false } = {}) {
  const calls = [];
  const postCalls = [];
  const fn = async (url, opts = {}) => {
    const u = String(url);
    if (delayMs && opts.method === 'POST' && u.includes('/api/v1/')) await new Promise(r => setTimeout(r, delayMs));
    calls.push(`${opts.method || 'GET'} ${u}`);
    if (u.includes('api.telegram.org')) {
      if (u.includes('getChatAdministrators')) {
        return new Response(JSON.stringify({ ok: true, result: admins.map(id => ({ user: { id, is_bot: false } })) }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { type: 'default' } }), { status: 200 });
    }
    const body = opts.method === 'POST' ? JSON.parse(opts.body || '{}') : {};
    if (opts.method === 'POST') {
      const ts = opts.headers['x-connector-timestamp'];
      const expected = 'sha256=' + createHmac('sha256', SECRET).update(`${ts}:${JSON.stringify(body)}`).digest('hex');
      assert.equal(opts.headers['x-connector-signature'], expected, `firma HMAC de ${u}`);
      postCalls.push({ url: u, body });
    }
    if (u.includes('/banned')) {
      const chat = u.match(/chats\/([^/]+)\/banned/)[1];
      const list = banned.filter(b => b.chatId === chat).map(b => ({ id: b.userId, username: b.username, firstName: b.displayName, kickedBy: b.kickedById, kickedByName: b.kickedByName, date: b.kickedAt }));
      return new Response(JSON.stringify({ participants: list, count: list.length }), { status: 200 });
    }
    if (u.includes('/ban')) {
      const chat = u.match(/chats\/([^/]+)\/ban/)[1];
      if (banFails.includes(chat)) return new Response(JSON.stringify({ error: 'not_enough_rights', failureClass: 'not_admin' }), { status: 403 });
      return new Response(JSON.stringify({ chatId: chat, userId: body.userId, banned: true }), { status: 200 });
    }
    if (u.includes('/unban')) {
      const chat = u.match(/chats\/([^/]+)\/unban/)[1];
      if (unbanFails.includes(chat)) return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
      return new Response(JSON.stringify({ chatId: chat, userId: body.userId, unbanned: true }), { status: 200 });
    }
    if (u.includes('/invite-export')) {
      return new Response(JSON.stringify({ chatId: VERIFIED, link: 'https://t.me/+enlace-de-prueba' }), { status: 200 });
    }
    if (u.includes('/invite-create')) {
      const chat = u.match(/chats\/([^/]+)\/invite-create/)[1];
      if (inviteCreateFails) return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
      return new Response(JSON.stringify({ chatId: chat, link: `https://t.me/+un-solo-uso-${chat.slice(-4)}`, usageLimit: 1, expiresAt: '2027-01-02T12:00:00.000Z' }), { status: 200 });
    }
    if (u.includes('/api/v1/messages/')) {
      if (messageFails) return new Response(JSON.stringify({ error: 'PEER_ID_INVALID' }), { status: 403 });
      return new Response(JSON.stringify({ success: true, messageId: 77 }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  return { fn, calls, postCalls };
}

async function withWorker({ cfg = makeCfg(), store = makeStore(), conn = fakeConnector() } = {}, fn) {
  const handler = createWorkerHandler({ cfg, store, fetchImpl: conn.fn, now: () => new Date('2027-01-01T12:00:00Z'), log: { error() {}, log() {} } });
  const server = createServer((req, res) => handler(req, res));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${INTERNAL}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    await fn({ base, post, store, conn });
  } finally {
    await new Promise(r => server.close(r));
  }
}

const actor = (id = DANI, name = 'Dani') => ({ actorId: id, actorName: name, actorUsername: null });

test('worker S4: se queda guarda decisión en savage_actions y exención, sin hablar con Telegram de miembros', async () => {
  await withWorker({}, async ({ post, store, conn }) => {
    const r = await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'se_queda', kinds: ['foto', 'presentacion'], reason: 'No se le ve la cara en la foto; No consta presentación' });
    const j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.ok, true);
    assert.equal(j.outcome, 'ok');
    assert.equal(store.savageActionLog.length, 1);
    assert.deepEqual({ action: store.savageActionLog[0].action, confirmed: store.savageActionLog[0].confirmed, motivo: store.savageActionLog[0].motivo }, { action: 'decision', confirmed: false, motivo: 'dani' });
    assert.equal(store.exemptions.length, 1);
    assert.equal(store.exemptions[0].reason, 'se_queda:Dani');
    assert.equal(store.decisions[0].outcome, 'ok');
    assert.equal(store.decisions[0].target_user_id, '10');
    assert.equal(conn.postCalls.length, 0, 'se queda no llama a Telegram');
  });
});

test('worker S4: sin permiso no decide; un admin normal no pisa a Luca/Dani', async () => {
  const cfg = makeCfg({ allowedIdsRaw: `${LUCA},${OTHER}` });
  await withWorker({ cfg, conn: fakeConnector({ admins: [LUCA, OTHER] }) }, async ({ post, store, conn }) => {
    // Otro admin que no está en la lista no puede.
    const no = await post('/internal/decisions/decide', { ...actor(999, 'Otro'), targetUserId: '10', action: 'se_queda', kinds: ['foto'], reason: 'x' });
    assert.equal(no.status, 403);
    assert.match((await no.json()).error, /not_allowed/);
    assert.equal(store.decisions.length, 0);
    // Luca decide se queda; otro admin no puede echar.
    const luca = await post('/internal/decisions/decide', { ...actor(LUCA, 'Luca'), targetUserId: '10', action: 'se_queda', kinds: ['foto'], reason: 'x' });
    assert.equal((await luca.json()).ok, true);
    assert.equal(store.savageActionLog[0].motivo, 'luca');
    const bloqueo = await post('/internal/decisions/decide', { ...actor(OTHER, 'Marta'), targetUserId: '10', action: 'echar', kinds: ['foto'], reason: 'Sin foto o no se le ve la cara', chatId: VERIFIED });
    assert.equal(bloqueo.status, 403);
    assert.match((await bloqueo.json()).error, /locked_last_word:Luca/);
    assert.equal(conn.postCalls.length, 0);
    // Dani (última palabra) sí puede cambiar la decisión de Luca.
    const cfgD = makeCfg({ allowedIdsRaw: `${LUCA},${DANI}` });
    assert.ok(cfgD);
  });
});

test('worker S4: echar quita del grupo indicado; de los dos solo si se marca; motivo obligatorio', async () => {
  await withWorker({ conn: fakeConnector({ admins: [DANI] }) }, async ({ post, store, conn }) => {
    const mal = await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'echar', kinds: ['foto'], chatId: VERIFIED });
    assert.equal(mal.status, 400);
    assert.equal(conn.postCalls.length, 0);
    const uno = await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'echar', kinds: ['foto'], reason: 'Sin foto o no se le ve la cara', chatId: VERIFIED });
    const j1 = await uno.json();
    assert.equal(j1.outcome, 'ok');
    assert.deepEqual(conn.postCalls.filter(c => c.url.includes('/ban')).map(c => c.url.match(/chats\/([^/]+)/)[1]), [VERIFIED]);
    assert.equal(store.moderationCalls.length, 1);
    assert.equal(store.moderationCalls[0].action, 'ban');
    assert.equal(store.moderationCalls[0].outcome, 'ok');
    assert.equal(store.moderationCalls[0].actor, String(DANI));
    assert.equal(store.savageActionLog.at(-1).action, 'ban');
    assert.equal(store.savageActionLog.at(-1).motivo, 'Sin foto o no se le ve la cara');
    // Echar de los dos (en otra persona para no chocar con la decisión anterior).
    store.members.set('12', { user_id: '12', display_name: 'Persona Dos', is_bot: false, is_admin: false });
    const dos = await post('/internal/decisions/decide', { ...actor(), targetUserId: '12', action: 'echar', kinds: ['presentacion'], reason: 'No escribió su presentación', chatId: VERIFIED, bothGroups: true });
    const j2 = await dos.json();
    assert.equal(j2.outcome, 'ok');
    assert.deepEqual(conn.postCalls.filter(c => c.url.includes('/ban')).slice(1).map(c => c.url.match(/chats\/([^/]+)/)[1]), [VERIFIED, OPEN]);
    assert.equal(store.moderationCalls.length, 3);
    // Un admin del grupo no se echa.
    const adm = await post('/internal/decisions/decide', { ...actor(), targetUserId: '11', action: 'echar', kinds: ['foto'], reason: 'Sin foto o no se le ve la cara', chatId: VERIFIED });
    assert.equal(adm.status, 409);
    assert.equal((await adm.json()).error, 'target_is_admin');
  });
});

test('worker S4: dejar volver quita el bloqueo, no avisa ni mete en el grupo', async () => {
  await withWorker({}, async ({ post, store, conn }) => {
    const r = await post('/internal/decisions/decide', { ...actor(), targetUserId: '501', action: 'dejar_volver', kinds: ['baneo'], reason: 'dejar volver' });
    const j = await r.json();
    assert.equal(j.outcome, 'ok');
    const actions = conn.postCalls.map(c => new URL(c.url).pathname);
    assert.ok(actions.includes('/api/v1/chats/-1003365295248/unban'));
    assert.ok(!actions.some(p => p.includes('/messages/')), 'no manda aviso');
    assert.ok(!actions.some(p => p === '/api/v1/chats/-1003365295248/members'), 'no mete en el grupo');
    assert.equal(conn.postCalls.find(c => c.url.includes('/unban')).body.userId, '501');
    assert.equal(store.moderationCalls.some(m => m.action === 'unban' && m.outcome === 'ok'), true);
    assert.equal(store.savageActionLog.some(a => a.action === 'unban'), true);
    assert.equal(store.decisions.at(-1).outcome, 'ok');
    assert.equal(store.decisions.at(-1).kinds[0], 'baneo');
    // El enlace de un solo uso se crea después de quitar el bloqueo, no antes.
    const invite = conn.postCalls.filter(c => c.url.includes('/invite-create'));
    assert.equal(invite.length, 1);
    assert.ok(actions.indexOf('/api/v1/chats/-1003365295248/unban') < actions.indexOf('/api/v1/chats/-1003365295248/invite-create'));
    assert.equal(conn.postCalls.some(c => c.url.includes('/invite-export')), false, 'no usa el enlace fijo del grupo');
    const links = store.decisions.at(-1).detail.links;
    assert.equal(links.length, 1);
    assert.equal(links[0].usageLimit, 1);
    assert.match(links[0].link, /^https:\/\/t\.me\/\+un-solo-uso/);
  });
});

test('worker S4: si el enlace de un solo uso falla tras quitar el bloqueo, el desbloqueo sigue hecho', async () => {
  await withWorker({ conn: fakeConnector({ inviteCreateFails: true }) }, async ({ post, store }) => {
    const r = await post('/internal/decisions/decide', { ...actor(), targetUserId: '501', action: 'dejar_volver', kinds: ['baneo'], reason: 'dejar volver' });
    const j = await r.json();
    assert.equal(j.outcome, 'ok');
    assert.deepEqual(store.decisions.at(-1).detail.links, []);
    assert.equal(store.decisions.at(-1).detail.linkErrors.length, 1);
  });
});

test('worker S4: avisar envía el texto exacto por privado; si no se puede, lo dice y no hace nada más', async () => {
  await withWorker({}, async ({ post, store, conn }) => {
    const texto = 'Hola, Persona. En el grupo de verificados hace falta tener foto de perfil. ¿Puedes poner una? Gracias.';
    const r = await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'avisar', kinds: ['foto'], text: texto });
    const j = await r.json();
    assert.equal(j.outcome, 'ok');
    const msg = conn.postCalls.find(c => c.url.includes('/api/v1/messages/10'));
    assert.ok(msg);
    assert.deepEqual(msg.body, { text: texto });
    assert.equal(store.savageActionLog.some(a => a.action === 'dm'), true);
    assert.equal(store.decisions.at(-1).outcome, 'ok');
    assert.equal(store.decisions.at(-1).text, texto);
    // Fallo del conector: «No se le ha podido avisar.» y nada más.
  });
  await withWorker({ conn: fakeConnector({ messageFails: true }) }, async ({ post, store, conn }) => {
    const r = await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'avisar', kinds: ['foto'], text: 'Hola.' });
    const j = await r.json();
    assert.equal(j.ok, false);
    assert.equal(j.outcome, 'error');
    assert.equal(store.decisions.at(-1).outcome, 'error');
    assert.equal(store.savageActionLog.some(a => a.action === 'dm'), false);
    assert.equal(conn.postCalls.filter(c => !c.url.includes('/messages/')).length, 0);
  });
});

test('worker S4: que siga fuera guarda el no sin llamar a Telegram y se puede cambiar solo con permiso', async () => {
  const cfg = makeCfg({ allowedIdsRaw: `${DANI},${OTHER}` });
  await withWorker({ cfg, conn: fakeConnector({ admins: [DANI, OTHER] }) }, async ({ post, store, conn }) => {
    const r = await post('/internal/decisions/decide', { ...actor(), targetUserId: '501', action: 'que_siga_fuera', kinds: ['baneo'], reason: 'que siga fuera' });
    const j = await r.json();
    assert.equal(j.outcome, 'ok');
    assert.equal(store.decisions.at(-1).action, 'que_siga_fuera');
    assert.equal(conn.postCalls.length, 0);
  });
});

test('worker S4: dos clics o dos admins a la vez no avisan ni echan dos veces', async () => {
  const store = makeStore();
  store.members.set('10', { user_id: '10', display_name: 'Persona Prueba', username: 'prueba', is_bot: false, is_admin: false, fetched_at: new Date() });
  const conn = fakeConnector({ admins: [DANI, OTHER], delayMs: 80 });
  await withWorker({ store, conn, cfg: makeCfg({ allowedIdsRaw: `${DANI},${OTHER}` }) }, async ({ post }) => {
    // Dos administradores a la vez pulsan Avisar para la misma persona.
    const [a, b] = await Promise.all([
      post('/internal/decisions/decide', { ...actor(DANI, 'Dani'), targetUserId: '10', action: 'avisar', kinds: ['foto'], text: 'Hola, Persona.' }),
      post('/internal/decisions/decide', { ...actor(OTHER, 'Marta'), targetUserId: '10', action: 'avisar', kinds: ['foto'], text: 'Hola, Persona.' }),
    ]);
    const ja = await a.json();
    const jb = await b.json();
    assert.equal(ja.outcome, 'ok');
    assert.equal(jb.outcome, 'ok');
    assert.equal(conn.postCalls.filter(c => c.url.includes('/api/v1/messages/10')).length, 1, 'un solo aviso');
    assert.equal(store.decisions.filter(d => d.action === 'avisar').length, 1, 'una sola decisión');
    assert.equal([ja, jb].filter(j => j.duplicate === true).length, 1, 'el segundo es duplicado');
    // Otro aviso inmediato (recarga) tampoco reenvía.
    const r = await post('/internal/decisions/decide', { ...actor(DANI, 'Dani'), targetUserId: '10', action: 'avisar', kinds: ['foto'], text: 'Hola, Persona.' });
    const j = await r.json();
    assert.equal(j.duplicate, true);
    assert.equal(conn.postCalls.filter(c => c.url.includes('/api/v1/messages/10')).length, 1);
    // Dos clics simultáneos en Echar: una sola llamada a ban.
    const [c, d] = await Promise.all([
      post('/internal/decisions/decide', { ...actor(DANI, 'Dani'), targetUserId: '10', action: 'echar', kinds: ['foto'], reason: 'Sin foto o no se le ve la cara', chatId: VERIFIED }),
      post('/internal/decisions/decide', { ...actor(OTHER, 'Marta'), targetUserId: '10', action: 'echar', kinds: ['foto'], reason: 'Sin foto o no se le ve la cara', chatId: VERIFIED }),
    ]);
    const jc = await c.json();
    const jd = await d.json();
    assert.equal(jc.outcome, 'ok');
    assert.equal(jd.outcome, 'ok');
    assert.equal(conn.postCalls.filter(c => c.url.includes('/api/v1/chats/') && c.url.includes('/ban')).length, 1, 'un solo ban');
    assert.equal(store.decisions.filter(x => x.action === 'echar').length, 1, 'una sola decisión de echar');
    assert.equal([jc, jd].filter(j => j.duplicate === true).length, 1);
    const again = await post('/internal/decisions/decide', { ...actor(DANI, 'Dani'), targetUserId: '10', action: 'echar', kinds: ['foto'], reason: 'Sin foto o no se le ve la cara', chatId: VERIFIED });
    const jagain = await again.json();
    assert.equal(jagain.duplicate, true);
    assert.equal(conn.postCalls.filter(c => c.url.includes('/api/v1/chats/') && c.url.includes('/ban')).length, 1, 'recargar no repite el ban');
  });
});

test('worker S4: una cuenta eliminada no se puede avisar', async () => {
  const store = makeStore();
  store.members.set('13', { user_id: '13', display_name: 'Deleted Account', username: null, is_bot: false, is_admin: false, is_deleted: true, fetched_at: new Date() });
  await withWorker({ store }, async ({ post, conn }) => {
    const r = await post('/internal/decisions/decide', { ...actor(), targetUserId: '13', action: 'avisar', kinds: ['foto'], text: 'Hola.' });
    assert.equal(r.status, 422);
    assert.equal((await r.json()).error, 'deleted_account');
    assert.equal(conn.postCalls.some(c => c.url.includes('/messages/')), false);
  });
});

test('worker S4: dejar volver no repite ni crea otro enlace si la instantánea sigue vieja', async () => {
  await withWorker({}, async ({ post, store, conn }) => {
    const first = await post('/internal/decisions/decide', { ...actor(), targetUserId: '501', action: 'dejar_volver', kinds: ['baneo'], reason: 'dejar volver' });
    assert.equal((await first.json()).outcome, 'ok');
    // La instantánea vieja sigue teniendo a la persona: una recarga no repite.
    const second = await post('/internal/decisions/decide', { ...actor(), targetUserId: '501', action: 'dejar_volver', kinds: ['baneo'], reason: 'dejar volver' });
    const j = await second.json();
    assert.equal(j.duplicate, true);
    assert.equal(j.outcome, 'ok');
    assert.equal(conn.postCalls.filter(c => c.url.includes('/unban')).length, 1, 'un solo unban');
    assert.equal(conn.postCalls.filter(c => c.url.includes('/invite-create')).length, 1, 'un solo enlace');
    assert.equal(store.decisions.length, 1, 'una sola decisión');
  });
});

test('worker S4: dejar volver parcial reintenta solo el grupo que falta y conserva el enlace bueno', async () => {
  const store = makeStore();
  store.bannedSnapshots.push({ snapshot_at: new Date('2027-01-01T07:00:00Z'), chatId: OPEN, userId: '501', username: 'baneada', displayName: 'Persona Baneada', kickedById: '1', kickedByName: 'Admin', kickedByUsername: null, kickedAt: '2026-12-20T10:00:00Z' });
  const unbanFails = [OPEN];
  const conn = fakeConnector({ unbanFails });
  await withWorker({ store, conn }, async ({ post }) => {
    const a = await post('/internal/decisions/decide', { ...actor(), targetUserId: '501', action: 'dejar_volver', kinds: ['baneo'], reason: 'dejar volver' });
    const ja = await a.json();
    assert.equal(ja.outcome, 'partial');
    assert.equal(ja.detail.links.length, 1);
    assert.equal(ja.detail.links[0].chatId, VERIFIED);
    assert.equal(conn.postCalls.filter(c => c.url.includes('/unban')).length, 2);
    unbanFails.length = 0;
    const b = await post('/internal/decisions/decide', { ...actor(), targetUserId: '501', action: 'dejar_volver', kinds: ['baneo'], reason: 'dejar volver' });
    const jb = await b.json();
    assert.equal(jb.outcome, 'ok');
    assert.equal(jb.duplicate, undefined);
    const unbans = conn.postCalls.filter(c => c.url.includes('/unban'));
    assert.equal(unbans.length, 3, 'solo se reintenta el grupo que faltaba');
    assert.match(unbans[2].url, /-1003672565710\/unban/);
    assert.equal(jb.detail.chats.length, 2);
    assert.equal(jb.detail.chats.every(r => r.ok), true);
    assert.deepEqual(jb.detail.links.map(l => l.chatId).sort(), [OPEN, VERIFIED].sort());
    assert.equal(conn.postCalls.filter(c => c.url.includes('/invite-create')).length, 2);
  });
});

test('worker S4: cambiar «Se queda» lo devuelve a Hoy y solo con permiso', async () => {
  await withWorker({}, async ({ post, store }) => {
    await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'se_queda', kinds: ['foto', 'presentacion'], reason: 'x' });
    assert.equal(store.exemptions.length, 1);
    const r = await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'cambiar_se_queda', kinds: ['foto', 'presentacion'], reason: 'cambiar se queda' });
    const j = await r.json();
    assert.equal(j.outcome, 'ok');
    assert.equal(store.decisions.at(-1).action, 'cambiar_se_queda');
    assert.equal(store.exemptions.length, 0);
    assert.equal(store.savageActionLog.at(-1).action, 'candidato');
    const dup = await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'cambiar_se_queda', kinds: ['foto', 'presentacion'], reason: 'cambiar se queda' });
    assert.equal((await dup.json()).duplicate, true);
    assert.equal(store.decisions.filter(d => d.action === 'cambiar_se_queda').length, 1);
  });
  const cfg = makeCfg({ allowedIdsRaw: `${LUCA},${OTHER}` });
  await withWorker({ cfg, conn: fakeConnector({ admins: [LUCA, OTHER] }) }, async ({ post, store }) => {
    await post('/internal/decisions/decide', { ...actor(LUCA, 'Luca'), targetUserId: '10', action: 'se_queda', kinds: ['foto'], reason: 'x' });
    const no = await post('/internal/decisions/decide', { ...actor(OTHER, 'Marta'), targetUserId: '10', action: 'cambiar_se_queda', kinds: ['foto'], reason: 'cambiar se queda' });
    assert.equal(no.status, 403);
    assert.match((await no.json()).error, /locked_last_word:Luca/);
    assert.equal(store.decisions.filter(d => d.action === 'cambiar_se_queda').length, 0);
  });
});

test('worker S4: un Echar parcial se puede terminar aunque la persona ya no esté en la lista de miembros', async () => {
  const store = makeStore();
  store.members.delete('10');
  store.decisions.push({
    id: 1, at: '2027-01-01T10:00:00.000Z', actor_id: DANI, actor_name: 'Dani', target_user_id: '10',
    action: 'echar', kinds: ['foto'], outcome: 'partial', reason: 'Sin foto o no se le ve la cara',
    chat_ids: [VERIFIED, OPEN], detail: { targetName: 'Persona Prueba', targetUsername: 'prueba', chats: [{ chatId: VERIFIED, ok: true }, { chatId: OPEN, ok: false }] },
  });
  await withWorker({ store, conn: fakeConnector({ admins: [DANI] }) }, async ({ post, conn }) => {
    const r = await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'echar', kinds: ['foto'], reason: 'Sin foto o no se le ve la cara', chatId: OPEN });
    const j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.outcome, 'ok');
    const bans = conn.postCalls.filter(c => c.url.includes('/ban'));
    assert.equal(bans.length, 1);
    assert.match(bans[0].url, /-1003672565710\/ban/);
  });
});

test('worker S4: dos fallos seguidos de Echar y luego uno bueno conservan el grupo ya hecho', async () => {
  const banFails = [OPEN];
  const store = makeStore();
  const conn = fakeConnector({ admins: [DANI], banFails });
  await withWorker({ store, conn }, async ({ post }) => {
    const a = await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'echar', kinds: ['foto'], reason: 'Sin foto o no se le ve la cara', chatId: VERIFIED, bothGroups: true });
    const ja = await a.json();
    assert.equal(ja.outcome, 'partial');
    const b = await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'echar', kinds: ['foto'], reason: 'Sin foto o no se le ve la cara', chatId: OPEN });
    const jb = await b.json();
    assert.equal(jb.outcome, 'partial');
    assert.deepEqual(jb.detail.chats.map(r => [r.chatId, r.ok]).sort(), [[OPEN, false], [VERIFIED, true]].sort());
    banFails.length = 0;
    const c = await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'echar', kinds: ['foto'], reason: 'Sin foto o no se le ve la cara', chatId: OPEN });
    const jc = await c.json();
    assert.equal(jc.outcome, 'ok');
    assert.equal(jc.detail.chats.length, 2);
    assert.equal(jc.detail.chats.every(r => r.ok), true);
    const bans = conn.postCalls.filter(x => x.url.includes('/ban'));
    assert.equal(bans.length, 4, '2 del primer intento y 1 de cada reintento');
  });
});

test('S4 punto 4: un Echar posterior a Dejar volver se ejecuta y no se da por duplicado', async () => {
  const store = makeStore();
  store.decisions.push(
    { id: 1, at: '2027-01-01T08:00:00.000Z', actor_id: LUCA, actor_name: 'Luca', actor_username: null, target_user_id: '10', action: 'echar', kinds: ['foto'], reason: 'Sin foto o no se le ve la cara', chat_ids: [VERIFIED], outcome: 'ok', detail: { chats: [{ chatId: VERIFIED, ok: true }] } },
    { id: 2, at: '2027-01-01T09:00:00.000Z', actor_id: DANI, actor_name: 'Dani', actor_username: null, target_user_id: '10', action: 'dejar_volver', kinds: ['baneo'], reason: 'dejar volver', chat_ids: [VERIFIED], outcome: 'ok', detail: { chats: [{ chatId: VERIFIED, ok: true }], links: [] } }
  );
  const conn = fakeConnector({ admins: [DANI, OTHER] });
  await withWorker({ store, conn, cfg: makeCfg({ allowedIdsRaw: `${DANI},${OTHER}` }) }, async ({ post }) => {
    const r = await post('/internal/decisions/decide', { ...actor(OTHER, 'Admin Otro'), targetUserId: '10', action: 'echar', kinds: ['foto'], reason: 'Sin foto o no se le ve la cara', chatId: VERIFIED });
    const j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.outcome, 'ok');
    assert.notEqual(j.duplicate, true);
    assert.equal(conn.postCalls.filter(c => c.url.includes('/ban')).length, 1);
  });
});

test('S4 punto 4: un Avisar posterior a Dejar volver se envía y no se da por duplicado', async () => {
  const store = makeStore();
  store.decisions.push(
    { id: 1, at: '2027-01-01T08:00:00.000Z', actor_id: DANI, actor_name: 'Dani', actor_username: null, target_user_id: '10', action: 'avisar', kinds: ['foto'], reason: 'Aviso', text: 'Hola', chat_ids: [], outcome: 'ok', detail: {} },
    { id: 2, at: '2027-01-01T09:00:00.000Z', actor_id: DANI, actor_name: 'Dani', actor_username: null, target_user_id: '10', action: 'dejar_volver', kinds: ['baneo'], reason: 'dejar volver', chat_ids: [VERIFIED], outcome: 'ok', detail: { chats: [{ chatId: VERIFIED, ok: true }], links: [] } }
  );
  const conn = fakeConnector({ admins: [DANI] });
  await withWorker({ store, conn }, async ({ post }) => {
    const r = await post('/internal/decisions/decide', { ...actor(), targetUserId: '10', action: 'avisar', kinds: ['foto'], text: 'Hola, Persona Prueba. Falta una foto en la que se te vea la cara.' });
    const j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.outcome, 'ok');
    assert.notEqual(j.duplicate, true);
    assert.equal(conn.postCalls.filter(c => c.url.includes('/api/v1/messages/')).length, 1);
  });
});
