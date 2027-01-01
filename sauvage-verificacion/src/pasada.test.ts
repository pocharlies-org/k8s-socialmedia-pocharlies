import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ejecutarPasada } from './pasada';
import { configBase, dbFalsa, ejecutarConLogsSilenciados, fetchTelegram, respuestaSalud } from './test-harness';

/**
 * INFRA-745 (qa, 70-qa.md de INFRA-125): el barrido se topaba a la primera
 * pagina de Telegram. MTProto devuelve como maximo 200 participantes por
 * llamada (`channels.getParticipants`), y el bot pedia `?limit=1000` en una
 * sola peticion: con un grupo de ~346 auditaba solo los 200 primeros y
 * presentaba `total=200` como si el barrido fuera completo (C2 NO CUMPLE).
 *
 * Este test modela el comportamiento REAL de Telegram: una pagina de
 * participantes mide como maximo 200, y `offset` avanza. El barrido debe
 * recorrer TODAS las paginas (200 + 146 = 346) y la linea
 * `barrido total=346 auditados=... no_auditados=...` debe cuadrar.
 *
 * El andamiaje (conector falso paginado, BD falsa, configuracion) es el
 * compartido de test-harness.ts: aqui solo se le pasan los 346 ids.
 */

const TOTAL_REAL = 346;
const ids = Array.from({ length: TOTAL_REAL }, (_, i) => String(1_000_000 + i));

/** Veredictos guardados: params[1] de cada INSERT INTO savage_verdicts grabado por la BD falsa. */
function veredictosGuardados(db: ReturnType<typeof dbFalsa>): string[] {
  return db.queries
    .filter(q => q.sql.includes('INSERT INTO savage_verdicts'))
    .map(q => String(q.params[1]));
}

test('barrido: recorre TODAS las paginas (200 + 146) y la linea barrido cuadra (C2)', async () => {
  const llamadas: string[] = [];
  const db = dbFalsa();
  const logs: string[] = [];
  const logReal = console.log;
  console.log = (...a: unknown[]) => logs.push(a.join(' '));
  let resultado;
  try {
    resultado = await ejecutarPasada(configBase(), db, fetchTelegram({ ids, llamadas }));
  } finally {
    console.log = logReal;
  }

  // El total del barrido es el grupo entero, no la primera pagina.
  assert.equal(resultado.total, TOTAL_REAL, 'total del barrido');
  assert.equal(resultado.auditados + resultado.noAuditados, TOTAL_REAL, 'auditados + no_auditados = total');

  const linea = logs.find(l => l.startsWith('barrido total='));
  assert.match(
    linea ?? '',
    /^barrido total=346 auditados=\d+ no_auditados=\d+$/,
    'la linea del log exigida por C2'
  );
  const m = linea?.match(/^barrido total=(\d+) auditados=(\d+) no_auditados=(\d+)$/);
  assert.ok(m && Number(m[1]) === Number(m[2]) + Number(m[3]), 'total = auditados + no_auditados');

  // Una linea `veredicto ID=` por identidad, las 346 distintas (C2).
  const veredictos = logs.filter(l => /^veredicto ID=/.test(l));
  assert.equal(veredictos.length, TOTAL_REAL, 'una linea veredicto por miembro');
  assert.equal(new Set(veredictos.map(l => l.match(/ID=(\S+)/)?.[1])).size, TOTAL_REAL, 'ids distintos');
  assert.deepEqual(
    [...new Set(veredictosGuardados(db))].sort(),
    [...ids].sort(),
    'guardado un veredicto por identidad del grupo entero'
  );

  // Sin foto (404) en las dos cuentas no hay juicio: no_auditar (INFRA-1950).
  assert.equal(resultado.auditados, 0);
  assert.equal(resultado.noAuditados, TOTAL_REAL);
});

