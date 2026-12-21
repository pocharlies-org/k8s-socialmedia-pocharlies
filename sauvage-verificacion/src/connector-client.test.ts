import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateHMACSignature } from '@mcp-socialmedia/shared';
import { ConnectorClient, barrerParticipantes, descargarFotos, esperaFlood, listarParticipantes } from './connector-client';

interface Llamada {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

function fetchRegistra(captura: Llamada[], status: number, body: string) {
  return async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    captura.push({ url, ...init });
    return { status, text: async () => body };
  };
}

const TS = 1_700_000_000;

test('GET firma `{}` con la clave del conector (cabeceras de la casa)', async () => {
  const llamadas: Llamada[] = [];
  const c = new ConnectorClient({
    baseUrl: 'http://connector.local:3002/api/v1',
    sharedSecret: 's3creto',
    fetchImpl: fetchRegistra(llamadas, 200, '{"participants":[]}'),
    now: () => TS,
  });
  await c.get('/chats/x/participants?limit=1000');
  const l = llamadas[0];
  assert.equal(l.headers?.['x-connector-timestamp'], String(TS));
  assert.equal(l.headers?.['x-connector-signature'], generateHMACSignature({}, TS, 's3creto'));
  assert.ok(!l.body, 'un GET no manda cuerpo');
});

test('POST firma el cuerpo exacto que manda (el servidor verifica sobre el parseado)', async () => {
  const llamadas: Llamada[] = [];
  const c = new ConnectorClient({
    baseUrl: 'http://connector.local:3002/api/v1',
    sharedSecret: 's3creto',
    fetchImpl: fetchRegistra(llamadas, 200, '{"sent":true}'),
    now: () => TS,
  });
  const cuerpo = { text: 'hola' };
  await c.post('/messages/123', cuerpo);
  const l = llamadas[0];
  assert.equal(l.method, 'POST');
  assert.equal(l.body, JSON.stringify(cuerpo));
  assert.equal(l.headers?.['x-connector-signature'], generateHMACSignature(cuerpo, TS, 's3creto'));
});

test('sin secreto no arranca (fail-closed, igual que los conectores)', () => {
  assert.throws(() => new ConnectorClient({ baseUrl: 'http://x', sharedSecret: '' }), /CONNECTOR_SHARED_SECRET/);
});

test('barrido: parsea participants y un no-200 es error ruidoso', async () => {
  const c = new ConnectorClient({
    baseUrl: 'http://connector.local:3002/api/v1',
    sharedSecret: 's',
    fetchImpl: fetchRegistra([], 200, JSON.stringify({ participants: [{ id: '1', firstName: 'A', isBot: false }] })),
  });
  const p = await listarParticipantes(c, '-1003365295248');
  assert.equal(p[0].id, '1');

  const malo = new ConnectorClient({
    baseUrl: 'http://connector.local:3002/api/v1',
    sharedSecret: 's',
    fetchImpl: fetchRegistra([], 500, '{"error":"boom"}'),
  });
  await assert.rejects(() => listarParticipantes(malo, '-100'), /status=500/);
});

// INFRA-1777: Telegram puede devolver una pagina de menos de `limit` con mas
// miembros detras (la mesa Sauvage midio un corte en ~190 con total=344): el
// barrido sigue hasta el total declarado y no para en el primer corte.
test('INFRA-1777: una pagina corta no termina el barrido si falta llegar al total declarado', async () => {
  const ids = Array.from({ length: 344 }, (_, i) => String(i));
  const pide: string[] = [];
  const c = new ConnectorClient({
    baseUrl: 'http://x',
    sharedSecret: 's',
    fetchImpl: async url => {
      pide.push(url);
      const offset = Number(url.match(/offset=(\d+)/)?.[1]);
      const pagina = ids.slice(offset, offset + 190).map(id => ({ id, firstName: id, lastName: null, username: null, isBot: false }));
      return { status: 200, text: async () => JSON.stringify({ participants: pagina, total: 344 }) };
    },
  });
  const b = await barrerParticipantes(c, '-1003365295248');
  assert.equal(b.participantes.length, 344);
  assert.equal(b.total, 344);
  assert.equal(pide.length, 2, 'para al llegar al total, sin pedir una pagina vacia');
});

