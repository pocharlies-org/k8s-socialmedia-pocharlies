// Decisiones y presentaciones de Sauvage (INFRA-2497).
// Lógica pura, sin base de datos, copiada de la máquina de estados de
// sauvage-verificacion/src/estado.ts (INFRA-1756/1777) para leer exactamente
// igual lo que ya está guardado en `savage_actions`.
import { LUCA_TELEGRAM_ID, DANI_TELEGRAM_ID } from './verify-telegram.mjs';

export const VERIFIED_CHAT_ID = '-1003365295248';
export const OPEN_CHAT_ID = '-1003672565710';
export const PRESENTATION_TOPICS = { [VERIFIED_CHAT_ID]: '906', [OPEN_CHAT_ID]: '3' };

/** Id numérico de Telegram a partir de sender_wa_id (`tg_123` / `professional:tg_123`). */
export function telegramIdFromSender(sender) {
  const m = String(sender || '').match(/(?:^|:)tg_(\d+)$/);
  return m ? m[1] : null;
}

export function chatKindFromConversation(conversationId) {
  const s = String(conversationId || '');
  if (s.endsWith(VERIFIED_CHAT_ID)) return 'verified';
  if (s.endsWith(OPEN_CHAT_ID)) return 'open';
  return null;
}

function ultimoIndice(acts, p) {
  for (let i = acts.length - 1; i >= 0; i--) if (p(acts[i])) return i;
  return -1;
}

/** Igual que estadoCandidato() de sauvage-verificacion. */
export function estadoCandidato(acts) {
  const desde = ultimoIndice(acts, a => a.action === 'confirmado' && a.confirmed);
  const cola = acts.slice(desde + 1);
  const iCand = ultimoIndice(cola, a => a.action === 'candidato');
  if (iCand === -1) return 'sin';
  const iDec = ultimoIndice(cola.slice(iCand + 1), a => a.action === 'decision');
  if (iDec === -1) return 'pendiente';
  const iCierre = ultimoIndice(cola.slice(iCand + 1 + iDec + 1), a => a.action === 'pendiente' && a.motivo === 'cumplido');
  if (iCierre !== -1) return 'sin';
  return cola[iCand + 1 + iDec].confirmed ? 'confirmada' : 'rechazada';
}

/** Igual que anulacionManual() de sauvage-verificacion. */
export function anulacionManual(acts) {
  const idxBan = ultimoIndice(acts, a => a.action === 'ban');
  const trasElBan = p => ultimoIndice(acts, a => p(a) && (idxBan === -1 || Date.parse(a.at) >= Date.parse(acts[idxBan].at))) !== -1;
  const reingresoDelBot = trasElBan(a => a.action === 'unban' || a.action === 'add' || (a.action === 'confirmado' && a.confirmed));
  const duenoReadmitio = idxBan !== -1 && !reingresoDelBot;
  return trasElBan(a => a.action === 'cancelacion') || trasElBan(a => a.action === 'omitido' && a.motivo === 'anulacion_manual') || duenoReadmitio;
}

/**
 * Decisiones que se pueden leer de `savage_actions`:
 * - `se_queda`: el último candidato se cerró con decision=false, cancelación
 *   del dueño o anulación manual. Devuelve quién y cuándo.
 * - `expulsado`: hay un `ban` después de todo lo anterior.
 * - `pendiente`: candidato abierto sin decisión.
 * - `sin`: nada.
 */
export function photoDecision(acts) {
  const list = Array.isArray(acts) ? acts : [];
  const est = estadoCandidato(list);
  if (est === 'rechazada') {
    const i = ultimoIndice(list, x => x.action === 'decision');
    const a = i >= 0 ? list[i] : null;
    return { state: 'se_queda', actor: actorFromAction(a), at: a?.at || null, motivo: a?.motivo || null };
  }
  if (est === 'confirmada') return { state: 'expulsado', actor: null, at: null, motivo: null };
  const iBan = ultimoIndice(list, a => a.action === 'ban');
  const iCand = ultimoIndice(list, a => a.action === 'candidato');
  if (iBan !== -1 && iBan > iCand) {
    const cierre = ultimoIndice(list.slice(iBan + 1), a => a.action === 'cancelacion' || (a.action === 'omitido' && a.motivo === 'anulacion_manual'));
    if (cierre === -1) return { state: 'expulsado', actor: null, at: list[iBan].at, motivo: null };
    const a = list[iBan + 1 + cierre];
    return { state: 'se_queda', actor: actorFromAction(a), at: a.at, motivo: a.motivo || null };
  }
  if (anulacionManual(list)) {
    const i = ultimoIndice(list, a => a.action === 'cancelacion' || a.action === 'omitido' || a.action === 'decision');
    const a = i >= 0 ? list[i] : null;
    return { state: 'se_queda', actor: actorFromAction(a), at: a?.at || null, motivo: a?.motivo || null };
  }
  if (est === 'pendiente') return { state: 'pendiente', actor: null, at: null, motivo: null };
  return { state: 'sin', actor: null, at: null, motivo: null };
}

