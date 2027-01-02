import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createWebHandler } from '../lib/app.mjs';
import { FakeStore } from './fake-store.mjs';
import { LUCA_TELEGRAM_ID, DANI_TELEGRAM_ID, verifyInitData } from '../lib/verify-telegram.mjs';
import { BOT_TOKEN, DANI, signInitData, makeWebCfg as makeCfg } from './web-helpers.mjs';

function fakeWorker({ allow = true, initOk = true, photo = Buffer.from([0xff, 0xd8, 0xff]) } = {}) {
  const calls = [];
  return {
    calls,
    async verifyLogin(payload) {
      calls.push(['verifyLogin', payload.method]);
      if (!initOk) return { ok: false, reason: 'invalid_signature' };
      const v = payload.method === 'miniapp' ? verifyInitData(payload.initData, BOT_TOKEN) : { ok: false, reason: 'method' };
      if (!v.ok) return { ok: false, reason: v.reason };
      const id = v.user.id;
      return {
        ok: true,
        user: { id, username: v.user.username, name: v.user.name },
        allowed: allow && (id === DANI_TELEGRAM_ID || id === LUCA_TELEGRAM_ID),
        reason: allow ? null : 'not_allowed',
      };
    },
    async checkAdmin(userId) {
      calls.push(['checkAdmin', String(userId)]);
      return { ok: true, allowed: String(userId) === DANI };
    },
    async getPhoto() {
      return photo ? { status: 200, contentType: 'image/jpeg', body: photo } : { status: 404, body: null };
    },
    async deduceBanned() {
      return { deduction: 'Parece que hizo publicidad de otro local.', reason: null };
    },
  };
}

