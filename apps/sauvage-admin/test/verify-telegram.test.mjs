import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import {
  DANI_TELEGRAM_ID,
  LUCA_TELEGRAM_ID,
  hasLastWord,
  isEntitled,
  parseAllowedIds,
  verifyInitData,
  verifyWidget,
} from '../lib/verify-telegram.mjs';

const TOKEN = '123456:TEST-TOKEN-PRUEBA';
const NOW = 1_800_000_000_000;
const AUTH_DATE = Math.floor(NOW / 1000);

function signWidget(fields, token = TOKEN) {
  const lines = Object.keys(fields)
    .filter(k => k !== 'hash')
    .sort()
    .map(k => `${k}=${fields[k]}`)
    .join('\n');
  const secret = createHash('sha256').update(token).digest();
  return { ...fields, hash: createHmac('sha256', secret).update(lines).digest('hex') };
}

function signInitData(params, token = TOKEN) {
  const lines = [...params.entries()]
    .filter(([k, v]) => k !== 'hash' && k !== 'signature' && v !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = createHmac('sha256', secret).update(lines).digest('hex');
  const out = new URLSearchParams(params);
  out.set('hash', hash);
  return out.toString();
}

test('widget: firma correcta entra y devuelve el usuario', () => {
  const f = signWidget({ id: '33285833', first_name: 'Ana', last_name: 'Pérez', username: 'ana_p', auth_date: String(AUTH_DATE) });
  const r = verifyWidget(f, TOKEN, { nowMs: NOW });
  assert.equal(r.ok, true);
  assert.deepEqual(r.user, { id: 33285833, username: 'ana_p', name: 'Ana Pérez' });
});

test('widget: firma cambiada, token cambiado o viejo se rechazan', () => {
  const f = signWidget({ id: '33285833', first_name: 'Ana', auth_date: String(AUTH_DATE) });
  assert.equal(verifyWidget({ ...f, id: '999' }, TOKEN, { nowMs: NOW }).reason, 'invalid_signature');
  assert.equal(verifyWidget(f, 'otro:TOKEN', { nowMs: NOW }).reason, 'invalid_signature');
  assert.equal(verifyWidget(f, TOKEN, { nowMs: NOW + 601_000 }).reason, 'expired');
});

test('widget: campos de más o basura se rechazan', () => {
  const f = signWidget({ id: '1', first_name: 'A', auth_date: String(AUTH_DATE) });
  assert.equal(verifyWidget({ ...f, extra: 'x' }, TOKEN, { nowMs: NOW }).ok, false);
  assert.equal(verifyWidget(null, TOKEN, { nowMs: NOW }).ok, false);
  assert.equal(verifyWidget({ hash: f.hash, auth_date: f.auth_date, id: 'abc' }, TOKEN, { nowMs: NOW }).ok, false);
});

test('miniapp: initData firmado entra; manipulado o caducado no', () => {
  const params = new URLSearchParams({
    auth_date: String(AUTH_DATE),
    query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
    user: JSON.stringify({ id: 670221471, first_name: 'Luca', username: 'Lucato2025' }),
  });
  const initData = signInitData(params);
  const r = verifyInitData(initData, TOKEN, { nowMs: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.user.id, 670221471);
  assert.equal(r.user.username, 'Lucato2025');
  assert.equal(verifyInitData(initData + '&x=1', TOKEN, { nowMs: NOW }).reason, 'invalid_signature');
  assert.equal(verifyInitData(initData, TOKEN, { nowMs: NOW + 3601_000 }).reason, 'expired');
  assert.equal(verifyInitData('', TOKEN, { nowMs: NOW }).ok, false);
});

test('quién entra: admins en vivo, Luca siempre, y lista de permitidos manda', () => {
  const admins = new Set([DANI_TELEGRAM_ID, 1797068633]);
  assert.equal(isEntitled(DANI_TELEGRAM_ID, admins).allowed, true);
  assert.equal(isEntitled(1797068633, admins).allowed, true);
  assert.equal(isEntitled(LUCA_TELEGRAM_ID, admins).allowed, true);
  const r = isEntitled(555, admins);
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'not_admin');
  // Hasta nuevo aviso solo Dani: abrirlo es cambiar el valor de la lista.
  const onlyDani = parseAllowedIds(String(DANI_TELEGRAM_ID));
  assert.equal(isEntitled(DANI_TELEGRAM_ID, admins, onlyDani).allowed, true);
  assert.equal(isEntitled(LUCA_TELEGRAM_ID, admins, onlyDani).allowed, false);
  assert.equal(isEntitled(HAS_BAD, admins, onlyDani).reason, 'malformed');
  // Lista vacía = todos los admins + Luca.
  assert.deepEqual(parseAllowedIds(''), []);
  assert.equal(isEntitled(LUCA_TELEGRAM_ID, admins, []).allowed, true);
});

test('última palabra: solo Luca y Dani', () => {
  assert.equal(hasLastWord(LUCA_TELEGRAM_ID), true);
  assert.equal(hasLastWord(DANI_TELEGRAM_ID), true);
  assert.equal(hasLastWord(1797068633), false);
});

const HAS_BAD = 'no-es-un-id';