/** Nombre legible de quien decidió, desde el `motivo` de savage_actions. */
export function actorFromAction(a) {
  const raw = String(a?.motivo || '');
  const m = raw.toLowerCase();
  // El prefijo explícito manda: un admin llamado «Lucas» o «Daniela» no es Luca ni Dani.
  if (m.startsWith('se_queda:')) return raw.slice('se_queda:'.length).trim() || 'un admin';
  if (m.includes('dani')) return 'Dani';
  if (m.includes('luca')) return 'Luca';
  if (a?.action === 'cancelacion') return 'Dani';
  return m ? 'un admin' : null;
}

/** ¿Es admin de Telegram según la instantánea de miembros? */
export function isAdminMember(member) {
  return Boolean(member?.is_admin);
}

/**
 * Casos de foto para Hoy: último veredicto `sin_cara`, sigue en verificados,
 * no es admin/bot ni Luca y no tiene una decisión de "se queda" ni de
 * expulsión posterior. Devuelve también los "se queda" para la ficha/Personas.
 */
export function photoStatus({ members, latestVerdicts, actionsByUser, exemptionsSet = new Set() }) {
  const memberIds = new Set(members.keys());
  const cases = [];
  const stays = new Map();
  for (const [userId, v] of latestVerdicts) {
    if (String(v.verdict) !== 'sin_cara') continue;
    const m = members.get(userId);
    if (!memberIds.has(userId)) continue;
    if (!m || m.is_bot || m.is_admin) continue;
    if (Number(userId) === LUCA_TELEGRAM_ID) continue;
    if (exemptionsSet.has(userId)) continue;
    const d = photoDecision(actionsByUser.get(userId) || []);
    if (d.state === 'se_queda') {
      stays.set(userId, d);
      continue;
    }
    if (d.state === 'expulsado') continue;
    cases.push({ userId, verdict: v, decision: d });
  }
  cases.sort((a, b) => String(a.userId).localeCompare(String(b.userId)));
  return { cases, stays };
}

/** Personas sin presentación: miembros de verificados que no aparecen en los temas de presentación. */
export function missingPresentation({ members, presenters, exemptions = [] }) {
  const ex = new Set(exemptions.map(e => String(e.user_id)));
  const out = [];
  for (const [userId, m] of members) {
    if (!m || m.is_bot) continue;
    if (presenters.has(userId)) continue;
    out.push({ userId, member: m, exempt: ex.has(userId) });
  }
  return out;
}

/** ¿La última pasada es de hoy (hora de Madrid)? */
export function sameDayMadrid(a, b, tz = 'Europe/Madrid') {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  return fmt.format(a) === fmt.format(b);
}