test('barrido: pide paginas hasta la corta y no una sola peticion de 1000', async () => {
  const llamadas: string[] = [];
  const db = dbFalsa();
  await ejecutarConLogsSilenciados(configBase(), db, fetchTelegram({ ids, llamadas }));
  const peticiones = llamadas.filter(l => l.startsWith('http://connector.local') && l.includes('/participants'));
  const calentamiento = llamadas.filter(l => l.startsWith('http://personal.local') && l.includes('/participants'));
  assert.equal(calentamiento.length, 2, 'la cache de personal se calienta una sola vez por pasada (dos paginas)');
  assert.equal(peticiones.length, 2, 'dos paginas: 200 + 146 (la corta termina el barrido)');
  assert.ok(peticiones[0].includes('offset=0'), 'primera pagina desde offset=0');
  assert.ok(peticiones[1].includes('offset=200'), 'segunda pagina desde offset=200');
});

test('INFRA-1655: la cara en la foto secundaria da cara (el miembro no es expulsable)', async () => {
  // El caso medido del 30-11: la principal es un recorte de cuerpo y la cara
  // esta en otra foto del perfil. Con la foto principal sola daba sin_cara.
  const db = dbFalsa();
  const cfg = configBase();
  const vision: string[] = [];
  const fetchImpl = async (url: string, init?: { body?: string }) => {
    if (url.endsWith('/health')) return respuestaSalud();
    if (url.includes('/photos')) {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({ photos: [{ data: 'Rk9UTzE=', size: 5 }, { data: 'Rk9UTzI=', size: 5 }] }),
      };
    }
    if (url.includes('/participants')) {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            participants: [{ id: '7848737553', firstName: 'Adri', lastName: null, username: null, isBot: false }],
            total: 1,
          }),
      };
    }
    const cuerpo = String(init?.body ?? '');
    const v = cuerpo.includes('Rk9UTzI=') ? 'cara' : 'sin_cara';
    vision.push(v);
    return {
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: `{"veredicto": "${v}"}` } }] }),
    };
  };
  await ejecutarConLogsSilenciados(cfg, db, fetchImpl);

  // params: [account, user_id, verdict, raw_text] — aqui se mira el veredicto.
  const guardados = db.queries
    .filter(q => q.sql.includes('INSERT INTO savage_verdicts'))
    .map(q => String(q.params[2]));
  assert.deepEqual(guardados, ['cara'], 'la cara de la 2a foto salva al miembro');
  assert.equal(vision.length, 2, 'probo la 1a (sin_cara) y paro en la 2a (cara)');
  // Evidencia en disco: cada foto bajada, indexada.
  assert.deepEqual(
    ['7848737553-1.jpg', '7848737553-2.jpg'].map(f => existsSync(join(cfg.fotosDir, f))),
    [true, true],
    'cada foto bajada queda en fotosDir como evidencia'
  );
});

test('INFRA-1777: el bot @sauvageadminbot (8425738595) no se audita (ni fotos ni veredicto)', async () => {
  const db = dbFalsa();
  const llamadas: string[] = [];
  await ejecutarConLogsSilenciados(configBase(), db, fetchTelegram({ ids: ['1000001', '8425738595'], llamadas }));
  assert.equal(db.queries.filter(q => q.sql.includes('INSERT INTO savage_verdicts')).length, 1, 'solo el miembro');
  assert.ok(!llamadas.some(u => u.includes('8425738595')), 'ni se piden sus fotos');
  assert.ok(!db.queries.some(q => q.params.includes('8425738595')), 'ni se guarda veredicto');
});

test('INFRA-1831: un 403 por privacidad no cuenta como «sin fotos visibles» (no_auditar, no dudoso)', async () => {
  const db = dbFalsa();
  const fetchImpl = async (url: string) => {
    if (url.endsWith('/health')) return respuestaSalud();
    if (url.includes('/photos')) return { status: 403, text: async () => '{"error":"Photos not visible (privacy)"}' };
    if (url.includes('/participants')) {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            participants: [{ id: '1055788859', firstName: 'Cb', lastName: null, username: 'cb2018', isBot: false }],
            total: 1,
          }),
      };
    }
    return { status: 404, text: async () => '{}' };
  };
  const res = await ejecutarPasada(configBase(), db, fetchImpl as never);
  assert.equal(res.auditados, 0);
  assert.equal(res.noAuditados, 1);
  const fila = db.queries.find(q => q.sql.includes('INSERT INTO savage_verdicts'));
  assert.equal(fila?.params[2], 'no_auditar');
  assert.match(String(fila?.params[3]), /privacidad \(403\)/);
});

