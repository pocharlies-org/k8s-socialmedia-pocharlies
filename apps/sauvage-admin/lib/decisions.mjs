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
  const m = String(a?.motivo || '').toLowerCase();
  if (m.includes('dani')) return 'Dani';
  if (m.includes('luca')) return 'Luca';
  if (a?.action === 'cancelacion') return 'Dani';
  if (m.startsWith('se_queda:')) return a.motivo.slice('se_queda:'.length).trim() || 'un admin';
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