export function formatDateTimeMadrid(value, tz = 'Europe/Madrid') {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const fmt = new Intl.DateTimeFormat('es-ES', {
    timeZone: tz,
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return fmt.format(d);
}

export function formatTimeMadrid(value, tz = 'Europe/Madrid') {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('es-ES', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}

export function formatDayMadrid(value, tz = 'Europe/Madrid') {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('es-ES', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long' }).format(d);
}

function yearInTz(d, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric' }).format(d);
}

export function formatDayMonthMadrid(value, tz = 'Europe/Madrid', nowDate = new Date()) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const sameYear = yearInTz(d, tz) === yearInTz(nowDate, tz);
  const opts = sameYear
    ? { timeZone: tz, day: 'numeric', month: 'long' }
    : { timeZone: tz, day: 'numeric', month: 'long', year: 'numeric' };
  return new Intl.DateTimeFormat('es-ES', opts).format(d);
}

export function formatDateTimeYearMadrid(value, tz = 'Europe/Madrid', nowDate = new Date()) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const sameYear = yearInTz(d, tz) === yearInTz(nowDate, tz);
  const opts = sameYear
    ? { timeZone: tz, day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false }
    : { timeZone: tz, day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false };
  return new Intl.DateTimeFormat('es-ES', opts).format(d);
}

export function isLastWordActor(telegramId) {
  const id = Number(telegramId);
  return id === LUCA_TELEGRAM_ID || id === DANI_TELEGRAM_ID;
}

// ---- Decisiones de la web (INFRA-2502, S4) ----

export const DECISION_ACTIONS = ['se_queda', 'avisar', 'echar', 'dejar_volver', 'que_siga_fuera', 'cambiar_se_queda'];
export const CASE_KINDS = ['foto', 'presentacion'];
export const BAN_KIND = 'baneo';
export const ECHAR_MOTIVES = [
  'Sin foto o no se le ve la cara',
  'No escribió su presentación',
  'Insultos',
  'Molesta a otras personas',
  'Publicidad',
  'Habla de otros locales',
  'Mensajes repetidos',
  'Otro motivo',
];

export function firstNameOf(name) {
  const s = String(name || '').trim();
  if (!s) return '';
  return s.split(/\s+/)[0].replace(/^@/, '');
}

/**
 * Texto por defecto de «Avisar». El admin lo ve antes de confirmar y puede
 * cambiarlo; se envía exactamente lo que confirma.
 */
export function defaultAvisoText({ name, kinds = [], reason = null, group = null } = {}) {
  const n = firstNameOf(name) || 'hola';
  const hasFoto = kinds.includes('foto');
  const hasPres = kinds.includes('presentacion');
  if (hasFoto && hasPres) {
    return `Hola, ${n}. En el grupo de verificados hace falta una foto de perfil en la que se te vea la cara, y que cada persona se presente al entrar. ¿Puedes poner la foto y escribir dos líneas sobre ti? Gracias.`;
  }
  if (hasFoto) {
    return `Hola, ${n}. En el grupo de verificados hace falta una foto de perfil en la que se te vea la cara. ¿Puedes poner una? Si necesitas ayuda, contesta aquí. Gracias.`;
  }
  if (hasPres) {
    return `Hola, ${n}. En el grupo de verificados cada persona se presenta al entrar. ¿Puedes escribir dos líneas sobre ti? Gracias.`;
  }
  const r = String(reason || 'hay que cuidar el grupo').trim();
  const g = String(group || 'el grupo').trim();
  return `Hola, ${n}. En ${g} hay una norma: ${r}. ¿Puedes tenerlo en cuenta? Gracias.`;
}

/** Cuenta eliminada de Telegram: no se le puede avisar por privado. */
export function isDeletedMember(member) {
  if (!member) return false;
  if (member.is_deleted || member.isDeleted || member.deleted) return true;
  const n = String(member.display_name || member.first_name || '').trim().toLowerCase();
  return n === 'deleted account' || n === 'cuenta eliminada';
}

export function decisionKinds(decision) {
  return Array.isArray(decision?.kinds) ? decision.kinds : [];
}

export function kindsOverlap(decision, kinds) {
  const dk = decisionKinds(decision);
  return dk.some(k => kinds.includes(k));
}

export function decisionCoversKinds(decision, kinds) {
  const dk = decisionKinds(decision);
  return kinds.length > 0 && kinds.every(k => dk.includes(k));
}

export function decisionsForKinds(decisions, kinds) {
  return (decisions || [])
    .filter(d => kindsOverlap(d, kinds))
    .slice()
    .sort((a, b) => {
      const ta = Date.parse(a.at) || 0;
      const tb = Date.parse(b.at) || 0;
      return ta - tb || Number(a.id || 0) - Number(b.id || 0);
    });
}

/**
 * Decisiones de casos (foto/presentación) posteriores al último «Dejar
 * volver» completo: quien volvió y se le echa o avisa otra vez por lo mismo
 * no arrastra la decisión anterior (ni candado, ni tarjeta oculta, ni
 * dedupe de 7 días). El histórico queda intacto en la auditoría.
 */
export function decisionsAfterLastReturn(decisions) {
  const list = (decisions || [])
    .slice()
    .sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0) || Number(a.id || 0) - Number(b.id || 0));
  let idx = -1;
  for (let i = 0; i < list.length; i++) {
    if (list[i].action === 'dejar_volver' && list[i].outcome === 'ok' && (Array.isArray(list[i].kinds) ? list[i].kinds : []).includes(BAN_KIND)) idx = i;
  }
  return idx === -1 ? list : list.slice(idx + 1);
}

function caseDecisionsFor(decisions, kinds) {
  const ks = Array.isArray(kinds) ? kinds : [];
  return ks.some(k => CASE_KINDS.includes(k)) ? decisionsAfterLastReturn(decisions) : decisions;
}

/** Última decisión (de cualquier acción) que toca estos motivos. */
export function latestRelevantDecision(decisions, kinds) {
  const list = decisionsForKinds(caseDecisionsFor(decisions, kinds), kinds).filter(d => d.outcome === 'ok' || d.outcome === 'partial');
  return list.length ? list[list.length - 1] : null;
}

/**
 * Una decisión de Luca o Dani solo la pueden cambiar ellos (cualquiera de los
 * dos). Devuelve el nombre de quien la tomó si el actor actual está bloqueado;
 * null si puede actuar.
 */
