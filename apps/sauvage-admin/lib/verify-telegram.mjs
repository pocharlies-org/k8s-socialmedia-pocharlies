// Verificación de la entrada con Telegram (INFRA-2497) y quién puede entrar.
//
// - Mini App: initData llega como query string y se firma con la clave
//   HMAC-SHA256("WebAppData", token del bot) sobre las líneas ordenadas
//   "clave=valor" sin `hash` (documentación oficial de Telegram Mini Apps:
//   Validating data received via the Mini App).
// - Login Widget (ordenador): campos sueltos firmados con HMAC-SHA256 sobre
//   SHA256(token del bot) (documentación oficial del Login Widget).
// - Además del hash: `auth_date` reciente (un login viejo no vale).
//
// Quién entra: administradores del grupo verificado en vivo (getChatAdministrators)
// más Luca (670221471); y una lista de permitidos opcional (en producción solo
// Dani hasta que el operador la cambie).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const LUCA_TELEGRAM_ID = 670221471;
export const DANI_TELEGRAM_ID = 33285833;

const WIDGET_FIELDS = new Set([
  'id',
  'first_name',
  'last_name',
  'username',
  'photo_url',
  'auth_date',
  'hash',
]);

function hexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function fresh(authDate, nowMs, maxAgeSec, skewSec = 60) {
  if (!Number.isFinite(authDate)) return false;
  const nowSec = Math.floor(nowMs / 1000);
  if (authDate > nowSec + skewSec) return false;
  return nowSec - authDate <= maxAgeSec;
}

function cleanUser(raw) {
  const id = Number(raw.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const first = typeof raw.first_name === 'string' ? raw.first_name.trim() : '';
  const last = typeof raw.last_name === 'string' ? raw.last_name.trim() : '';
  const username = typeof raw.username === 'string' && raw.username.trim() ? raw.username.trim().replace(/^@/, '') : null;
  return { id, username, name: [first, last].filter(Boolean).join(' ') || (username ? '@' + username : String(id)) };
}

/** Comprueba los campos del Login Widget de Telegram. */
export function verifyWidget(fields, botToken, { nowMs = Date.now(), maxAgeSec = 600 } = {}) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return { ok: false, reason: 'malformed' };
  if (typeof botToken !== 'string' || !botToken) return { ok: false, reason: 'malformed' };
  for (const key of Object.keys(fields)) if (!WIDGET_FIELDS.has(key)) return { ok: false, reason: 'malformed' };
  const hash = fields.hash;
  const authDate = Number(fields.auth_date);
  const user = cleanUser(fields);
  if (typeof hash !== 'string' || !hash || !user || !Number.isFinite(authDate)) return { ok: false, reason: 'malformed' };
  const lines = Object.keys(fields)
    .filter(k => k !== 'hash' && fields[k] !== undefined && fields[k] !== null && String(fields[k]) !== '')
    .sort()
    .map(k => `${k}=${String(fields[k])}`);
  const secret = createHash('sha256').update(botToken).digest();
  const expected = createHmac('sha256', secret).update(lines.join('\n')).digest('hex');
  if (!hexEqual(expected, hash.toLowerCase())) return { ok: false, reason: 'invalid_signature' };
  if (!fresh(authDate, nowMs, maxAgeSec)) return { ok: false, reason: 'expired' };
  return { ok: true, user };
}

/** Comprueba el initData de una Mini App de Telegram. */
export function verifyInitData(initData, botToken, { nowMs = Date.now(), maxAgeSec = 3600, skewSec = 60 } = {}) {
  if (typeof initData !== 'string' || !initData || initData.length > 8192) return { ok: false, reason: 'malformed' };
  if (typeof botToken !== 'string' || !botToken) return { ok: false, reason: 'malformed' };
  let params;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const hash = params.get('hash');
  const authDate = Number(params.get('auth_date'));
  const rawUser = params.get('user');
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash) || !Number.isFinite(authDate) || !rawUser) return { ok: false, reason: 'malformed' };
  const lines = [...params.entries()]
    .filter(([k, v]) => k !== 'hash' && k !== 'signature' && v !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`);
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = createHmac('sha256', secret).update(lines.join('\n')).digest('hex');
  if (!hexEqual(expected, hash.toLowerCase())) return { ok: false, reason: 'invalid_signature' };
  let raw;
  try {
    raw = JSON.parse(rawUser);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const user = cleanUser(raw);
  if (!user) return { ok: false, reason: 'malformed' };
  if (!fresh(authDate, nowMs, maxAgeSec, skewSec)) return { ok: false, reason: 'expired' };
  return { ok: true, user };
}

/** Lista de permitidos desde el entorno (vacía = todos los que cumplen admins+Luca). */
export function parseAllowedIds(value) {
  return String(value || '')
    .split(',')
    .map(x => Number(x.trim()))
    .filter(x => Number.isSafeInteger(x) && x > 0);
}

/**
 * ¿Puede entrar esta persona ahora? Admins del grupo verificado (lista en vivo)
 * o Luca; y, si hay lista de permitidos, además tiene que estar en ella.
 */
export function isEntitled(userId, adminIds, allowedIds = []) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id <= 0) return { allowed: false, reason: 'malformed' };
  if (Array.isArray(allowedIds) && allowedIds.length > 0 && !allowedIds.includes(id)) {
    return { allowed: false, reason: 'not_allowed' };
  }
  const admins = adminIds instanceof Set ? adminIds : new Set((adminIds || []).map(Number));
  if (admins.has(id) || id === LUCA_TELEGRAM_ID) return { allowed: true, reason: null };
  return { allowed: false, reason: 'not_admin' };
}

/** Última palabra: solo Luca y Dani pueden cambiar decisiones de otros. */
export function hasLastWord(userId) {
  const id = Number(userId);
  return id === LUCA_TELEGRAM_ID || id === DANI_TELEGRAM_ID;
}
