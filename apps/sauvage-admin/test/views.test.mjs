import test from 'node:test';
import assert from 'node:assert/strict';
import { hoyPage, personasPage, baselineConfirmPage, entradaPage } from '../lib/views.mjs';

const user = { id: '33285833', username: 'dani', displayName: 'Dani', member: { display_name: 'Dani', username: 'dani' } };
const now = new Date('2027-01-01T09:00:00Z');

function baseData(extra = {}) {
  return {
    user,
    csrf: 'csrf-token',
    lastPasada: new Date('2027-01-01T07:00:00Z'),
    lastPasadaToday: true,
    cases: [],
    stays: new Map(),
    missingCount: 0,
    baseline: null,
    newMissing: [],
    yesterday: { verified: 2, open: 5, total: 7 },
    yesterdayDay: 'jueves, 31 de diciembre',
    ...extra,
  };
}

test('Hoy: sin repaso hoy sale aviso ámbar del fallo y el día de los datos', () => {
  const html = hoyPage(baseData({ lastPasada: new Date('2026-12-31T07:00:00Z'), lastPasadaToday: false }));
  assert.match(html, /La revisión de fotos de hoy ha fallado o no se ha hecho/);
  assert.match(html, /Ves los datos del 31 de diciembre/);
  assert.match(html, /Último repaso: 31 de diciembre/);
  assert.match(html, /name="robots" content="noindex/);
});

test('Hoy: sin nada que decidir lo dice y enseña el resumen de ayer', () => {
  const html = hoyPage(baseData());
  assert.match(html, /Hoy no hay nada que revisar/);
  assert.match(html, /Resumen de ayer/);
  assert.match(html, /Ayer se escribieron 2 mensajes/);
  assert.match(html, /Ayer se escribieron 5 mensajes/);
});

test('Hoy: las tarjetas escapan nombres y enlazan a Personas; línea de presentación', () => {
  const evil = { display_name: '<script>alert(1)</script>', username: null };
  const html = hoyPage(
    baseData({
      cases: [{ userId: '42', member: evil, verdict: { verdict: 'sin_cara' } }],
      missingCount: 234,
    })
  );
  assert.match(html, /Hay una persona que revisar/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /\/foto\/42/);
  assert.match(html, /No se le ve la cara en la foto/);
  assert.match(html, /href="\/personas\?filtro=todos#p-42"/);
  assert.match(html, /234 personas sin presentación/);
  assert.match(html, /href="\/personas\?filtro=presentacion"/);
});

test('Hoy tras la línea base: solo los nuevos sin presentación salen como tarjeta', () => {
  const html = hoyPage(
    baseData({
      baseline: { at: '2027-01-01T08:00:00Z', by: 33285833, by_name: 'Dani', count: 234 },
      newMissing: [{ userId: '77', member: { display_name: 'Nueva Persona' } }],
      missingCount: 1,
    })
  );
  assert.match(html, /No consta presentación\./);
  assert.match(html, /Nueva Persona/);
  assert.match(html, /Hay una persona sin presentación/);
});

test('Personas: filtros, no consta presentación y «Se queda»', () => {
  const members = new Map([
    ['1', { user_id: '1', display_name: 'Ana', is_bot: false }],
    ['2', { user_id: '2', display_name: 'Beto', is_bot: false }],
    ['3', { user_id: '3', display_name: 'Carla', is_bot: false }],
  ]);
  const latestVerdicts = new Map([
    ['1', { verdict: 'cara' }],
    ['2', { verdict: 'sin_cara' }],
  ]);
  const d = {
    user,
    csrf: 'c',
    members,
    latestVerdicts,
    presenters: new Set(['1']),
    exemptions: [{ user_id: '3', kind: 'presentacion' }],
    stays: new Map([['2', { actor: 'Luca' }]]),
    baseline: { by_name: 'Dani' },
    filtro: 'presentacion',
    canBaseline: true,
    fetchedAt: now,
  };
  const html = personasPage(d);
  assert.match(html, /No consta presentación/);
  assert.match(html, /Beto/);
  assert.match(html, /Carla/);
  assert.match(html, /Se queda porque lo dijo Luca/);
  assert.match(html, /Se queda sin presentarse porque lo dijo Dani/);
  assert.doesNotMatch(html, /Ana<\/b>/); // Ana sí tiene presentación
  assert.match(html, /Sin presentación \(2\)/);
  assert.doesNotMatch(html, /Se quedan todos los de ahora/); // ya hay línea base
});

test('Personas: el botón de la línea base solo con última palabra y sin línea base', () => {
  const members = new Map([['2', { user_id: '2', display_name: 'Beto', is_bot: false }]]);
  const d = {
    user,
    csrf: 'c',
    members,
    latestVerdicts: new Map(),
    presenters: new Set(),
    exemptions: [],
    stays: new Map(),
    baseline: null,
    filtro: 'presentacion',
    canBaseline: false,
    fetchedAt: now,
  };
  assert.doesNotMatch(personasPage(d), /Se quedan todos los de ahora/);
  assert.match(personasPage({ ...d, canBaseline: true }), /Se quedan todos los de ahora/);
  const conf = baselineConfirmPage({ user, csrf: 'c', count: 234 });
  assert.match(conf, /234/);
  assert.match(conf, /name="csrf"/);
});

test('Entrada: fuera de Telegram dice Ábrela desde Telegram y lleva al bot; aviso de cuenta que no es admin', () => {
  const html = entradaPage({ denied: true, botUsername: 'SauvagePunisherBot' });
  assert.match(html, /Ábrela desde Telegram/);
  assert.match(html, /https:\/\/t\.me\/SauvagePunisherBot/);
  assert.doesNotMatch(html, /telegram-widget\.js/);
  assert.doesNotMatch(html, /oauth\.telegram\.org/);
  assert.match(html, /No puedes entrar con esta cuenta/);
  assert.match(html, /habla con Luca/);
  const ok = entradaPage({ denied: false, botUsername: 'SauvagePunisherBot' });
  assert.doesNotMatch(ok, /No puedes entrar/);
  assert.match(ok, /Abrir Telegram/);
  assert.match(ok, /telegram-web-app\.js/);
});