export function decisionLockedBy({ decisions = [], kinds = [], legacyActor = null, actorId } = {}) {
  if (isLastWordActor(actorId)) return null;
  const latest = latestRelevantDecision(decisions, kinds);
  if (latest) {
    // Un «Cambiar» deshace el «Se queda» anterior: no deja candado.
    if (latest.action === 'cambiar_se_queda') return null;
    if (isLastWordActor(latest.actor_id)) {
      return latest.actor_name || (Number(latest.actor_id) === LUCA_TELEGRAM_ID ? 'Luca' : 'Dani');
    }
    return null;
  }
  // Tras un «Dejar volver» confirmado, la última palabra heredada de savage_actions ya no bloquea.
  if (decisions.some(d => d.action === 'dejar_volver' && d.outcome === 'ok')) return null;
  if (kinds.includes('foto') && (legacyActor === 'Dani' || legacyActor === 'Luca')) return legacyActor;
  return null;
}

export function latestOkWarning(decisions, kinds) {
  const list = decisionsForKinds(caseDecisionsFor(decisions, kinds), kinds).filter(d => d.action === 'avisar' && d.outcome === 'ok');
  return list.length ? list[list.length - 1] : null;
}

/**
 * Estado de la tarjeta después de un aviso: se esconde hasta 7 días; luego
 * vuelve con «Se le avisó hace N días y sigue igual» (N = 7 a los 7 días).
 */
export function warningState({ decisions = [], kinds = [], now = new Date(), days = 7 } = {}) {
  const w = latestOkWarning(decisions, kinds);
  if (!w) return { hidden: false, warned: null };
  const t = Date.parse(w.at);
  if (!Number.isFinite(t)) return { hidden: false, warned: null };
  const elapsed = Math.max(0, now.getTime() - t);
  if (elapsed < days * 86400000) return { hidden: true, warned: null };
  return { hidden: false, warned: { at: w.at, days: Math.floor(elapsed / 86400000), actorName: w.actor_name || null } };
}

export function latestDecisionByAction(decisions, actions = []) {
  const list = (decisions || [])
    .filter(d => actions.includes(d.action) && (!d.outcome || d.outcome === 'ok' || d.outcome === 'partial'))
    .slice()
    .sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0) || Number(a.id || 0) - Number(b.id || 0));
  return list.length ? list[list.length - 1] : null;
}

/** Texto legible de una exención de presentación («se queda»). */
export function exemptionActorLabel(exemption, fallback = 'un admin') {
  const r = String(exemption?.reason || '');
  if (r.startsWith('se_queda:')) return r.slice('se_queda:'.length).trim() || fallback;
  return fallback;
}

/** Grupos en los que una decisión de moderación (echar / dejar volver) tuvo éxito. */
export function okChatsOf(decision) {
  const ok = new Set();
  for (const r of decision?.detail?.chats || []) if (r && r.ok) ok.add(String(r.chatId));
  if (decision?.outcome === 'ok' && Array.isArray(decision?.chat_ids)) {
    for (const c of decision.chat_ids) ok.add(String(c));
  }
  return ok;
}

/** ¿La entrada de la instantánea es una expulsión posterior a la decisión? */
export function kickedAfter(kickedAt, decisionAt) {
  const k = Date.parse(kickedAt);
  const d = Date.parse(decisionAt);
  return Number.isFinite(k) && Number.isFinite(d) && k > d;
}

/**
 * ¿Una decisión de «dejar volver» sigue valiendo para la instantánea actual?
 * No vale si la persona vuelve a estar expulsada con una fecha posterior.
 */
export function decisionStillCoversBan(decision, person) {
  if (!decision || decision.action !== 'dejar_volver') return false;
  if (decision.outcome !== 'ok' && decision.outcome !== 'partial') return false;
  const ok = okChatsOf(decision);
  const entries = Array.isArray(person?.entries) ? person.entries : [];
  if (!entries.length) return decision.outcome === 'ok';
  return entries.every(e => ok.has(String(e.chatId)) && !kickedAfter(e.kickedAt, decision.at));
}

/**
 * Grupos que siguen pendientes de quitar el bloqueo: los que no quedaron
 * resueltos en la última decisión o que se volvieron a expulsar después.
 */
export function pendingBanChats(prior, person) {
  const ok = okChatsOf(prior);
  const entries = Array.isArray(person?.entries) ? person.entries : [];
  const chats = entries.length ? entries.map(e => ({ chatId: String(e.chatId), kickedAt: e.kickedAt })) : (person?.chats || []).map(c => ({ chatId: String(c), kickedAt: null }));
  return chats.filter(e => !(ok.has(e.chatId) && !kickedAfter(e.kickedAt, prior?.at))).map(e => e.chatId);
}
