import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsearVeredicto, veredictoDeVision, veredictoHastaCara, type VisionOptions } from './vision';
import type { FetchResponse, FetchFn } from './connector-client';

const sinEspera = async (): Promise<void> => {};

function fetchQueDevuelve(status: number, body: string, contador: { n: number }): FetchFn {
  return async () => {
    contador.n++;
    const res: FetchResponse = { status, text: async () => body };
    return res;
  };
}

function opciones(parciales: Partial<VisionOptions> & { fetchImpl: FetchFn }): VisionOptions {
  return {
    url: 'http://litellm.local/v1/chat/completions',
    apiKey: 'clave-de-prueba',
    model: 'local-flash-uncensored',
    photoBase64: 'aW1hZ2Vu',
    prompt: 'criterio',
    reintentos: 3,
    esperarMs: sinEspera,
    ...parciales,
  };
}

function completion(texto: string): string {
  return JSON.stringify({ choices: [{ message: { content: texto } }] });
}

test('504 de vision: no_auditar, nunca sin_cara (y reintenta hasta el tope)', async () => {
  const c = { n: 0 };
  const r = await veredictoDeVision(opciones({ fetchImpl: fetchQueDevuelve(504, 'Gateway Timeout', c) }));
  assert.equal(r.verdict, 'no_auditar');
  assert.equal(r.fallo, 'vision_http_504');
  assert.equal(r.intentos, 3);
  assert.equal(c.n, 3);
});

test('error del modelo (500) y error de red: no_auditar', async () => {
  const c500 = { n: 0 };
  const r500 = await veredictoDeVision(opciones({ fetchImpl: fetchQueDevuelve(500, 'boom', c500) }));
  assert.equal(r500.verdict, 'no_auditar');
  assert.equal(r500.fallo, 'vision_http_500');

  const rRed = await veredictoDeVision(
    opciones({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } })
  );
  assert.equal(rRed.verdict, 'no_auditar');
  assert.match(rRed.fallo ?? '', /^vision_error_/);
});

test('403 de clave sin el alias: no_auditar con el status grabado (evidencia para devops)', async () => {
  const c = { n: 0 };
  const r = await veredictoDeVision(
    opciones({ fetchImpl: fetchQueDevuelve(403, '{"error":{"code":"403"}}', c) })
  );
  assert.equal(r.verdict, 'no_auditar');
  assert.equal(r.fallo, 'vision_http_403');
});

test('salida no parseable: no_auditar con el texto bruto conservado', async () => {
  const c = { n: 0 };
  const r = await veredictoDeVision(
    opciones({ fetchImpl: fetchQueDevuelve(200, completion('no sé qué decirte, la foto es rara'), c) })
  );
  assert.equal(r.verdict, 'no_auditar');
  assert.equal(r.fallo, 'no_parseable');
  assert.match(r.rawText, /no sé qué decirte/);
});

test('JSON del modelo: cara / sin_cara / dudoso salen como se leen', async () => {
  for (const v of ['cara', 'sin_cara', 'dudoso'] as const) {
    const c = { n: 0 };
    const r = await veredictoDeVision(
      opciones({ fetchImpl: fetchQueDevuelve(200, completion(`{"veredicto": "${v}", "motivo": "x"}`), c) })
    );
    assert.equal(r.verdict, v);
    assert.equal(r.intentos, 1);
  }
});

test('palabra desnuda aceptada; texto que solo menciona una palabra no lo es', () => {
  assert.equal(parsearVeredicto('sin_cara'), 'sin_cara');
  assert.equal(parsearVeredicto('yo diría que sin_cara, en general'), null);
  assert.equal(parsearVeredicto(''), null);
});

test('recupera tras un intento fallido: el segundo intento manda el veredicto', async () => {
  let n = 0;
  const fetchImpl: FetchFn = async () => {
    n++;
    const body = n === 1 ? 'timeout' : completion('{"veredicto": "cara"}');
    const res: FetchResponse = { status: n === 1 ? 502 : 200, text: async () => body };
    return res;
  };
  const r = await veredictoDeVision(opciones({ fetchImpl }));
  assert.equal(r.verdict, 'cara');
  assert.equal(r.intentos, 2);
});