async function withWeb({ cfg = makeCfg(), store = new FakeStore(), worker = fakeWorker(), now = () => new Date('2027-01-01T09:00:00Z') } = {}, fn) {
  const handler = createWebHandler({ cfg, store, worker, now, log: { error() {}, log() {} } });
  const server = createServer((req, res) => {
    handler(req, res).catch(e => {
      console.error(e);
      res.writeHead(500);
      res.end();
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, store, worker, cfg });
  } finally {
    await new Promise(r => server.close(r));
  }
  return { store, worker, cfg };
}

async function login(base) {
  const r = await fetch(`${base}/auth/miniapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initData: signInitData({ id: DANI_TELEGRAM_ID, first_name: 'Dani', username: 'dani' }) }),
  });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return { r, cookie, json: await r.json() };
}

function seedStore(store) {
  store.members = new Map([
    ['10', { user_id: '10', display_name: 'Persona Sin Foto', username: 'sinfoto', is_bot: false, is_admin: false }],
    ['11', { user_id: '11', display_name: 'Persona Con Foto', username: 'confoto', is_bot: false, is_admin: false }],
    ['12', { user_id: '12', display_name: 'Persona Nueva', username: null, is_bot: false, is_admin: false }],
  ]);
  store.verdicts = new Map([
    ['10', { verdict: 'sin_cara', audited_at: '2027-01-01T07:00:00Z' }],
    ['11', { verdict: 'cara', audited_at: '2027-01-01T07:00:00Z' }],
  ]);
  store.presenters = new Set(['11']);
  store.yesterday = { verified: 1, open: 4, total: 5 };
}

test('web: /health y /robots.txt; / sin sesión manda a /entrada', async () => {
  await withWeb({}, async ({ base }) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const rob = await fetch(`${base}/robots.txt`);
    assert.match(await rob.text(), /Disallow: \//);
    const r = await fetch(`${base}/hoy`, { redirect: 'manual' });
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('location'), '/entrada');
    const e = await fetch(`${base}/entrada`);
    assert.equal(e.status, 200);
    assert.match(e.headers.get('x-robots-tag'), /noindex/);
    assert.equal(e.headers.get('cache-control'), 'no-store, max-age=0');
    const ehtml = await e.text();
    assert.match(ehtml, /Ábrela desde Telegram/);
    assert.match(ehtml, /Abrir Telegram/);
    assert.match(ehtml, /https:\/\/t\.me\/SauvagePunisherBot/);
    assert.doesNotMatch(ehtml, /telegram-widget\.js/);
  });
});

test('web: login con Mini App, Hoy, Personas y foto; sesión en cookie HttpOnly', async () => {
  const store = new FakeStore();
  seedStore(store);
  await withWeb({ store }, async ({ base }) => {
    const { r, cookie, json } = await login(base);
    assert.equal(r.status, 200);
    assert.equal(json.ok, true);
    const sc = r.headers.get('set-cookie');
    assert.match(sc, /HttpOnly/);
    assert.match(sc, /SameSite=Lax/);
    assert.match(sc, /sauvage_session=/);
    assert.ok(cookie.startsWith('sauvage_session='));
    const hoy = await fetch(`${base}/hoy`, { headers: { cookie } });
    assert.equal(hoy.status, 200);
    const html = await hoy.text();
    assert.match(html, /Hay una persona que revisar/);
    assert.match(html, /Persona Sin Foto/);
    assert.match(html, /Hay 2 personas sin presentación/);
    const per = await fetch(`${base}/personas?filtro=presentacion`, { headers: { cookie } });
    assert.equal(per.status, 200);
    const phtml = await per.text();
    assert.match(phtml, /No consta presentación/);
    assert.match(phtml, /Se quedan todos los de ahora/); // Dani es última palabra
    const foto = await fetch(`${base}/foto/10`, { headers: { cookie } });
    assert.equal(foto.status, 200);
    assert.equal(foto.headers.get('content-type'), 'image/jpeg');
    // La foto sin sesión no sale.
    const sfoto = await fetch(`${base}/foto/10`);
    assert.equal(sfoto.status, 401);
    // Registro de accesos con el usuario.
    assert.ok(store.access.some(a => a.path === '/hoy' && String(a.userId) === DANI && a.status === 200));
  });
});

test('web: cuenta que no es admin no entra y no crea sesión', async () => {
  const store = new FakeStore();
  const worker = fakeWorker({ allow: true }); // Luca pasa verifyLogin pero checkAdmin solo admite Dani
  worker.verifyLogin = async () => ({ ok: true, user: { id: LUCA_TELEGRAM_ID, username: 'luca', name: 'Luca' }, allowed: true, reason: null });
  await withWeb({ store, worker }, async ({ base }) => {
    const r = await fetch(`${base}/auth/miniapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData: signInitData({ id: LUCA_TELEGRAM_ID, first_name: 'Luca' }) }),
    });
    assert.equal(r.status, 200);
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    const hoy = await fetch(`${base}/hoy`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(hoy.status, 303);
    assert.equal(hoy.headers.get('location'), '/entrada?negado=1');
    assert.ok(store.access.some(a => a.path === '/hoy' && a.status === 303));
    assert.ok([...store.sessions.values()].every(s => s.revoked_at));
  });
});

test('web: quien deja de ser admin deja de entrar (revalidación en cada petición)', async () => {
  const store = new FakeStore();
  let allowed = true;
  const worker = fakeWorker();
  worker.checkAdmin = async () => ({ ok: true, allowed });
  await withWeb({ store, worker }, async ({ base }) => {
    const { cookie } = await login(base);
    assert.equal((await fetch(`${base}/hoy`, { headers: { cookie } })).status, 200);
    allowed = false;
    const r = await fetch(`${base}/hoy`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('location'), '/entrada?negado=1');
    assert.ok([...store.sessions.values()].every(s => s.revoked_at));
  });
});

test('web: /auth/widget ya no existe (sin Login Widget)', async () => {
  const store = new FakeStore();
  const worker = fakeWorker();
  await withWeb({ store, worker }, async ({ base }) => {
    const r = await fetch(`${base}/auth/widget?id=${DANI_TELEGRAM_ID}&auth_date=${Math.floor(Date.now() / 1000)}&hash=00`, { redirect: 'manual' });
    assert.equal(r.status, 401);
    assert.equal(r.headers.get('set-cookie'), null);
    assert.deepEqual(worker.calls.filter(c => c[0] === 'verifyLogin'), []);
  });
});

