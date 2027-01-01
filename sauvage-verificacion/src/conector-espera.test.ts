import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describirError,
  esperarConectores,
  fetchConReintentoDeRed,
  urlSalud,
} from './conector-espera';
import type { FetchFn } from './connector-client';

const PRO = { nombre: 'professional', baseUrl: 'http://pro.local:3002/api/v1' };
const PERSONAL = { nombre: 'personal', baseUrl: 'http://personal.local:3002/api/v1' };

function salud(connected: boolean) {
  return { status: 200, text: async () => JSON.stringify({ status: 'ok', connected, platform: 'telegram' }) };
}

function errorRed(cause = 'ECONNREFUSED'): TypeError {
  const c = Object.assign(new Error(`connect ${cause} 10.43.89.151:3002`), { code: cause });
  return Object.assign(new TypeError('fetch failed'), { cause: c });
}

test('urlSalud quita /api/v1 y apunta a /health sin firma', () => {
  assert.equal(urlSalud('http://x:3002/api/v1'), 'http://x:3002/health');
  assert.equal(urlSalud('http://x:3002/api/v1/'), 'http://x:3002/health');
  assert.equal(urlSalud('http://x:3002'), 'http://x:3002/health');
});

test('describirError incluye la cadena de cause (fetch failed no dice nada solo)', () => {
  const texto = describirError(errorRed());
  assert.match(texto, /TypeError: fetch failed/);
  assert.match(texto, /\[ECONNREFUSED\]/);
  assert.match(texto, /connect ECONNREFUSED/);
});

test('esperarConectores espera hasta que LOS DOS contestan connected:true', async () => {
  const reloj = { t: 0 };
  let ronda = 0;
  const llamadas: string[] = [];
  const logs: string[] = [];
  const fetchImpl: FetchFn = async url => {
    llamadas.push(url);
    if (url.startsWith('http://pro.local')) return salud(true);
    ronda++;
    return salud(ronda >= 3);
  };
  await esperarConectores({
    conectores: [PRO, PERSONAL],
    fetchImpl,
    timeoutMs: 10_000,
    intervalMs: 100,
    dormir: async ms => { reloj.t += ms; },
    ahora: () => reloj.t,
    log: m => logs.push(m),
  });
  assert.equal(ronda, 3, 'personal no estuvo conectado hasta el tercer sondeo');
  assert.equal(reloj.t, 200, 'espero dos intervalos completos');
  assert.equal(llamadas.length, 6, 'sondea los dos en cada ronda');
  assert.ok(logs.some(l => l.startsWith('esperando conectores:') && l.includes('professional=conectado') && l.includes('personal=HTTP 200 connected=false')));
  assert.match(logs.at(-1) ?? '', /^conectores listos: professional, personal/);
});

test('esperarConectores: un error de red en /health no lo da por conectado y muestra su causa', async () => {
  const reloj = { t: 0 };
  let pro = 0;
  let personal = 0;
  const logs: string[] = [];
  const fetchImpl: FetchFn = async url => {
    if (url.startsWith('http://pro.local')) {
      pro++;
      if (pro === 1) throw errorRed();
      return salud(true);
    }
    personal++;
    return salud(personal >= 2);
  };
  await esperarConectores({
    conectores: [PRO, PERSONAL],
    fetchImpl,
    timeoutMs: 1000,
    intervalMs: 10,
    dormir: async ms => { reloj.t += ms; },
    ahora: () => reloj.t,
    log: m => logs.push(m),
  });
  assert.equal(pro, 2);
  assert.match(logs[0], /professional=TypeError: fetch failed <- \[ECONNREFUSED\]/);
  assert.match(logs[0], /personal=HTTP 200 connected=false/);
});

test('esperarConectores se rinde al agotar el plazo con el ultimo estado', async () => {
  const reloj = { t: 0 };
  const logs: string[] = [];
  const fetchImpl: FetchFn = async url => {
    if (url.startsWith('http://pro.local')) throw errorRed();
    return salud(true);
  };
  await assert.rejects(
    () => esperarConectores({
      conectores: [PRO, PERSONAL],
      fetchImpl,
      timeoutMs: 25,
      intervalMs: 10,
      dormir: async ms => { reloj.t += ms; },
      ahora: () => reloj.t,
      log: m => logs.push(m),
    }),
    /conectores no conectados tras 25 ms: professional=TypeError: fetch failed <- \[ECONNREFUSED\].*personal=conectado/
  );
  assert.equal(reloj.t, 25, 'no se pasa del plazo');
});

test('fetchConReintentoDeRed: espera al conector y repite el fetch que fallo', async () => {
  let intentosFetch = 1;
  let esperas = 0;
  const logs: string[] = [];
  const fetchImpl: FetchFn = async () => {
    if (intentosFetch <= 2) {
      intentosFetch++;
      throw errorRed();
    }
    return { status: 200, text: async () => '{"ok":true}' };
  };
  const envuelto = fetchConReintentoDeRed(fetchImpl, {
    intentos: 3,
    esperarConector: async () => { esperas++; },
    log: m => logs.push(m),
  });
  const res = await envuelto('http://pro.local:3002/api/v1/chats/x/participants');
  assert.equal(res.status, 200);
  assert.equal(esperas, 2, 'espero al conector antes de cada reintento');
  assert.equal(logs.length, 2);
  assert.match(logs[0], /reintento 2\/3/);
  assert.match(logs[1], /reintento 3\/3/);
});

test('fetchConReintentoDeRed lanza con la causa visible si se agotan los intentos', async () => {
  const fetchImpl: FetchFn = async () => { throw errorRed('ETIMEDOUT'); };
  const envuelto = fetchConReintentoDeRed(fetchImpl, {
    intentos: 2,
    esperarConector: async () => {},
    log: () => {},
  });
  await assert.rejects(
    () => envuelto('http://pro.local:3002/api/v1/chats/x/participants'),
    /conector inalcanzable tras 2 intentos: TypeError: fetch failed <- \[ETIMEDOUT\]/
  );
});
