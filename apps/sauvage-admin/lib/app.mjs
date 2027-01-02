// CONTRACT: http.sauvage-admin.web.v1
// Servidor web de la administración de Sauvage (INFRA-2497 S1).
// Entrada con Telegram (Mini App), Hoy y Personas. Las fotos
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
  warningState,
  decisionLockedBy,
  latestDecisionByAction,
  latestRelevantDecision,
  defaultAvisoText,
  ECHAR_MOTIVES,
  BAN_KIND,
  CASE_KINDS,
  decisionCoversKinds,
  isDeletedMember,
  okChatsOf,
  decisionStillCoversBan,
  kickedAfter,
  kindsOverlap,
} from './decisions.mjs';
import * as views from './views.mjs';
import { yesterdayStr } from './problems.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, '..', 'public');
const STATIC = {
  'tokens.css': 'text/css; charset=utf-8',
  'componentes.css': 'text/css; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'atkinson.woff2': 'font/woff2',
  'logo-sauvage.png': 'image/png',
  'favicon.png': 'image/png',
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
      action: 'login_miniapp',
      detail: { ip: clientIp(req) },
    });
    return cookieHeader(token, cfg.sessionTtlHours * 3600);
  }

  function chatLabel(chatId) {
    if (String(chatId) === String(cfg.verifiedChatId)) return 'Verificados';
    if (String(chatId) === String(cfg.openChatId)) return 'Sauvage Club';
    return 'el grupo';
  }

  function cardReason(card) {
    const parts = [];
    if (card.noFace) parts.push('No se le ve la cara en la foto');
    if (card.noPres) parts.push('No consta presentación');
    return parts.join('; ') || 'Revisión pendiente';
  }

  function actorPayload(user) {
    return {
      actorId: user.id,
      actorName: user.displayName || user.username || String(user.id),
      actorUsername: user.username || null,
    };
  }

  async function loadProblemsData() {
    const day = yesterdayStr(now(), cfg.timezone);
    const dayLabel = formatDayMadrid(new Date(`${day}T12:00:00Z`), cfg.timezone);
    try {
      const d = await store.getProblemDay(day);
      return { day, dayLabel, run: d.run, findings: d.findings || [] };
    } catch (e) {
      log.error(`problemas de ${day} fallaron: ${e.message}`);
      return { day, dayLabel, run: null, findings: [], unavailable: true };
    }
  }

  async function loadPeopleData(actorId = null) {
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

    const byId = new Map();
    for (const c of casesOut) {
      byId.set(c.userId, {
        userId: c.userId,
        member: c.member,
        chatId: cfg.verifiedChatId,
        noFace: true,
        noPres: false,
        kinds: ['foto'],
        legacyActor: c.decision?.actor || null,
      });
    }
    if (baseline) {
      for (const m of newMissing) {
        const prev = byId.get(m.userId) || { userId: m.userId, member: m.member, chatId: cfg.verifiedChatId, noFace: false, noPres: false, kinds: [], legacyActor: null };
        prev.noPres = true;
        if (!prev.kinds.includes('presentacion')) prev.kinds.push('presentacion');
        byId.set(m.userId, prev);
      }
    }
    // Un «Echar» a medias tiene su tarjeta en Hoy hasta terminar el otro
    // grupo, aunque el ban del primero ya quite a la persona de photoStatus o
    // de la lista de miembros de Verificados.
    try {
      const echarDecs = await store.getDecisionsByAction(['echar', 'dejar_volver']);
      const latestEchar = new Map();
      const latestDejarOk = new Map();
      for (const d of echarDecs) {
        const id = String(d.target_user_id);
        if (d.action === 'echar') latestEchar.set(id, d);
        else if (d.action === 'dejar_volver' && d.outcome === 'ok') latestDejarOk.set(id, d);
      }
      for (const [id, d] of latestEchar) {
        if (d.outcome !== 'partial') continue;
        const dv = latestDejarOk.get(id);
        if (dv && Date.parse(dv.at) >= Date.parse(d.at)) continue;
        const ok = [...okChatsOf(d)].map(String);
        const requested = Array.isArray(d.chat_ids) && d.chat_ids.length
          ? d.chat_ids.map(String)
          : [...new Set((d.detail?.chats || []).map(r => String(r.chatId)))];
        const left = requested.filter(c => !ok.includes(c));
        if (!ok.length || !left.length) continue;
        const info = { ok, left };
        const prev = byId.get(id);
        if (prev) {
          prev.partialEchar = info;
        } else {
          const mem = members.get(id) || { display_name: d.detail?.targetName || null, username: d.detail?.targetUsername || null, is_bot: false, is_admin: false };
          const dk = Array.isArray(d.kinds) ? d.kinds : [];
          byId.set(id, {
            userId: id,
            member: mem,
            chatId: cfg.verifiedChatId,
            noFace: dk.includes('foto'),
            noPres: dk.includes('presentacion'),
            kinds: [...dk],
            legacyActor: null,
            partialEchar: info,
          });
        }
      }
    } catch {}
    const decisionIds = [...new Set([...members.keys(), ...byId.keys()].map(String))];
    const decisionsByUser = await store.getDecisionsFor(decisionIds);
    // El candado de última palabra se enseña en Personas, no en Hoy.
    const lockedByByUser = new Map();
    const seQuedaByUser = new Map();
    for (const [uid] of members) {
      const id = String(uid);
      const kinds = [];
      if (latestVerdicts.get(id)?.verdict === 'sin_cara') kinds.push('foto');
      if (!presenters.has(id)) kinds.push('presentacion');
      if (!kinds.length) continue;
      const ds = decisionsByUser.get(id) || [];
      const legacyActor = stays.get(id)?.actor || null;
      const lock = decisionLockedBy({ decisions: ds, kinds, legacyActor, actorId });
      if (lock) lockedByByUser.set(id, lock);
      const last = latestRelevantDecision(ds, kinds);
      if (last?.action === 'se_queda' && last.outcome === 'ok' && decisionCoversKinds(last, kinds)) {
        seQuedaByUser.set(id, { decisionId: last.id, kinds: Array.isArray(last.kinds) ? last.kinds : [] });
      }
    }
    const cards = [];
    for (const p of byId.values()) {
      const ds = decisionsByUser.get(String(p.userId)) || [];
      const last = latestRelevantDecision(ds, p.kinds);
      if (last && (last.outcome === 'ok' || last.outcome === 'partial')) {
        if (last.action === 'se_queda' && decisionCoversKinds(last, p.kinds)) continue;
        // Un «echar» parcial deja la tarjeta en Hoy para poder terminar el otro grupo.
        if (last.action === 'echar' && last.outcome === 'ok' && decisionCoversKinds(last, p.kinds)) continue;
      }
      const w = p.partialEchar ? { hidden: false, warned: null } : warningState({ decisions: ds, kinds: p.kinds, now: now() });
      if (w.hidden) continue;
      const lockedBy = decisionLockedBy({ decisions: ds, kinds: p.kinds, legacyActor: p.legacyActor, actorId });
      // Lo decidido por Luca o Dani no sale en Hoy para otro admin: lo ve en Personas.
      if (lockedBy) continue;
      cards.push({ ...p, warned: w.warned, lockedBy: null });
    }
    const fetchedAt = await store.getMembersFetchedAt();
    return {
      lastPasada,
      lastPasadaToday: lastPasada ? sameDayMadrid(new Date(lastPasada), now(), cfg.timezone) : false,
      members,
      lockedByByUser,
      seQuedaByUser,
      latestVerdicts,
      presenters,
      exemptions,
      baseline,
      missing,
      newMissing,
      missingCount,
      cases: casesOut,
      stays,
      cards,
      yesterday,
      yesterdayDay: formatDayMadrid(new Date(now().getTime() - 86400000), cfg.timezone),
      fetchedAt,
    };
  }

  async function hoyFlash(url, d, user) {
    const target = url.searchParams.get('id');
    const member = target ? d.members.get(target) : null;
    const hecho = url.searchParams.get('hecho');
    let ds = null;
    if (target && !member) {
      try {
        ds = (await store.getDecisionsFor([target])).get(String(target)) || [];
      } catch {}
    }
    const nameFromDecision = ds
      ? [...ds]
          .reverse()
          .map(x => x.detail?.targetName || (x.detail?.targetUsername ? '@' + x.detail.targetUsername : null))
          .find(Boolean)
      : null;
    const name = member ? (member.display_name || (member.username ? '@' + member.username : `Persona ${target}`)) : (nameFromDecision || 'la persona');
    const error = url.searchParams.get('error');
    const bloqueado = url.searchParams.get('bloqueado');
    if (bloqueado) return { kind: 'error', text: `Lo decidió ${bloqueado}. Solo Luca o Dani pueden cambiarlo.` };
    if (hecho === 'se_queda') {
      let change = null;
      if (target) {
        try {
          const list = ds || (await store.getDecisionsFor([target])).get(String(target)) || [];
          const sq = [...list].reverse().find(x => x.action === 'se_queda' && x.outcome === 'ok');
          const latest = sq ? latestRelevantDecision(list, sq.kinds || []) : null;
          if (sq && latest?.id === sq.id && !decisionLockedBy({ decisions: list, kinds: sq.kinds || [], actorId: user.id })) {
            change = { userId: target, kinds: Array.isArray(sq.kinds) ? sq.kinds : [] };
          }
        } catch {}
      }
      return { kind: 'ok', text: `Hecho. ${name} se queda. No volverá a salir por ese motivo.`, change };
    }
    if (hecho === 'cambiar_se_queda') return { kind: 'ok', text: `Hecho. ${name} vuelve a Hoy.` };
    if (hecho === 'avisar') return { kind: 'ok', text: `Has avisado a ${name}. Sigue en el grupo.` };
    if (hecho === 'echar') return { kind: 'ok', text: `Has echado a ${name}. Ya no está en el grupo.` };
    if (hecho === 'echar_parcial') {
      let text = `Has echado a ${name} de un grupo, pero no de todos. Prueba otra vez con el otro.`;
      if (target) {
        try {
          const list = ds || (await store.getDecisionsFor([target])).get(String(target)) || [];
          const prior = [...list].reverse().find(x => x.action === 'echar' && x.outcome === 'partial' && kindsOverlap(x, ['foto', 'presentacion']));
          if (prior) {
            const ok = okChatsOf(prior);
            const requested = Array.isArray(prior.chat_ids) && prior.chat_ids.length ? prior.chat_ids.map(String) : [...new Set([...(prior.detail?.chats || []).map(r => String(r.chatId))])];
            const left = requested.filter(c => !ok.has(String(c)));
            if (ok.size && left.length) text = `Ya no está en ${[...ok].map(chatLabel).join(' y ')}. Sigue en ${left.map(chatLabel).join(' y ')}.`;
          }
        } catch {}
      }
      return { kind: 'ok', text };
    }
    if (error === 'aviso') return { kind: 'error', text: 'No se le ha podido avisar.' };
    if (error === 'deleted') return { kind: 'error', text: 'Esa cuenta está eliminada: no se le puede avisar.' };
    if (error) return { kind: 'error', text: 'No se ha podido hacer. Prueba otra vez.' };
    return null;
  }

  function baneadosFlash(url, latestDecision = null) {
    const hecho = url.searchParams.get('hecho');
    const error = url.searchParams.get('error');
    const bloqueado = url.searchParams.get('bloqueado');
    if (bloqueado) return { kind: 'error', text: `Lo decidió ${bloqueado}. Solo Luca o Dani pueden cambiarlo.` };
    if (hecho === 'dejar_volver') return { kind: 'ok', text: 'Hecho. Ya puede volver. No se le ha avisado.' };
    if (hecho === 'dejar_volver_parcial') {
      const results = Array.isArray(latestDecision?.detail?.chats) ? latestDecision.detail.chats : [];
      const ok = results.filter(r => r?.ok).map(r => String(r.chatId));
      const left = results.filter(r => r && !r.ok).map(r => String(r.chatId));
      if (ok.length && left.length) {
        return { kind: 'ok', text: `Puede volver a ${ok.map(chatLabel).join(' y ')}. Sigue expulsado de ${left.map(chatLabel).join(' y ')}.` };
      }
      return { kind: 'ok', text: 'Se le ha quitado el bloqueo en un grupo, pero no en todos. Prueba otra vez con el otro.' };
    }
    if (hecho === 'que_siga_fuera') return { kind: 'ok', text: 'Hecho. Que siga fuera.' };
    if (error) return { kind: 'error', text: 'No se ha podido hacer. Prueba otra vez.' };
    return null;
  }

  async function findCard(actorId, userId) {
    const d = await loadPeopleData(actorId);
    return { d, card: d.cards.find(c => String(c.userId) === String(userId)) || null };
  }

  async function lastSuccessDecision(userId, actions) {
    try {
      const map = await store.getDecisionsFor([String(userId)]);
      const list = (map.get(String(userId)) || []).filter(
        d => (d.outcome === 'ok' || d.outcome === 'partial') && (!actions || actions.includes(d.action))
      );
      return list.length ? list[list.length - 1] : null;
    } catch {
      return null;
    }
  }

  async function targetFromUserId(userId) {
    if (!/^\d{1,20}$/.test(String(userId || ''))) return null;
    const members = await store.getMembers();
    const m = members.get(String(userId));
    if (!m) return null;
    return { name: m.display_name || (m.username ? '@' + m.username : `Persona ${userId}`), username: m.username || null };
  }

  function decisionLockedAnswer(r) {
    const err = String(r?.json?.error || '');
    if (r?.status === 403 && err.startsWith('locked_last_word:')) return err.slice('locked_last_word:'.length);
    return null;
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = safePath(req.url);
    if (!path) throw new HttpError(400, 'bad_path');
    const method = req.method || 'GET';
    let status = 500;
    let userId = null;
    let detail = null;
    // redirect() escribe 303 en la respuesta; el registro de accesos debe
    // apuntar el mismo estado real.
    const go = (res, location, extraHeaders = {}) => {
      status = 303;
      return redirect(res, location, extraHeaders);
    };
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
          return go(res, '/hoy');
        }
        if (a.denegado) {
          status = 403;
          const h = securityHeaders('text/html; charset=utf-8');
          h['Set-Cookie'] = clearCookie();
          return send(res, 403, h, views.entradaPage({ denied: true, botUsername: cfg.botUsername }));
        }
        status = 200;
        return send(
          res,
          200,
          securityHeaders('text/html; charset=utf-8'),
          views.entradaPage({ denied: url.searchParams.get('negado') === '1', botUsername: cfg.botUsername })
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
        if (path === '/' || path === '/hoy' || path === '/personas' || path === '/baneados' || (path.startsWith('/decision/') && method === 'GET')) {
          status = 303;
          return go(res, a.denegado ? '/entrada?negado=1' : '/entrada');
        }
        status = 401;
        return send(res, 401, securityHeaders('application/json'), JSON.stringify({ ok: false, error: 'unauthorized' }));
      }
      const user = a.user;
      userId = user.id;
      const csrf = csrfFor(a.session.token);

      if (path === '/' && method === 'GET') {
        status = 303;
        return go(res, '/hoy');
      }

      if (path === '/hoy' && method === 'GET') {
        const d = await loadPeopleData(user.id);
        const problems = await loadProblemsData();
        status = 200;
        const flash = await hoyFlash(url, d, user);
        return send(res, 200, securityHeaders('text/html; charset=utf-8'), views.hoyPage({ ...d, problems, user, csrf, flash }));
      }

      if (path === '/personas' && method === 'GET') {
        const d = await loadPeopleData(user.id);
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
          let person = people.find(p => p.userId === ver);
          let decMap0 = null;
          if (!person) {
            // Puede haber salido de la instantánea al quitarle el bloqueo: se sigue
            // enseñando la ficha con el resultado de la última decisión acertada.
            decMap0 = await store.getDecisionsFor([ver]);
            const prev = (decMap0.get(ver) || []).filter(d => Array.isArray(d.kinds) && d.kinds.includes(BAN_KIND));
            const last = latestDecisionByAction(prev, ['dejar_volver']);
            if (last && (last.outcome === 'ok' || last.outcome === 'partial')) {
              person = {
                userId: ver,
                displayName: last.detail?.targetName || null,
                username: last.detail?.targetUsername || null,
                chats: Array.isArray(last.chat_ids) ? last.chat_ids : [],
                entries: [],
              };
            } else {
              throw new HttpError(404, 'not_banned');
            }
          }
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
          const deduction = motivo ? null : await worker.deduceBanned(ver);
          const fetchedAt = await store.getMembersFetchedAt().catch(() => null);
          const decMap = decMap0 || await store.getDecisionsFor([ver]);
          const baneoDecisions = (decMap.get(ver) || []).filter(d => Array.isArray(d.kinds) && d.kinds.includes(BAN_KIND));
          let latestDecision = latestDecisionByAction(baneoDecisions, ['dejar_volver', 'que_siga_fuera']);
          // Si se volvió a echar después de «dejar volver», manda la expulsión:
          // la ficha vuelve a ofrecer los botones y no dice «Ya puede volver».
          if (latestDecision?.action === 'dejar_volver') {
            const entries = Array.isArray(person.entries) ? person.entries : [];
            const reBanned = entries.some(e => kickedAfter(e.kickedAt, latestDecision.at));
            if (reBanned) latestDecision = null;
            else if (latestDecision.outcome === 'ok' && !decisionStillCoversBan(latestDecision, person)) latestDecision = null;
          }
          const lockedBy = decisionLockedBy({ decisions: baneoDecisions, kinds: [BAN_KIND], actorId: user.id });
          const flash = baneadosFlash(url, latestDecision);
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
              latestDecision,
              lockedBy,
              flash,
            })
          );
        }
        const fetchedAt = await store.getBannedSnapshotAt().catch(() => null);
        status = 200;
        return send(res, 200, securityHeaders('text/html; charset=utf-8'), views.baneadosPage({ user, csrf, q, people, fetchedAt }));
      }

      // ---- Decisiones de admin (S4) ----
      if (path === '/decision/avisar' && method === 'GET') {
        const uid = String(url.searchParams.get('userId') || '');
        if (!/^\d{1,20}$/.test(uid)) throw new HttpError(400, 'bad_id');
        const { card } = await findCard(user.id, uid);
        if (!card) {
          if (await lastSuccessDecision(uid, ['avisar'])) return go(res, `/hoy?hecho=avisar&id=${encodeURIComponent(uid)}`);
          return go(res, '/hoy?error=no_card');
        }
        if (card.lockedBy) return go(res, `/hoy?bloqueado=${encodeURIComponent(card.lockedBy)}`);
        if (isDeletedMember(card.member)) return go(res, '/hoy?error=deleted');
        const target = await targetFromUserId(uid);
        const name = target?.name || `Persona ${uid}`;
        const text = defaultAvisoText({ name, kinds: card.kinds, reason: cardReason(card), group: chatLabel(card.chatId || cfg.verifiedChatId) });
        status = 200;
        return send(res, 200, securityHeaders('text/html; charset=utf-8'), views.decisionAvisoPage({ user, csrf, targetId: uid, name, kinds: card.kinds, text, back: '/hoy' }));
      }

      if (path === '/decision/avisar' && method === 'POST') {
        const form = await readForm(req);
        if (!safeEqual(String(form.get('csrf') || ''), csrf)) throw new HttpError(403, 'bad_csrf');
        const uid = String(form.get('userId') || '');
        if (!/^\d{1,20}$/.test(uid)) throw new HttpError(400, 'bad_id');
        const text = String(form.get('text') || '').trim();
        if (!text || text.length > 2000) throw new HttpError(400, 'bad_text');
        const { card } = await findCard(user.id, uid);
        if (!card) {
          if (await lastSuccessDecision(uid, ['avisar'])) return go(res, `/hoy?hecho=avisar&id=${encodeURIComponent(uid)}`);
          return go(res, '/hoy?error=no_card');
        }
        if (card.lockedBy) return go(res, `/hoy?bloqueado=${encodeURIComponent(card.lockedBy)}`);
        if (isDeletedMember(card.member)) return go(res, '/hoy?error=deleted');
        const target = await targetFromUserId(uid);
        let r;
        try {
          r = await worker.decide({ ...actorPayload(user), targetUserId: uid, targetName: target?.name || null, targetUsername: target?.username || null, action: 'avisar', kinds: card.kinds, text });
        } catch (e) {
          log.error(`worker avisar ${uid} falló: ${e.message}`);
          r = { status: 502, json: null };
        }
        const locked = decisionLockedAnswer(r);
        if (locked) return go(res, `/hoy?bloqueado=${encodeURIComponent(locked)}`);
        if (r.status === 200 && r.json?.outcome === 'ok') return go(res, `/hoy?hecho=avisar&id=${encodeURIComponent(uid)}`);
        return go(res, `/hoy?error=aviso&id=${encodeURIComponent(uid)}`);
      }

      if (path === '/decision/echar' && method === 'GET') {
        const uid = String(url.searchParams.get('userId') || '');
        if (!/^\d{1,20}$/.test(uid)) throw new HttpError(400, 'bad_id');
        const { card } = await findCard(user.id, uid);
        if (!card) {
          const prev = await lastSuccessDecision(uid, ['echar']);
          if (prev) return go(res, `/hoy?${prev.outcome === 'partial' ? 'hecho=echar_parcial' : 'hecho=echar'}&id=${encodeURIComponent(uid)}`);
          return go(res, '/hoy?error=no_card');
        }
        if (card.lockedBy) return go(res, `/hoy?bloqueado=${encodeURIComponent(card.lockedBy)}`);
        const target = await targetFromUserId(uid);
        const cm = card.member || {};
        const name = cm.display_name || cm.displayName || target?.name || (cm.username ? '@' + cm.username : `Persona ${uid}`);
        // Si un intento anterior de «los dos grupos» dejó uno pendiente, la
        // confirmación sale ya apuntando a ese grupo para poder terminarlo.
        let chatId = cfg.verifiedChatId;
        let bothGroups = false;
        try {
          const ds = (await store.getDecisionsFor([uid])).get(String(uid)) || [];
          const prior = [...ds].reverse().find(x => x.action === 'echar' && x.outcome === 'partial' && kindsOverlap(x, card.kinds));
          if (prior) {
            const ok = okChatsOf(prior);
            const requested = Array.isArray(prior.chat_ids) && prior.chat_ids.length ? prior.chat_ids.map(String) : [...new Set((prior.detail?.chats || []).map(r => String(r.chatId)))];
            const pending = requested.filter(c => !ok.has(String(c)));
            if (pending.length) {
              chatId = pending[0];
              bothGroups = pending.length > 1;
            }
          }
        } catch {}
        status = 200;
        return send(res, 200, securityHeaders('text/html; charset=utf-8'), views.decisionEcharPage({ user, csrf, targetId: uid, name, kinds: card.kinds, chatId, bothGroups, groupName: chatLabel(chatId), back: '/hoy' }));
      }

      if (path === '/decision/echar' && method === 'POST') {
        const form = await readForm(req);
        if (!safeEqual(String(form.get('csrf') || ''), csrf)) throw new HttpError(403, 'bad_csrf');
        const uid = String(form.get('userId') || '');
        const reason = String(form.get('reason') || '').trim();
        const chatId = String(form.get('chatId') || cfg.verifiedChatId);
        const bothGroups = String(form.get('bothGroups') || '') === '1';
        if (!/^\d{1,20}$/.test(uid)) throw new HttpError(400, 'bad_id');
        if (!ECHAR_MOTIVES.includes(reason)) throw new HttpError(400, 'bad_reason');
        if (![cfg.verifiedChatId, cfg.openChatId].includes(chatId)) throw new HttpError(400, 'bad_chat');
        const { card } = await findCard(user.id, uid);
        if (!card) {
          const prev = await lastSuccessDecision(uid, ['echar']);
          if (prev) return go(res, `/hoy?${prev.outcome === 'partial' ? 'hecho=echar_parcial' : 'hecho=echar'}&id=${encodeURIComponent(uid)}`);
          return go(res, '/hoy?error=no_card');
        }
        if (card.lockedBy) return go(res, `/hoy?bloqueado=${encodeURIComponent(card.lockedBy)}`);
        const target = await targetFromUserId(uid);
        const cm = card.member || {};
        const targetName = cm.display_name || cm.displayName || target?.name || null;
        const targetUsername = cm.username || target?.username || null;
        let r;
        try {
          r = await worker.decide({ ...actorPayload(user), targetUserId: uid, targetName, targetUsername, action: 'echar', kinds: card.kinds, reason, chatId, bothGroups });
        } catch (e) {
          log.error(`worker echar ${uid} falló: ${e.message}`);
          r = { status: 502, json: null };
        }
        const locked = decisionLockedAnswer(r);
        if (locked) return go(res, `/hoy?bloqueado=${encodeURIComponent(locked)}`);
        if (r.status === 200 && r.json?.outcome === 'ok') return go(res, `/hoy?hecho=echar&id=${encodeURIComponent(uid)}`);
        if (r.status === 200 && r.json?.outcome === 'partial') return go(res, `/hoy?hecho=echar_parcial&id=${encodeURIComponent(uid)}`);
        return go(res, `/hoy?error=echar&id=${encodeURIComponent(uid)}`);
      }

      if (path === '/decision/se-queda' && method === 'POST') {
        const form = await readForm(req);
        if (!safeEqual(String(form.get('csrf') || ''), csrf)) throw new HttpError(403, 'bad_csrf');
        const uid = String(form.get('userId') || '');
        if (!/^\d{1,20}$/.test(uid)) throw new HttpError(400, 'bad_id');
        const { card } = await findCard(user.id, uid);
        if (!card) {
          if (await lastSuccessDecision(uid, ['se_queda'])) return go(res, `/hoy?hecho=se_queda&id=${encodeURIComponent(uid)}`);
          return go(res, '/hoy?error=no_card');
        }
        if (card.lockedBy) return go(res, `/hoy?bloqueado=${encodeURIComponent(card.lockedBy)}`);
        const target = await targetFromUserId(uid);
        let r;
        try {
          r = await worker.decide({ ...actorPayload(user), targetUserId: uid, targetName: target?.name || null, targetUsername: target?.username || null, action: 'se_queda', kinds: card.kinds, reason: cardReason(card) });
        } catch (e) {
          log.error(`worker se-queda ${uid} falló: ${e.message}`);
          r = { status: 502, json: null };
        }
        const locked = decisionLockedAnswer(r);
        if (locked) return go(res, `/hoy?bloqueado=${encodeURIComponent(locked)}`);
        if (r.status === 200 && r.json?.ok) return go(res, `/hoy?hecho=se_queda&id=${encodeURIComponent(uid)}`);
        return go(res, `/hoy?error=se_queda&id=${encodeURIComponent(uid)}`);
      }

      // Cambiar un «Se queda»: solo con permiso (lo comprueba el worker);
      // devuelve la persona a Hoy y quita la excepción/exención.
      if (path === '/decision/cambiar-se-queda' && method === 'POST') {
        const form = await readForm(req);
        if (!safeEqual(String(form.get('csrf') || ''), csrf)) throw new HttpError(403, 'bad_csrf');
        const uid = String(form.get('userId') || '');
        if (!/^\d{1,20}$/.test(uid)) throw new HttpError(400, 'bad_id');
        const kinds = String(form.get('kinds') || '')
          .split(',')
          .map(s => s.trim())
          .filter(k => CASE_KINDS.includes(k));
        if (!kinds.length) throw new HttpError(400, 'bad_kinds');
        let r;
        try {
          r = await worker.decide({ ...actorPayload(user), targetUserId: uid, action: 'cambiar_se_queda', kinds, reason: 'cambiar se queda' });
        } catch (e) {
          log.error(`worker cambiar-se-queda ${uid} falló: ${e.message}`);
          r = { status: 502, json: null };
        }
        const locked = decisionLockedAnswer(r);
        if (locked) return go(res, `/hoy?bloqueado=${encodeURIComponent(locked)}`);
        if (r.status === 200 && r.json?.ok) return go(res, `/hoy?hecho=cambiar_se_queda&id=${encodeURIComponent(uid)}`);
        return go(res, `/hoy?error=cambiar_se_queda&id=${encodeURIComponent(uid)}`);
      }

      if (path === '/decision/dejar-volver' && method === 'GET') {
        const ver = String(url.searchParams.get('ver') || '');
        if (!/^\d{1,20}$/.test(ver)) throw new HttpError(400, 'bad_id');
        const people = await store.getBannedLatest();
        const person = people.find(p => String(p.userId) === ver);
        if (!person) {
          const prev = await lastSuccessDecision(ver, ['dejar_volver']);
          if (prev) return go(res, `/baneados?ver=${encodeURIComponent(ver)}&hecho=${prev.outcome === 'partial' ? 'dejar_volver_parcial' : 'dejar_volver'}`);
          throw new HttpError(404, 'not_banned');
        }
        const decMap = await store.getDecisionsFor([ver]);
        const baneoDecisions = (decMap.get(ver) || []).filter(d => Array.isArray(d.kinds) && d.kinds.includes(BAN_KIND));
        const lockedBy = decisionLockedBy({ decisions: baneoDecisions, kinds: [BAN_KIND], actorId: user.id });
        if (lockedBy) return go(res, `/baneados?ver=${encodeURIComponent(ver)}&bloqueado=${encodeURIComponent(lockedBy)}`);
        status = 200;
        return send(res, 200, securityHeaders('text/html; charset=utf-8'), views.decisionDejarVolverPage({ user, csrf, person, back: `/baneados?ver=${encodeURIComponent(ver)}` }));
      }

      if (path === '/decision/dejar-volver' && method === 'POST') {
        const form = await readForm(req);
        if (!safeEqual(String(form.get('csrf') || ''), csrf)) throw new HttpError(403, 'bad_csrf');
        const ver = String(form.get('ver') || '');
        if (!/^\d{1,20}$/.test(ver)) throw new HttpError(400, 'bad_id');
        const people = await store.getBannedLatest();
        const person = people.find(p => String(p.userId) === ver);
        if (!person) {
          const prev = await lastSuccessDecision(ver, ['dejar_volver']);
          if (prev) return go(res, `/baneados?ver=${encodeURIComponent(ver)}&hecho=${prev.outcome === 'partial' ? 'dejar_volver_parcial' : 'dejar_volver'}`);
          return go(res, `/baneados?ver=${encodeURIComponent(ver)}&error=dejar_volver`);
        }
        let r;
        try {
          r = await worker.decide({ ...actorPayload(user), targetUserId: ver, targetName: person.displayName || null, targetUsername: person.username || null, action: 'dejar_volver', kinds: [BAN_KIND], reason: 'dejar volver' });
        } catch (e) {
          log.error(`worker dejar-volver ${ver} falló: ${e.message}`);
          r = { status: 502, json: null };
        }
        const locked = decisionLockedAnswer(r);
        if (locked) return go(res, `/baneados?ver=${encodeURIComponent(ver)}&bloqueado=${encodeURIComponent(locked)}`);
        if (r.status === 200 && r.json?.outcome === 'ok') return go(res, `/baneados?ver=${encodeURIComponent(ver)}&hecho=dejar_volver`);
        if (r.status === 200 && r.json?.outcome === 'partial') return go(res, `/baneados?ver=${encodeURIComponent(ver)}&hecho=dejar_volver_parcial`);
        return go(res, `/baneados?ver=${encodeURIComponent(ver)}&error=dejar_volver`);
      }

      if (path === '/decision/que-siga-fuera' && method === 'POST') {
        const form = await readForm(req);
        if (!safeEqual(String(form.get('csrf') || ''), csrf)) throw new HttpError(403, 'bad_csrf');
        const uid = String(form.get('userId') || '');
        if (!/^\d{1,20}$/.test(uid)) throw new HttpError(400, 'bad_id');
        const people = await store.getBannedLatest();
        const person = people.find(p => String(p.userId) === uid);
        if (!person) return go(res, `/baneados?ver=${encodeURIComponent(uid)}&error=que_siga_fuera`);
        let r;
        try {
          r = await worker.decide({ ...actorPayload(user), targetUserId: uid, targetName: person.displayName || null, targetUsername: person.username || null, action: 'que_siga_fuera', kinds: [BAN_KIND], reason: 'que siga fuera' });
        } catch (e) {
          log.error(`worker que-siga-fuera ${uid} falló: ${e.message}`);
          r = { status: 502, json: null };
        }
        const locked = decisionLockedAnswer(r);
        if (locked) return go(res, `/baneados?ver=${encodeURIComponent(uid)}&bloqueado=${encodeURIComponent(locked)}`);
        if (r.status === 200 && r.json?.ok) return go(res, `/baneados?ver=${encodeURIComponent(uid)}&hecho=que_siga_fuera`);
        return go(res, `/baneados?ver=${encodeURIComponent(uid)}&error=que_siga_fuera`);
      }

      if (path === '/personas/baseline' && method === 'GET') {
        if (!isLastWordActor(user.id)) throw new HttpError(403, 'not_last_word');
        const d = await loadPeopleData(user.id);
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
        const d = await loadPeopleData(user.id);
        if (d.baseline) {
          // Ya está hecho: no se exime a los nuevos.
          status = 303;
          return go(res, '/personas/baseline');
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
        return go(res, `/personas?filtro=presentacion&hecho=${r.inserted}`);
      }

      if (path === '/logout' && method === 'POST') {
        const form = await readForm(req);
        if (!safeEqual(String(form.get('csrf') || ''), csrf)) throw new HttpError(403, 'bad_csrf');
        await store.revokeSession(a.session.idHash);
        await store.logAudit({ actorId: user.id, actorUsername: user.username, actorName: user.displayName, action: 'logout', detail: {} });
        status = 303;
        return go(res, '/entrada', { 'Set-Cookie': clearCookie() });
      }

      if (path.startsWith('/foto/') && method === 'GET') {
        const id = decodeURIComponent(path.slice('/foto/'.length));
        if (!/^\d{1,20}$/.test(id)) throw new HttpError(400, 'bad_id');
        // Solo fotos de personas de la lista del grupo verificado o de los
        // baneados de la última instantánea (la lista de Baneados también las pide).
        const members = await store.getMembers();
        if (!members.has(id) && !(await store.isBannedUser(id))) throw new HttpError(404, 'not_member');
        const photo = await worker.getPhoto(id).catch(e => {
          log.error(`foto ${id} falló: ${e.message}`);
          return { status: 502, body: null };
        });
        if (photo.status !== 200 || !photo.body) {
          const st = photo.status === 404 || photo.status === 403 ? photo.status : 502;
          status = st;
          return send(res, st, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' }, '');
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