test('web: línea base solo para última palabra y con CSRF', async () => {
  const store = new FakeStore();
  seedStore(store);
  await withWeb({ store }, async ({ base }) => {
    const { cookie } = await login(base);
    const html = await (await fetch(`${base}/personas?filtro=presentacion`, { headers: { cookie } })).text();
    const m = html.match(/name="csrf" value="([^"]+)"/);
    assert.ok(m, 'csrf en el formulario');
    const conf = await fetch(`${base}/personas/baseline`, { headers: { cookie } });
    assert.equal(conf.status, 200);
    assert.match(await conf.text(), /Hay 2 personas que no constan presentadas/);
    // Sin CSRF no hace nada.
    const no = await fetch(`${base}/personas/baseline`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'csrf=mal' });
    assert.equal(no.status, 403);
    assert.equal(store.exemptions.length, 0);
    // Con CSRF exime a los que no constan presentados.
    const ok = await fetch(`${base}/personas/baseline`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `csrf=${encodeURIComponent(m[1])}`, redirect: 'manual' });
    assert.equal(ok.status, 303);
    assert.deepEqual(store.exemptions.map(e => e.user_id).sort(), ['10', '12']);
    assert.ok(store.settings.get('presentacion_baseline'));
    assert.ok(store.audit.some(x => x.action === 'presentacion_baseline'));
    // La confirmación ya no se puede repetir.
    const done = await fetch(`${base}/personas/baseline`, { headers: { cookie } });
    assert.match(await done.text(), /Ya está hecho/);
    const again = await fetch(`${base}/personas/baseline`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `csrf=${encodeURIComponent(m[1])}`, redirect: 'manual' });
    assert.equal(again.status, 303);
    assert.equal(store.exemptions.length, 2);
    // Después de la línea base, presentación ya no cuenta a esos dos; el caso de foto sigue.
    const hoy = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(hoy, /Nadie nuevo sin presentación/);
    assert.match(hoy, /Hay una persona que revisar/); // la exención de presentación no borra el caso de foto
  });
});

test('web: logout revoca sesión y limpia cookie; CSRF obligatorio', async () => {
  const store = new FakeStore();
  await withWeb({ store }, async ({ base }) => {
    const { cookie } = await login(base);
    const html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1];
    assert.ok(csrf);
    const bad = await fetch(`${base}/logout`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'csrf=x' });
    assert.equal(bad.status, 403);
    const out = await fetch(`${base}/logout`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `csrf=${encodeURIComponent(csrf)}`, redirect: 'manual' });
    assert.equal(out.status, 303);
    assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
    assert.ok([...store.sessions.values()].every(s => s.revoked_at));
    const again = await fetch(`${base}/hoy`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(again.status, 303);
  });
});


test('web: el límite por IP es solo para lo anónimo; con sesión las fotos no se cortan', async () => {
  const store = new FakeStore();
  seedStore(store);
  await withWeb({ store }, async ({ base }) => {
    for (let i = 0; i < 61; i++) await fetch(`${base}/entrada`);
    const blocked = await fetch(`${base}/entrada`);
    assert.equal(blocked.status, 429);
    const { cookie } = await login(base);
    for (let i = 0; i < 35; i++) {
      const r = await fetch(`${base}/foto/10`, { headers: { cookie } });
      assert.equal(r.status, 200);
    }
  });
});

test('web: foto de alguien que no está en la lista del grupo no sale', async () => {
  const store = new FakeStore();
  seedStore(store);
  await withWeb({ store }, async ({ base }) => {
    const { cookie } = await login(base);
    assert.equal((await fetch(`${base}/foto/999`, { headers: { cookie } })).status, 404);
  });
});