// ————— veredictoHastaCara (INFRA-1655) —————
// El miembro cumple si CUALQUIER foto del perfil muestra la cara (la principal
// puede ser un recorte de cuerpo: el 30-11 expulsó a dos miembros que la
// tenían en una foto secundaria). El cuerpo de cada llamada lleva el base64 de
// la foto, así que el falso sabe qué foto está evaluando.

const B64_A_NOMBRE: Record<string, string> = {
  'Rk9UTzE=': 'FOTOS1',
  'Rk9UTzI=': 'FOTOS2',
  'Rk9UTzM=': 'FOTOS3',
};

function visionPorFoto(veredictos: Record<string, string>, llamadas: string[]): FetchFn {
  return async (_u, init) => {
    const cuerpo = String(init?.body ?? '');
    const foto = Object.entries(B64_A_NOMBRE).find(([b64]) => cuerpo.includes(b64))?.[1] ?? '?';
    llamadas.push(foto);
    const v = veredictos[foto];
    const res: FetchResponse = {
      status: 200,
      text: async () => (v ? completion(`{"veredicto": "${v}"}`) : 'sin veredicto'),
    };
    return res;
  };
}

const sinFoto = (fetchImpl: FetchFn): Omit<VisionOptions, 'photoBase64'> => {
  const { photoBase64: _omitida, ...resto } = opciones({ fetchImpl });
  return resto;
};

test('la cara en la 2a foto cumple y corta el bucle (no se mira la 3a)', async () => {
  const llamadas: string[] = [];
  const r = await veredictoHastaCara(
    ['Rk9UTzE=', 'Rk9UTzI=', 'Rk9UTzM='],
    sinFoto(visionPorFoto({ FOTOS1: 'sin_cara', FOTOS2: 'cara' }, llamadas))
  );
  assert.equal(r.verdict, 'cara');
  assert.match(r.rawText, /^foto 2\/3:/, 'el rawText marca que foto decidio (evidencia)');
  assert.deepEqual(llamadas, ['FOTOS1', 'FOTOS2'], 'para de preguntar en la primera cara');
});

test('ninguna cara: vale el veredicto de la primera (como antes del cambio) tras probarlas todas', async () => {
  const llamadas: string[] = [];
  const r = await veredictoHastaCara(
    ['Rk9UTzE=', 'Rk9UTzI='],
    sinFoto(visionPorFoto({ FOTOS1: 'sin_cara', FOTOS2: 'dudoso' }, llamadas))
  );
  assert.equal(r.verdict, 'sin_cara');
  assert.match(r.rawText, /^foto 1\/2:/);
  assert.deepEqual(llamadas, ['FOTOS1', 'FOTOS2']);
});

test('fallo de vision en la 1a foto no se maquilla con una 2a sin_cara: no_auditar', async () => {
  const llamadas: string[] = [];
  const r = await veredictoHastaCara(
    ['Rk9UTzE=', 'Rk9UTzI='],
    sinFoto(visionPorFoto({ FOTOS2: 'sin_cara' }, llamadas))
  );
  assert.equal(r.verdict, 'no_auditar', 'un fallo jamas produce sin_cara (regla dura del spec)');
  assert.ok(llamadas.includes('FOTOS2'), 'la 2a se mira igualmente: podria tener la cara');
});

test('cara en la 1a foto: una sola llamada a vision (sin carga extra por miembro)', async () => {
  const llamadas: string[] = [];
  const r = await veredictoHastaCara(
    ['Rk9UTzE=', 'Rk9UTzI='],
    sinFoto(visionPorFoto({ FOTOS1: 'cara' }, llamadas))
  );
  assert.equal(r.verdict, 'cara');
  assert.deepEqual(llamadas, ['FOTOS1']);
});

// SKIRM-887: con el pensamiento encendido, el modelo gastaba los 200 tokens
// razonando y no daba veredicto (97 de 339 llamadas de la pasada del 19-12).
test('la llamada de vision pide el modelo sin razonamiento', async () => {
  let cuerpo: Record<string, unknown> = {};
  const fetchImpl: FetchFn = async (_u, init) => {
    cuerpo = JSON.parse(String(init?.body ?? '{}'));
    const res: FetchResponse = { status: 200, text: async () => completion('{"veredicto": "cara"}') };
    return res;
  };
  await veredictoDeVision(opciones({ fetchImpl }));
  assert.equal(cuerpo.reasoning_effort, 'none');
});