// INFRA-1831/INFRA-1950: el 404 del bot se rescata con la cuenta personal, por
// username o por id (tras listar el grupo, que cachea los peers); lo que ninguna
// ve queda no_auditar con lo que contesto cada una, nunca dudoso.
test('INFRA-1950: respaldo personal por username y por id, y la causa real cuando nadie da foto', async () => {
  const db = dbFalsa();
  const llamadas: string[] = [];
  let cacheCaliente = false;
  const miembro = (id: string, username: string | null) => ({ id, firstName: id, lastName: null, username, isBot: false });
  const conFoto = { status: 200, text: async () => JSON.stringify({ photos: [{ data: 'Rk9UTw==', size: 4 }] }) };
  const fetchImpl = async (url: string) => {
    llamadas.push(url);
    if (url.endsWith('/health')) return respuestaSalud();
    const personal = url.startsWith('http://personal.local');
    if (url.includes('/participants')) {
      if (personal) cacheCaliente = true;
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            participants: [
              miembro('1055788859', 'cb2018'),
              miembro('6104021713', 'mike'),
              miembro('5174113415', null),
              miembro('508303202', null),
              miembro('1920284865', null),
            ],
            total: 5,
          }),
      };
    }
    if (url.includes('/photos')) {
      if (!personal) return { status: 404, text: async () => '{"error":"No photos"}' };
      if (url.includes('/peers/cb2018/')) return conFoto;
      if (url.includes('/peers/5174113415/')) {
        return cacheCaliente ? conFoto : { status: 502, text: async () => '{"error":"not found in local cache"}' };
      }
      if (url.includes('/peers/1920284865/')) return { status: 502, text: async () => '{"error":"x"}' };
      return { status: 404, text: async () => '{"error":"No photos"}' };
    }
    return {
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '{"veredicto": "cara"}' } }] }),
    };
  };
  const res = await ejecutarPasada(configBase(), db, fetchImpl as never);
  assert.equal(res.auditados, 2);
  assert.equal(res.noAuditados, 3);
  const inserts = db.queries.filter(q => q.sql.includes('INSERT INTO savage_verdicts'));
  const porId = new Map(inserts.map(q => [String(q.params[1]), q.params.slice(2)]));
  assert.equal(porId.get('1055788859')?.[0], 'cara', 'por username');
  assert.equal(porId.get('5174113415')?.[0], 'cara', 'sin username, por id con la cache caliente');
  const ninguna = 'bot: sin foto visible (404); personal: sin foto visible (404)';
  assert.deepEqual(porId.get('508303202'), ['no_auditar', ninguna]);
  assert.deepEqual(porId.get('6104021713'), ['no_auditar', ninguna], 'el 404 por username vale mas que el del id');
  assert.deepEqual(porId.get('1920284865'), ['no_auditar', 'bot: sin foto visible (404); personal: descarga de fallo (status=502)']);
  const listas = llamadas.filter(u => u.startsWith('http://personal.local') && u.includes('/participants'));
  assert.equal(listas.length, 1, 'una sola lista por pasada');
});

test('INFRA-2496: @SauvagePunisherBot y los administradores no se auditan (ni fotos ni veredicto)', async () => {
  const db = dbFalsa();
  const llamadas: string[] = [];
  const fetchImpl = async (url: string) => {
    llamadas.push(url);
    if (url.endsWith('/health')) return respuestaSalud();
    if (url.includes('/participants')) {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            participants: [
              { id: '1000001', firstName: 'A', lastName: null, username: null, isBot: false, isAdmin: false },
              { id: '8367454381', firstName: 'Punisher', lastName: null, username: null, isBot: true, isAdmin: true },
              { id: '3000001', firstName: 'Admin', lastName: null, username: null, isBot: false, isAdmin: true },
            ],
            total: 3,
          }),
      };
    }
    if (url.includes('/photo')) return { status: 404, text: async () => '{"error":"No photo"}' };
    return { status: 404, text: async () => '{}' };
  };
  await ejecutarConLogsSilenciados(configBase(), db, fetchImpl as never);
  assert.equal(db.queries.filter(q => q.sql.includes('INSERT INTO savage_verdicts')).length, 1, 'solo el miembro');
  assert.ok(!llamadas.some(u => u.includes('8367454381') || u.includes('3000001')));
  assert.ok(!db.queries.some(q => q.params.includes('8367454381') || q.params.includes('3000001')));
});