test('web: Baneados busca por nombre y @usuario y enseña ficha con motivo o suposición', async () => {
  const store = new FakeStore();
  seedStore(store);
  store.bannedSnapshots = [
    { snapshot_at: '2027-01-01T06:00:00Z', chatId: '-1003365295248', userId: '501', username: 'spamero', displayName: 'Persona Uno', kickedById: '900', kickedByName: 'Admin Ejemplo', kickedAt: '2026-12-30T10:00:00Z' },
    { snapshot_at: '2027-01-01T06:00:00Z', chatId: '-1003672565710', userId: '502', username: 'otro', displayName: 'Persona Dos', kickedById: '900', kickedByName: 'Admin Ejemplo', kickedAt: '2026-12-29T09:00:00Z' },
    { snapshot_at: '2027-01-01T06:00:00Z', chatId: '-1003365295248', userId: '503', username: 'sinquien', displayName: 'Persona Tres', kickedById: null, kickedByName: null, kickedByUsername: null, kickedAt: null },
  ];
  store.actions = new Map([['502', [{ action: 'ban', at: '2026-12-29T09:00:00Z', confirmed: true, motivo: 'Publicidad de la competencia' }]]]);
  store.userMessages = [
    { userId: '501', conversation_id: 'tg_-1003365295248', sender_wa_id: 'tg_501', sender_name: 'Persona Uno', content: 'Venid a mi local', wa_timestamp: '2026-12-30T09:00:00Z', telegram_message_id: 777, topic_id: null },
    { userId: '501', conversation_id: 'tg_-1003365295248', sender_wa_id: 'tg_501', sender_name: 'Persona Uno', content: 'Mensaje en un tema', wa_timestamp: '2026-12-30T09:05:00Z', telegram_message_id: 778, topic_id: '906' },
  ];
  await withWeb({ store }, async ({ base }) => {
    const noSes = await fetch(`${base}/baneados`, { redirect: 'manual' });
    assert.equal(noSes.status, 303);
    const { cookie } = await login(base);
    const all = await (await fetch(`${base}/baneados`, { headers: { cookie } })).text();
    assert.match(all, /Baneados/);
    assert.match(all, /Persona Uno/);
    assert.match(all, /Persona Dos/);
    assert.match(all, /Lo echó Admin Ejemplo · 30 de diciembre/);
    assert.match(all, /Lo echó Admin Ejemplo · 30 de diciembre de 2026/);
    assert.match(all, /Lo echó Admin Ejemplo · 29 de diciembre de 2026/);
    assert.match(all, /No consta quién lo echó/);
    const byName = await (await fetch(`${base}/baneados?q=persona%20dos`, { headers: { cookie } })).text();
    assert.match(byName, /Persona Dos/);
    assert.doesNotMatch(byName, /Persona Uno/);
    const byUser = await (await fetch(`${base}/baneados?q=@spamero`, { headers: { cookie } })).text();
    assert.match(byUser, /Persona Uno/);
    assert.doesNotMatch(byUser, /Persona Dos/);
    const sinMotivo = await (await fetch(`${base}/baneados?ver=501&q=spamero`, { headers: { cookie } })).text();
    assert.match(sinMotivo, /Motivo no guardado/);
    assert.match(sinMotivo, /Suposición de la IA, no es un hecho/);
    assert.match(sinMotivo, /Admin Ejemplo/);
    assert.match(sinMotivo, /https:\/\/t\.me\/c\/3365295248\/777/);
    assert.match(sinMotivo, /https:\/\/t\.me\/c\/3365295248\/906\/778/);
    const conMotivo = await (await fetch(`${base}/baneados?ver=502`, { headers: { cookie } })).text();
    assert.match(conMotivo, /Publicidad de la competencia/);
    assert.doesNotMatch(conMotivo, /Suposición de la IA/);
    assert.match(conMotivo, /No tenemos mensajes suyos guardados/);
    // La foto de un baneado (aunque ya no esté en miembros) también se sirve.
    const fotoBaneado = await fetch(`${base}/foto/501`, { headers: { cookie } });
    assert.equal(fotoBaneado.status, 200);
    // Datos del usa la hora de la instantánea de baneados, no la de miembros.
    assert.match(all, /Datos del 1 de enero/);
  });
});

