// Servidor web de la administración de Sauvage (INFRA-2497 S1).
// Entrada con Telegram (Mini App y Login Widget), Hoy y Personas. Las fotos
// se piden al worker; la web nunca habla con los conectores.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError, readForm, readJson, redirect, safePath, send } from './http.mjs';
import {
  clientIp,
  csrfFor,
  parseCookies,
  randomToken,
  safeEqual,
  securityHeaders,
  sessionCookie,
  sha256Hex,
} from './security.mjs';
import {
  formatDayMadrid,
  missingPresentation,
  photoStatus,
  sameDayMadrid,
  isLastWordActor,
} from './decisions.mjs';
import * as views from './views.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, '..', 'public');
const STATIC = {
  'tokens.css': 'text/css; charset=utf-8',
  'componentes.css': 'text/css; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'atkinson.woff2': 'font/woff2',
};
const staticCache = new Map();
function readStatic(name) {
  if (!STATIC[name]) return null;
  if (!staticCache.has(name)) staticCache.set(name, readFileSync(join(publicDir, name)));
  return staticCache.get(name);
}

export function createWebHandler({ cfg, store, worker, now = () => new Date(), log = console }) {
  // Límite básico en memoria por IP para lo anónimo (entrada y login): un
  // cliente externo no puede inundar el registro ni forzar consultas a
  // Telegram. Con sesión válida no hay este límite (las fotos de una lista
  // larga lo agotarían enseguida).
  const buckets = new Map();
  function allowed(ip, scope = 'anon', limit = 120, windowMs = 60000) {
    if (!ip) return true;
    const key = `${scope}:${ip}`;
    const t = now().getTime();
    let b = buckets.get(key);
    if (!b || t - b.start >= windowMs) {
      b = { start: t, n: 0 };
      buckets.set(key, b);
      if (buckets.size > 5000) buckets.clear();
    }
    b.n++;
    return b.n <= limit;
  }

  async function logAccess(req, status, userId, detail) {
    const path = safePath(req.url) || '/';
    if (path.startsWith('/estatico/')) return;
    await store.logAccess({
      userId,
      method: req.method,
      path,
      status,
      ip: clientIp(req),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
      detail: detail || null,
    });
  }

  function cookieHeader(token, maxAge) {
    return sessionCookie(cfg.cookieName, token, { maxAge, secure: cfg.cookieSecure });
  }

  function clearCookie() {
    return sessionCookie(cfg.cookieName, '', { maxAge: 0, secure: cfg.cookieSecure });
  }

  async function getSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[cfg.cookieName];
    if (!token || token.length > 200) return null;
    const idHash = sha256Hex(token);
    const row = await store.getSession(idHash);
    if (!row) return null;
    return { token, idHash, row };
  }

  /** Sesión + revalidación de admin en vivo (el worker cachea ≤ 45 s). */
  async function auth(req) {
    const s = await getSession(req);
    if (!s) return { user: null, denegado: false };
    let check;
    try {
      check = await worker.checkAdmin(String(s.row.telegram_user_id));
    } catch (e) {
      log.error(`check-admin falló: ${e.message}`);
      return { user: null, denegado: false, unavailable: true };
    }
    if (!check.allowed) {
      await store.revokeSession(s.idHash);
      await store.logAudit({
        actorId: s.row.telegram_user_id,
        actorUsername: s.row.username,
        actorName: s.row.display_name,
        action: 'session_denied',
        detail: { reason: check.reason || 'not_allowed' },
      });
      return { user: null, denegado: true, revoke: true };
    }
    await store.touchSession(s.idHash).catch(() => {});
    return {
      user: {
        id: String(s.row.telegram_user_id),
        username: s.row.username,
        displayName: s.row.display_name,
        member: { display_name: s.row.display_name, username: s.row.username },
        authDate: check.authDate || null,
      },
      session: s,
      denegado: false,
    };
  }

  async function createSessionAndCookie(res, user, method, req) {
    const token = randomToken(32);
    const idHash = sha256Hex(token);
    await store.createSession({
      idHash,
      userId: user.id,
      username: user.username || null,
      displayName: user.name || null,
      method,
      ip: clientIp(req),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
      ttlHours: cfg.sessionTtlHours,
    });
    await store.logAudit({
      actorId: user.id,
      actorUsername: user.username || null,
      actorName: user.name || null,
      action: method === 'miniapp' ? 'login_miniapp' : 'login_widget',
      detail: { ip: clientIp(req) },
    });
    return cookieHeader(token, cfg.sessionTtlHours * 3600);
  }

  async function loadPeopleData() {
    const [lastPasada, members, latestVerdicts, presenters, exemptions, baselineRow, yesterday] = await Promise.all([
      store.getLastPasada(),
      store.getMembers(),
      store.getLatestVerdicts(),
      store.getPresenters(),
      store.getExemptions('presentacion'),
      store.getSetting('presentacion_baseline'),
      store.getYesterdayCounts(),
    ]);
    const baseline = baselineRow?.value || null;
    const missing = missingPresentation({ members, presenters, exemptions });
    const newMissing = missing.filter(m => !m.exempt).map(m => ({ userId: m.userId, member: m.member }));
    const verdictPeople = [...latestVerdicts.entries()].filter(([, v]) => v.verdict === 'sin_cara').map(([id]) => id);
    const actionsByUser = await store.getActionsFor(verdictPeople);
    const { cases, stays } = photoStatus({ members, latestVerdicts, actionsByUser });
    const casesOut = cases.map(c => ({ ...c, member: members.get(c.userId) || null }));
    const missingCount = baseline ? newMissing.length : missing.length;
    const fetchedAt = await store.getMembersFetchedAt();
    return {
      lastPasada,
      lastPasadaToday: lastPasada ? sameDayMadrid(new Date(lastPasada), now(), cfg.timezone) : false,
      members,
      latestVerdicts,
      presenters,
      exemptions,
      baseline,
      missing,
      newMissing,
      missingCount,
      cases: casesOut,
      stays,
      yesterday,
      yesterdayDay: formatDayMadrid(new Date(now().getTime() - 86400000), cfg.timezone),
      fetchedAt,
    };
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = safePath(req.url);
    if (!path) throw new HttpError(400, 'bad_path');
    const method = req.method || 'GET';
    let status = 500;
    let userId = null;
    let detail = null;
    try {
      // ---- Público mínimo ----
      const ipNow = clientIp(req);
      if (path === '/health') {
        status = 200;
        return send(res, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, JSON.stringify({ ok: true }));
      }
      if (path === '/robots.txt') {
        status = 200;
        return send(res, 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600', 'X-Robots-Tag': 'noindex, nofollow' }, 'User-agent: *\nDisallow: /\n');
      }
      if (path.startsWith('/estatico/') && method === 'GET') {
        const name = path.slice('/estatico/'.length);
        const buf = readStatic(name);
        if (!buf) throw new HttpError(404, 'not_found');
        status = 200;
        return send(res, 200, { 'Content-Type': STATIC[name], 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow' }, buf);
      }

      // ---- Entrada ----
      if (path === '/entrada' && method === 'GET') {
        if (!allowed(ipNow, 'entrada', 60)) {
          status = 429;
          return send(res, 429, securityHeaders('text/html; charset=utf-8'), views.errorPage({ message: 'Demasiadas peticiones. Prueba en un minuto.', hint: '', back: false }));
        }
        const a = await auth(req);
        if (a.unavailable) {
          status = 503;
          return send(res, 503, securityHeaders('text/html; charset=utf-8'), views.errorPage({ message: 'No se ha podido comprobar tu cuenta. Prueba otra vez.' }));
        }
        if (a.user) {
          status = 303;
          return redirect(res, '/hoy');
        }
        if (a.denegado) {
          status = 403;
          const h = securityHeaders('text/html; charset=utf-8');
          h['Set-Cookie'] = clearCookie();
          return send(res, 403, h, views.entradaPage({ denied: true, botUsername: cfg.botUsername, miniAppName: cfg.miniAppName }));
        }
        status = 200;
        return send(
          res,
          200,
          securityHeaders('text/html; charset=utf-8'),
          views.entradaPage({ denied: url.searchParams.get('negado') === '1', widgetError: url.searchParams.get('error') === '1', botUsername: cfg.botUsername, miniAppName: cfg.miniAppName })
        );
      }

      if (path === '/auth/miniapp' && method === 'POST') {
        if (!allowed(ipNow, 'miniapp', 30)) {
          status = 429;
          return send(res, 429, securityHeaders('application/json'), JSON.stringify({ ok: false, error: 'too_many_requests' }));
        }
        const body = await readJson(req);
        const initData = typeof body.initData === 'string' ? body.initData : '';
        let result;
        try {
          result = await worker.verifyLogin({ method: 'miniapp', initData });
        } catch (e) {
          log.error(`verify miniapp falló: ${e.message}`);
          status = 503;
          return send(res, 503, securityHeaders('application/json'), JSON.stringify({ ok: false, error: 'unavailable' }));
        }
        if (!result.ok || !result.user) {
          status = 401;
          return send(res, 401, securityHeaders('application/json'), JSON.stringify({ ok: false, error: result.reason || 'invalid' }));
        }
        userId = result.user.id;
        if (!result.allowed) {
          await store.logAudit({ actorId: userId, actorUsername: result.user.username, actorName: result.user.name, action: 'login_denied', detail: { method: 'miniapp', reason: result.reason } });
          status = 403;
          detail = `login_denied:${result.reason || ''}`;
          return send(res, 403, securityHeaders('application/json'), JSON.stringify({ ok: false, error: 'not_allowed' }));
        }
        const cookie = await createSessionAndCookie(res, result.user, 'miniapp', req);
        status = 200;
        const h = securityHeaders('application/json');
        h['Set-Cookie'] = cookie;
        detail = 'login:miniapp';
        return send(res, 200, h, JSON.stringify({ ok: true, redirect: '/hoy' }));
      }

      if (path === '/auth/widget' && (method === 'GET' || method === 'POST')) {
        if (!allowed(ipNow, 'widget', 30)) {
          status = 429;
          return method === 'GET' ? redirect(res, '/entrada?error=1') : send(res, 429, securityHeaders('application/json'), JSON.stringify({ ok: false, error: 'too_many_requests' }));
        }
        let fields;
        if (method === 'GET') {
          fields = Object.fromEntries(url.searchParams.entries());
        } else {
          const ct = String(req.headers['content-type'] || '');
          if (ct.includes('application/x-www-form-urlencoded')) {
            fields = Object.fromEntries((await readForm(req)).entries());
          } else {
            fields = await readJson(req);
          }
        }
        let result;
        try {
          result = await worker.verifyLogin({ method: 'widget', fields });
        } catch (e) {
          log.error(`verify widget falló: ${e.message}`);
          status = 503;
          return method === 'GET' ? redirect(res, '/entrada?error=1') : send(res, 503, securityHeaders('application/json'), JSON.stringify({ ok: false, error: 'unavailable' }));
        }
        if (!result.ok || !result.user) {
          status = 401;
          if (method === 'GET') return redirect(res, '/entrada?error=1');
          return send(res, 401, securityHeaders('application/json'), JSON.stringify({ ok: false, error: result.reason || 'invalid' }));
        }
        userId = result.user.id;
        if (!result.allowed) {
          await store.logAudit({ actorId: userId, actorUsername: result.user.username, actorName: result.user.name, action: 'login_denied', detail: { method: 'widget', reason: result.reason } });
          status = 403;
          if (method === 'GET') return redirect(res, '/entrada?negado=1');
          return send(res, 403, securityHeaders('application/json'), JSON.stringify({ ok: false, error: 'not_allowed' }));
        }
        const cookie = await createSessionAndCookie(res, result.user, 'widget', req);
        status = method === 'GET' ? 303 : 200;
        detail = 'login:widget';
        const h = securityHeaders('application/json');
        h['Set-Cookie'] = cookie;
        if (method === 'GET') return redirect(res, '/hoy', { 'Set-Cookie': cookie });
        return send(res, 200, h, JSON.stringify({ ok: true, redirect: '/hoy' }));
      }

      // ---- Todo lo demás exige sesión ----
      // Sin cookie de sesión, límite antes de tocar la base de datos.
      if (!parseCookies(req.headers.cookie)[cfg.cookieName] && !allowed(ipNow, 'anon', 120)) {
        status = 429;
        return send(res, 429, securityHeaders('text/html; charset=utf-8'), views.errorPage({ message: 'Demasiadas peticiones. Prueba en un minuto.', hint: '', back: false }));
      }
      const a = await auth(req);
      if (a.unavailable) {
        status = 503;
        return send(res, 503, securityHeaders('text/html; charset=utf-8'), views.errorPage({ message: 'No se ha podido comprobar tu cuenta. Prueba otra vez.' }));
      }
      if (!a.user) {
        if (path === '/' || path === '/hoy' || path === '/personas' || path === '/baneados') {
          status = 303;
          return redirect(res, a.denegado ? '/entrada?negado=1' : '/entrada');
        }
        status = 401;
        return send(res, 401, securityHeaders('application/json'), JSON.stringify({ ok: false, error: 'unauthorized' }));
      }
      const user = a.user;
      userId = user.id;
      const csrf = csrfFor(a.session.token);

      if (path === '/' && method === 'GET') {
        status = 303;
        return redirect(res, '/hoy');
      }

      if (path === '/hoy' && method === 'GET') {
        const d = await loadPeopleData();
        status = 200;
        return send(res, 200, securityHeaders('text/html; charset=utf-8'), views.hoyPage({ ...d, user, csrf }));
      }

      if (path === '/personas' && method === 'GET') {
        const d = await loadPeopleData();
        const filtro = url.searchParams.get('filtro') || 'todos';
        status = 200;
        return send(
          res,
          200,
          securityHeaders('text/html; charset=utf-8'),
          views.personasPage({
            ...d,
            user,
            csrf,
            filtro,
            flash: Number(url.searchParams.get('hecho') || 0),
            canBaseline: isLastWordActor(user.id),
            baselineBy: d.baseline?.by_name || null,
          })
        );
      }

      if (path === '/baneados' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const ver = url.searchParams.get('ver');
        const people = await store.getBannedLatest();
        if (ver) {
          if (!/^\d{1,20}$/.test(ver)) throw new HttpError(400, 'bad_id');
          const person = people.find(p => p.userId === ver);
          if (!person) throw new HttpError(404, 'not_banned');
          const [actions, mod, messages] = await Promise.all([
            store.getActionsFor([ver]),
            store.getModerationFor([ver]),
            store.getLastMessagesForUser(ver, 10),
          ]);
          const acts = actions.get(ver) || [];
          const bans = acts.filter(a => a.action === 'ban');
          const lastBan = bans.length ? bans[bans.length - 1] : null;
          let motivo = lastBan?.motivo || null;
          if (!motivo) {
            const mods = mod.filter(m => /^(ban|kick|expuls)/i.test(String(m.action || '')) && m.reason);
            if (mods.length) motivo = mods[mods.length - 1].reason;
          }
          if (!motivo) {
            const anyMotivo = [...acts].reverse().find(a => a.motivo);
            if (anyMotivo) motivo = anyMotivo.motivo;
          }
          const deduction = motivo ? null : await worker.deduceBanned(ver);
          const fetchedAt = await store.getMembersFetchedAt().catch(() => null);
          status = 200;
          return send(
            res,
            200,
            securityHeaders('text/html; charset=utf-8'),
            views.baneadoDetailPage({
              user,
              csrf,
              person,
              motivo,
              kickedBy: null,
              kickedAt: null,
              chats: person.chats,
              messages: messages.map(m => ({ ...m, wa_timestamp: m.wa_timestamp ? new Date(m.wa_timestamp).toISOString() : null })),
              deduction,
              backQ: q,
            })
          );
        }
        const fetchedAt = await store.getMembersFetchedAt().catch(() => null);
        status = 200;
        return send(res, 200, securityHeaders('text/html; charset=utf-8'), views.baneadosPage({ user, csrf, q, people, fetchedAt }));
      }

      if (path === '/personas/baseline' && method === 'GET') {
        if (!isLastWordActor(user.id)) throw new HttpError(403, 'not_last_word');
        const d = await loadPeopleData();
        status = 200;
        const html = d.baseline
          ? views.baselineDonePage({ user, csrf, baseline: d.baseline })
          : views.baselineConfirmPage({ user, csrf, count: d.missing.length });
        return send(res, 200, securityHeaders('text/html; charset=utf-8'), html);
      }

      if (path === '/personas/baseline' && method === 'POST') {
        const form = await readForm(req);
        if (!safeEqual(String(form.get('csrf') || ''), csrf)) throw new HttpError(403, 'bad_csrf');
        if (!isLastWordActor(user.id)) throw new HttpError(403, 'not_last_word');
        const d = await loadPeopleData();
        if (d.baseline) {
          // Ya está hecho: no se exime a los nuevos.
          status = 303;
          return redirect(res, '/personas/baseline');
        }
        const memberIds = d.missing.map(m => m.userId);
        const r = await store.setPresentationBaseline({
          memberIds,
          actorId: user.id,
          actorUsername: user.username || null,
          actorName: user.displayName || user.username || String(user.id),
        });
        detail = `baseline:${r.inserted}`;
        status = 303;
        return redirect(res, `/personas?filtro=presentacion&hecho=${r.inserted}`);
      }

      if (path === '/logout' && method === 'POST') {
        const form = await readForm(req);
        if (!safeEqual(String(form.get('csrf') || ''), csrf)) throw new HttpError(403, 'bad_csrf');
        await store.revokeSession(a.session.idHash);
        await store.logAudit({ actorId: user.id, actorUsername: user.username, actorName: user.displayName, action: 'logout', detail: {} });
        status = 303;
        return redirect(res, '/entrada', { 'Set-Cookie': clearCookie() });
      }

      if (path.startsWith('/foto/') && method === 'GET') {
        const id = decodeURIComponent(path.slice('/foto/'.length));
        if (!/^\d{1,20}$/.test(id)) throw new HttpError(400, 'bad_id');
        // Solo fotos de personas de la lista del grupo verificado.
        const members = await store.getMembers();
        if (!members.has(id)) throw new HttpError(404, 'not_member');
        const photo = await worker.getPhoto(id).catch(e => {
          log.error(`foto ${id} falló: ${e.message}`);
          return { status: 502, body: null };
        });
        if (photo.status !== 200 || !photo.body) {
          status = 404;
          return send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' }, '');
        }
        const ct = ['image/jpeg', 'image/png', 'image/webp'].includes(photo.contentType) ? photo.contentType : 'application/octet-stream';
        if (ct === 'application/octet-stream') {
          status = 404;
          return send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, '');
        }
        status = 200;
        return send(
          res,
          200,
          {
            'Content-Type': ct,
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Robots-Tag': 'noindex, nofollow',
            'Content-Security-Policy': "default-src 'none'; sandbox",
          },
          photo.body
        );
      }

      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError) {
        status = e.status;
        if (status === 404) return send(res, 404, securityHeaders('text/plain; charset=utf-8'), 'No existe.');
        if (status === 403) {
          return send(res, 403, securityHeaders('text/html; charset=utf-8'), views.errorPage({ message: 'No puedes hacer eso.', hint: '', status }));
        }
        return send(res, status, securityHeaders('text/plain; charset=utf-8'), 'Error.');
      }
      log.error(`error web: ${e.message}`);
      status = 500;
      return send(res, 500, securityHeaders('text/html; charset=utf-8'), views.errorPage({ message: 'Algo ha fallado. Prueba otra vez.', status: 500 }));
    } finally {
      logAccess(req, status, userId, detail).catch(() => {});
    }
  }

  return handle;
}