// INFRA-2496 (pasada 01-01): los conectores se reinician con el pin. La pasada
// debe esperar a que AMBOS esten conectados, no caerse en el primer fetch.
const tresIds = ['1000001', '1000002', '1000003'];

test('INFRA-2496: espera a los dos conectores conectados antes de barrer', async () => {
  const db = dbFalsa();
  const cfg = { ...configBase(), conectorEsperaMs: 1000, conectorSondeoMs: 2 };
  const llamadas: string[] = [];
  const base = fetchTelegram({ ids: tresIds });
  let personalListo = 0;
  const logs: string[] = [];
  const logReal = console.log;
  console.log = (...a: unknown[]) => logs.push(a.join(' '));
  try {
    const fetchImpl = async (url: string, init?: Parameters<typeof base>[1]) => {
      llamadas.push(url);
      if (url.startsWith('http://personal.local') && url.endsWith('/health')) {
        personalListo++;
        if (personalListo < 3) return respuestaSalud(false);
      }
      return base(url, init);
    };
    const res = await ejecutarPasada(cfg, db, fetchImpl);
    assert.equal(res.total, 3);
  } finally {
    console.log = logReal;
  }
  assert.equal(personalListo, 3, 'espero hasta el tercer /health de personal');
  const primerParticipante = llamadas.findIndex(u => u.includes('/participants'));
  assert.ok(primerParticipante >= 0);
  const antes = llamadas.slice(0, primerParticipante);
  assert.equal(antes.filter(u => u.startsWith('http://personal.local') && u.endsWith('/health')).length, 3);
  assert.ok(logs.some(l => l.startsWith('esperando conectores:')));
  assert.ok(logs.some(l => l.startsWith('conectores listos: professional, personal')));
});

test('INFRA-2496: un fetch failed puntual en el conector se espera y se reintenta', async () => {
  const db = dbFalsa();
  const cfg = { ...configBase(), conectorEsperaMs: 1000, conectorSondeoMs: 2 };
  const llamadas: string[] = [];
  const base = fetchTelegram({ ids: tresIds, llamadas });
  let fallo = 1;
  const logs: string[] = [];
  const logReal = console.log;
  console.log = (...a: unknown[]) => logs.push(a.join(' '));
  try {
    const fetchImpl = async (url: string, init?: Parameters<typeof base>[1]) => {
      if (url.includes('/participants') && fallo > 0) {
        fallo--;
        const cause = Object.assign(new Error('connect ECONNREFUSED 10.43.89.151:3002'), { code: 'ECONNREFUSED' });
        throw Object.assign(new TypeError('fetch failed'), { cause });
      }
      return base(url, init);
    };
    const res = await ejecutarPasada(cfg, db, fetchImpl);
    assert.equal(res.total, 3, 'el barrido termina tras reintentar');
  } finally {
    console.log = logReal;
  }
  assert.equal(fallo, 0);
  assert.ok(logs.some(l => /llamada al conector fallo .*ECONNREFUSED.*reintento 2\/3/.test(l)));
});

test('INFRA-2496: si ningun conector conecta en el plazo, falla con el motivo real', async () => {
  const db = dbFalsa();
  const cfg = { ...configBase(), conectorEsperaMs: 20, conectorSondeoMs: 2 };
  const llamadas: string[] = [];
  const base = fetchTelegram({ ids: tresIds, llamadas });
  const logReal = console.log;
  console.log = () => {};
  try {
    const fetchImpl = async (url: string, init?: Parameters<typeof base>[1]) => {
      if (url.endsWith('/health')) return respuestaSalud(false);
      return base(url, init);
    };
    await assert.rejects(
      () => ejecutarPasada(cfg, db, fetchImpl),
      /conectores no conectados tras 20 ms: professional=HTTP 200 connected=false; personal=HTTP 200 connected=false/
    );
  } finally {
    console.log = logReal;
  }
  assert.equal(llamadas.filter(u => u.includes('/participants')).length, 0, 'no barre sin conectores');
});