test('web: logo oficial y colores negros y rojos de la web de Sauvage', async () => {
  await withWeb({}, async ({ base }) => {
    const logo = await fetch(`${base}/estatico/logo-sauvage.png`);
    assert.equal(logo.status, 200);
    assert.equal(logo.headers.get('content-type'), 'image/png');
    const lb = Buffer.from(await logo.arrayBuffer());
    assert.equal(lb.subarray(1, 4).toString(), 'PNG');
    const fav = await fetch(`${base}/estatico/favicon.png`);
    assert.equal(fav.status, 200);
    assert.equal(fav.headers.get('content-type'), 'image/png');
    const entrada = await (await fetch(`${base}/entrada`)).text();
    assert.match(entrada, /<img class="grande logo" src="\/estatico\/logo-sauvage\.png" alt="Sauvage">/);
    assert.match(entrada, /<link rel="icon" type="image\/png" href="\/estatico\/favicon\.png">/);
    const tokens = await (await fetch(`${base}/estatico/tokens.css`)).text();
    assert.match(tokens, /--color-fondo: #09090A/);
    assert.match(tokens, /--color-papel: #171517/);
    assert.match(tokens, /--color-verde: #C0152F/);
    assert.match(tokens, /--color-acento: #F26B70/);
    // Letras en rem: escalan con el tamaño de texto del teléfono.
    assert.match(tokens, /--letra-texto: 1\.125rem/);
    assert.match(tokens, /--letra-menu: 0\.9375rem/);
    assert.doesNotMatch(tokens, /--letra-[a-z]+: \d+px/);
  });
});

test('S6: todas las páginas con sesión llevan noindex (cabecera y meta) y sin caché', async () => {
  await withWeb({}, async ({ base, store }) => {
    seedStore(store);
    store.bannedSnapshots = [
      { snapshot_at: '2027-01-01T06:00:00Z', chatId: '-1003365295248', userId: '501', username: 'spamero', displayName: 'Persona Uno', kickedById: '900', kickedByName: 'Admin Ejemplo', kickedAt: '2026-12-30T10:00:00Z' },
    ];
    const { cookie } = await login(base);
    assert.ok(cookie);
    for (const p of ['/hoy', '/personas', '/baneados', '/baneados?ver=501', '/decision/avisar?userId=10', '/decision/echar?userId=10', '/decision/dejar-volver?ver=501']) {
      const r = await fetch(`${base}${p}`, { headers: { cookie }, redirect: 'manual' });
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('x-robots-tag') || '', /noindex/, `${p} cabecera`);
      assert.match(r.headers.get('cache-control') || '', /no-store/, `${p} caché`);
      const t = await r.text();
      assert.match(t, /<meta name="robots" content="noindex/, `${p} meta`);
      // En las pantallas de confirmar no hay barra de pestañas; en las demás, sí.
      if (p.startsWith('/decision/')) {
        assert.doesNotMatch(t, /<nav class="menu/, `${p} sin barra`);
        assert.match(t, /class="app sin-menu"/, `${p} sin-menu`);
      } else {
        assert.match(t, /<nav class="menu/, `${p} con barra`);
      }
    }
    // Dentro de la Mini App, los enlaces a Telegram se abren con la función de Telegram.
    const js = await (await fetch(`${base}/estatico/app.js`)).text();
    assert.match(js, /openTelegramLink/);
    // El inicio de sesión de la Mini App solo ocurre en la Entrada (si no, en Hoy/Personas recargaría en bucle).
    assert.match(js, /tg\.initData && document\.getElementById\('entrada-error'\)/);
    // Dentro de Telegram se oculta «Salir» (volver a la Entrada entraría sola).
    assert.match(js, /classList\.add\('en-telegram'\)/);
    const appcss = await (await fetch(`${base}/estatico/app.css`)).text();
    assert.match(appcss, /body\.en-telegram \.cuenta form\{display:none\}/);
    assert.match(js, /href\^="https:\/\/t\.me\//);
  });
});