test('fotos (INFRA-1655): 200 con fotos = lista en orden; 404 = sin_foto (dudoso); 504 = timeout; el resto error', async () => {
  const llamadas: Llamada[] = [];
  const fotos = async (status: number, body: string, limite?: number) =>
    descargarFotos(
      new ConnectorClient({
        baseUrl: 'http://c:3002/api/v1',
        sharedSecret: 's',
        fetchImpl: fetchRegistra(llamadas, status, body),
      }),
      '7',
      { limite }
    );
  assert.deepEqual(
    await fotos(200, '{"photos":[{"data":"QUJD","size":3},{"data":"AQI=","size":2}],"contentType":"image/jpeg"}'),
    { ok: true, fotos: ['QUJD', 'AQI='] },
    'las fotos en el orden del conector (la actual primero)'
  );
  assert.match(llamadas[0].url, /\/peers\/7\/photos\?limit=5$/, 'la ruta nueva con el limite por defecto (tope de 429)');
  assert.deepEqual(await fotos(200, '{"photos":[],"contentType":"image/jpeg"}'), { ok: false, clase: 'sin_foto' }, '200 sin fotos = sin foto visible');
  assert.deepEqual(await fotos(200, '{"photos":[{"data":""}]}'), { ok: false, clase: 'sin_foto' }, 'una foto vacia no es foto');
  assert.deepEqual(await fotos(404, '{"error":"No photos"}'), { ok: false, clase: 'sin_foto' });
  assert.deepEqual(await fotos(403, '{"error":"Photos not visible (privacy)"}'), { ok: false, clase: 'privacidad' });
  assert.deepEqual(await fotos(504, '{"error":"timeout"}'), { ok: false, clase: 'timeout' });
  assert.deepEqual(await fotos(503, '{"error":"Not connected"}'), { ok: false, clase: 'error', status: 503 });
  await fotos(200, '{"photos":[{"data":"QUJD"}]}', 2);
  assert.match(llamadas.at(-1)!.url, /\/photos\?limit=2$/, 'el limite pedido viaja en la query');
});

test('fotos (SKIRM-890): un 429 espera su retryAfter y repite; lo que no cabe en el presupuesto de la pasada, error 429 sin esperar', async () => {
  const respuestas: Array<[number, string]> = [];
  const llamadas: Llamada[] = [];
  const client = new ConnectorClient({
    baseUrl: 'http://c:3002/api/v1',
    sharedSecret: 's',
    fetchImpl: async (url, init) => {
      llamadas.push({ url, ...init });
      const [status, body] = respuestas.shift()!;
      return { status, text: async () => body };
    },
  });
  const flood = '{"error":"Telegram rate limit","retryAfter":7}';
  const dormido: number[] = [];
  // 10 s de presupuesto para toda la pasada: cabe una espera de 7 s, no dos.
  const espera = esperaFlood(10_000, async ms => { dormido.push(ms); });

  respuestas.push([429, flood], [200, '{"photos":[{"data":"QUJD"}]}']);
  assert.deepEqual(await descargarFotos(client, '7', { espera }), { ok: true, fotos: ['QUJD'] }, 'tras esperar, las fotos del reintento');
  assert.deepEqual(dormido, [7000], 'espera exactamente el retryAfter del conector');
  assert.equal(llamadas.length, 2);

  respuestas.push([429, flood]);
  assert.deepEqual(await descargarFotos(client, '8', { espera }), { ok: false, clase: 'error', status: 429 }, 'no cabe en los 3 s que quedan: no_auditar como antes');
  assert.deepEqual(dormido, [7000], 'sin segunda espera');
  assert.equal(llamadas.length, 3);

  respuestas.push([429, '{"error":"Telegram rate limit"}']);
  assert.deepEqual(await descargarFotos(client, '9', { espera: esperaFlood(60_000, async ms => { dormido.push(ms); }) }), { ok: false, clase: 'error', status: 429 }, 'sin retryAfter no hay espera');
  respuestas.push([429, flood]);
  assert.deepEqual(await descargarFotos(client, '9'), { ok: false, clase: 'error', status: 429 }, 'sin espera, el 429 de siempre');
  assert.deepEqual(dormido, [7000]);
  assert.equal(llamadas.length, 5);
});
