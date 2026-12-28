import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectorClient } from './connector-client';
import { construirInforme, enviarADestinos, enviarInforme, nombresDe, reunirInforme, type ApartadosInforme } from './informe';
import type { EstadoDb } from './estado';

// C5: el texto del informe contiene los cuatro apartados con esos nombres.
test('el informe lleva los cuatro apartados con sus nombres exactos', () => {
  const d: ApartadosInforme = {
    total: 350,
    auditados: 348,
    incumplidores: ['111', '222'],
    reingresos: [],
    pendientes: ['333'],
    ambiguedades: ['444'],
  };
  const texto = construirInforme(d);
  assert.match(texto, /^incumplidores \(2\):$/m);
  assert.match(texto, /^reingresos \(0\):$/m);
  assert.match(texto, /^pendientes \(1\):$/m);
  assert.match(texto, /^ambiguedades \(1\):$/m);
  assert.match(texto, /total=350 auditados=348$/m);
  assert.match(texto, /- 111/);
  // reingresos: cero hasta que exista la parte B (INFRA-746).
  assert.match(texto, /reingresos \(0\):\n {2}- \(ninguno\)/);
});

test('reunirInforme cuadra el total con los auditados de hoy y clasifica por veredicto', async () => {
  const filas = [
    { user_id: '1', verdict: 'cara' },
    { user_id: '2', verdict: 'sin_cara' },
    { user_id: '3', verdict: 'no_auditar' },
    { user_id: '4', verdict: 'dudoso' },
    { user_id: '5', verdict: 'sin_cara' },
  ];
  const db: EstadoDb = {
    query: async sql => ({ rows: sql.includes('savage_actions') ? [{ user_id: '7' }] : filas }),
  };
  const nombres = new Map([['2', 'Ana @ana']]);
  const d = await reunirInforme(db, 'professional', nombres);
  assert.equal(d.total, 5, 'sin lista de participantes, total = auditados');
  assert.equal(d.auditados, 5);
  assert.equal(d.incompleta, 'sin lista de participantes');
  assert.deepEqual(d.incumplidores, ['2 (Ana @ana)', '5']);
  // C4→C5: reingresos = confirmado=true de hoy en savage_actions (la lista de
  // participantes lo confirmo), no el retorno del add.
  assert.deepEqual(d.reingresos, ['7']);
  assert.deepEqual(d.pendientes, ['3']);
  assert.deepEqual(d.ambiguedades, ['4']);
});

// C3 (INFRA-1561): el informe hace visible el hueco — un candidato `sin_cara`
// dentro del grupo sin dm ni ban (los doce medidos el 24-11) sale en el
// recuento y en la lista de candidatos sin accion.
test('C3 (INFRA-1561): el informe lleva candidatos, avisados y expulsados y lista los candidatos sin accion', async () => {
  const db: EstadoDb = {
    query: async sql => {
      if (sql.includes('savage_actions')) {
        // reingresosHoy (con date_trunc): ninguno. accionesPorUsuario: el dm
        // medido del 6468280801 (23-11 06:20:21 UTC), sin ban detras.
        return sql.includes('date_trunc')
          ? { rows: [] }
          : {
              rows: [
                { user_id: '6468280801', action: 'dm', at: '2026-11-23T06:20:21Z', confirmed: false, motivo: null },
              ],
            };
      }
      // savage_verdicts (auditadosDesde y veredictosActuales comparten filas).
      return {
        rows: [
          { user_id: '721652387', verdict: 'sin_cara' },
          { user_id: '6468280801', verdict: 'sin_cara' },
          { user_id: '999', verdict: 'cara' },
        ],
      };
    },
  };
  // 721652387 y 6468280801 siguen dentro; 999 tambien (pero cumple).
  const d = await reunirInforme(db, 'professional', new Map(), new Set(['721652387', '6468280801', '999']));
  assert.equal(d.moderacion?.candidatos.length, 2, 'dos candidatos sin_cara dentro del grupo');
  assert.deepEqual(d.moderacion?.avisados, ['6468280801']);
  assert.deepEqual(d.moderacion?.expulsados, [], 'ningun expulsado: el hueco es el punto');
  assert.deepEqual(d.moderacion?.sinAccion, ['721652387'], 'el candidato sin ninguna accion es visible');
  const texto = construirInforme(d);
  assert.match(texto, /moderacion \(candidatos=2 avisados=1 expulsados=0\)/);
  assert.match(texto, /candidatos sin accion \(1\):\n {2}- 721652387/);
  // INFRA-1756: seccion de candidatos con user_id y motivo (los dos pendientes).
  assert.match(texto, /candidatos \(2\):\n {2}- 721652387 — sin_cara — pendiente de confirmacion de Dani/);
});

// INFRA-1756: el candidato rechazado deja de ser candidato (no sale); el
// confirmado se marca como expulsion de la proxima pasada.
test('INFRA-1756: el informe marca candidatos confirmados y oculta los rechazados', async () => {
  const db: EstadoDb = {
    query: async sql => {
      if (sql.includes('savage_actions')) {
        if (sql.includes('date_trunc')) return { rows: [] };
        return {
          rows: [
            { user_id: '111', action: 'dm', at: '2026-12-11T06:30:00Z', confirmed: false, motivo: null },
            { user_id: '111', action: 'candidato', at: '2026-12-11T06:30:01Z', confirmed: false, motivo: 'sin_cara' },
            { user_id: '111', action: 'decision', at: '2026-12-11T12:00:00Z', confirmed: true, motivo: 'dani' },
            { user_id: '222', action: 'dm', at: '2026-12-11T06:30:02Z', confirmed: false, motivo: null },
            { user_id: '222', action: 'candidato', at: '2026-12-11T06:30:03Z', confirmed: false, motivo: 'sin_cara' },
            { user_id: '222', action: 'decision', at: '2026-12-11T12:00:00Z', confirmed: false, motivo: 'dani' },
          ],
        };
      }
      return {
        rows: [
          { user_id: '111', verdict: 'sin_cara' },
          { user_id: '222', verdict: 'sin_cara' },
        ],
      };
    },
  };
  const d = await reunirInforme(db, 'professional', new Map(), new Set(['111', '222']));
  assert.deepEqual(d.moderacion?.candidatos, ['111'], 'el rechazado (222) deja de ser candidato');
  const texto = construirInforme(d);
  assert.match(texto, /candidatos \(1\):\n {2}- 111 — sin_cara — confirmado \(expulsion proxima pasada\)/);
  assert.ok(!texto.slice(texto.indexOf('candidatos (1):')).includes('222'), 'el rechazado no sale en la seccion');
});

// INFRA-1777: el miembro anulado a mano (dueno: ignorar) no es candidato del
// informe aunque su ultimo veredicto siga sin_cara; la moderacion lo omite.
test('INFRA-1777: quien tiene anulacion_manual no sale en candidatos del informe', async () => {
  const db: EstadoDb = {
    query: async sql => {
      if (sql.includes('savage_actions')) {
        if (sql.includes('date_trunc')) return { rows: [] };
        return {
          rows: [
            { user_id: '1246701575', action: 'dm', at: '2026-11-25T06:42:03Z', confirmed: false, motivo: null },
            { user_id: '1246701575', action: 'ban', at: '2026-11-25T06:42:04Z', confirmed: false, motivo: null },
            { user_id: '1246701575', action: 'cancelacion', at: '2026-11-30T00:02:57Z', confirmed: false, motivo: 'dueno: ignorar' },
            { user_id: '1246701575', action: 'omitido', at: '2026-12-20T05:41:44Z', confirmed: false, motivo: 'anulacion_manual' },
            { user_id: '721652387', action: 'dm', at: '2026-12-19T05:54:00Z', confirmed: false, motivo: null },
            { user_id: '721652387', action: 'candidato', at: '2026-12-19T05:54:01Z', confirmed: false, motivo: 'sin_cara' },
          ],
        };
      }
      return {
        rows: [
          { user_id: '1246701575', verdict: 'sin_cara' },
          { user_id: '721652387', verdict: 'sin_cara' },
        ],
      };
    },
  };
  const d = await reunirInforme(db, 'professional', new Map(), new Set(['1246701575', '721652387']));
  assert.deepEqual(d.moderacion?.candidatos, ['721652387'], 'el anulado (1246701575) no es candidato');
  const texto = construirInforme(d);
  assert.match(texto, /moderacion \(candidatos=1 avisados=1 expulsados=0\)/);
  assert.match(texto, /candidatos \(1\):\n {2}- 721652387 — sin_cara — pendiente de confirmacion de Dani/);
  assert.ok(!texto.slice(texto.indexOf('candidatos (1):')).includes('1246701575'), 'el anulado no sale en la seccion');
});

test('C3 (INFRA-1561): sin lista de participantes el apartado de moderacion se omite (no se inventa)', async () => {
  const db: EstadoDb = { query: async () => ({ rows: [] }) };
  const d = await reunirInforme(db, 'professional', new Map());
  assert.equal(d.moderacion, undefined);
  assert.ok(!construirInforme(d).includes('moderacion'));
});

test('INFRA-1777: el informe va a cada destino en orden y un fallo no impide el siguiente', async () => {
  const enviados: string[] = [];
  const cliente = (status: number) =>
    new ConnectorClient({
      baseUrl: 'http://x/api/v1',
      sharedSecret: 's',
      fetchImpl: async (url, init) => {
        enviados.push(`${url} ${String(init?.body)}`);
        return { status, text: async () => '{}' } as never;
      },
    });
  const caido = cliente(500);
  const ok = cliente(200);
  await assert.rejects(
    enviarADestinos(
      [
        { cliente: caido, chat: async () => '33285833' },
        { cliente: ok, chat: async () => { throw new Error('sin chat'); } },
        { cliente: ok, chat: async () => '-1003863786655' },
      ],
      'INFORME'
    ),
    /2\/3 destinos fallaron/
  );
  assert.deepEqual(enviados, [
    'http://x/api/v1/messages/33285833 {"text":"INFORME"}',
    'http://x/api/v1/messages/-1003863786655 {"text":"INFORME"}',
  ]);
});

test('INFRA-1777: cada cuenta sale con id, nombre visible y @username; el bot 8425738595 no sale', async () => {
  const db: EstadoDb = {
    query: async sql => {
      if (sql.includes('savage_actions')) return { rows: [] };
      return {
        rows: [
          { user_id: '111', verdict: 'sin_cara' },
          { user_id: '222', verdict: 'dudoso' },
          { user_id: '8425738595', verdict: 'sin_cara' },
        ],
      };
    },
  };
  const nombres = nombresDe([
    { id: '111', firstName: 'Ana', lastName: 'Ruiz', username: 'anar', isBot: false },
    { id: '222', firstName: 'Bea', lastName: null, username: null, isBot: false },
    { id: '8425738595', firstName: 'Sauvage', lastName: null, username: 'sauvageadminbot', isBot: true },
  ]);
  const d = await reunirInforme(db, 'professional', nombres, new Set(['111', '222', '8425738595']));
  assert.equal(d.auditados, 2, 'el bot no cuenta');
  assert.deepEqual(d.incumplidores, ['111 (Ana Ruiz @anar)']);
  assert.deepEqual(d.ambiguedades, ['222 (Bea)']);
  const texto = construirInforme(d);
  assert.match(texto, /candidatos sin accion \(1\):\n {2}- 111 \(Ana Ruiz @anar\)/);
  assert.match(texto, /candidatos \(1\):\n {2}- 111 \(Ana Ruiz @anar\) — sin_cara — pendiente de confirmacion de Dani/);
  assert.ok(!texto.includes('8425738595') && !texto.includes('sauvageadminbot'), 'el bot no aparece');
});

// INFRA-1777 (15-12): el informe salio con total=230 porque contaba los
// veredictos de hoy y el barrido no habia terminado; el grupo tenia 344.
test('INFRA-1777: el total es el que declara Telegram, no el de auditados de hoy', async () => {
  const filas = Array.from({ length: 230 }, (_, i) => ({ user_id: String(i), verdict: 'cara' }));
  const db: EstadoDb = { query: async sql => ({ rows: sql.includes('savage_actions') ? [] : filas }) };
  const enGrupo = new Set(Array.from({ length: 344 }, (_, i) => String(i)));
  const d = await reunirInforme(db, 'professional', new Map(), enGrupo, 344);
  assert.equal(d.total, 344);
  assert.equal(d.auditados, 230);
  assert.equal(d.incompleta, undefined);
  assert.match(construirInforme(d), /^Informe Sauvage .* total=344 auditados=230$/m);
});

test('INFRA-1777: una lista leida que no cuadra con el total declarado sale marcada en la cabecera', async () => {
  const db: EstadoDb = { query: async () => ({ rows: [] }) };
  const enGrupo = new Set(Array.from({ length: 190 }, (_, i) => String(i)));
  const d = await reunirInforme(db, 'professional', new Map(), enGrupo, 344);
  assert.equal(d.total, 344);
  assert.match(
    construirInforme(d),
    /^Informe Sauvage .* total=344 auditados=0 · LECTURA INCOMPLETA \(leidos=190 de 344\)$/m
  );
});

// INFRA-1831: un fallo tecnico de descarga no es una ambiguedad del modelo;
// va a pendientes con su causa, y solo el dudoso real del modelo queda en
// ambiguedades.
test('INFRA-1831: los fallos de descarga van a pendientes con su causa y no a ambiguedades', async () => {
  const db: EstadoDb = {
    query: async sql => {
      if (sql.includes('savage_actions')) return { rows: [] };
      if (sql.includes('date_trunc')) assert.match(sql, /raw_text/, 'auditadosDesde lee la causa guardada');
      return {
        rows: [
          { user_id: '1055788859', verdict: 'no_auditar', raw_text: 'bot: sin foto visible (404); personal: sin foto visible (404)' },
          { user_id: '2', verdict: 'no_auditar', raw_text: 'fotos de perfil no visibles por privacidad (403)' },
          { user_id: '3', verdict: 'no_auditar', raw_text: 'descarga de fotos cortada por el plazo del conector (504)' },
          { user_id: '4', verdict: 'no_auditar', raw_text: 'vision_http_500 :: {"error":"x"}' },
          { user_id: '5', verdict: 'dudoso', raw_text: 'foto 1/2: {"veredicto": "dudoso"}' },
        ],
      };
    },
  };
  const nombres = new Map([['1055788859', 'Cb @cb2018']]);
  const d = await reunirInforme(db, 'professional', nombres, new Set(['1055788859', '2', '3', '4', '5']));
  assert.deepEqual(d.pendientes, [
    '1055788859 (Cb @cb2018) — bot: sin foto visible (404); personal: sin foto visible (404)',
    '2 — fotos de perfil no visibles por privacidad (403)',
    '3 — descarga de fotos cortada por el plazo del conector (504)',
    '4 — vision_http_500 :: {"error":"x"}',
  ]);
  assert.deepEqual(d.ambiguedades, ['5'], 'solo el dudoso real del modelo');
  const texto = construirInforme(d);
  assert.match(texto, /^pendientes \(4\):$/m);
  assert.match(texto, /^ambiguedades \(1\):$/m);
});


// INFRA-1831: Telegram rechaza un mensaje de mas de 4096 caracteres (el
// informe del 22-12 midio 5974 y los dos destinos dieron 500); se trocea.
test('INFRA-1831: un informe largo se envia en varios mensajes de <= 4000 caracteres', async () => {
  const lineas = Array.from({ length: 220 }, (_, i) => `  - ${i} miembro de prueba con nombre y apellido largo @usuario`);
  const texto = ['Informe Sauvage', ...lineas].join('\n');
  assert.ok(texto.length > 4096, `el texto de prueba debe superar 4096 (mide ${texto.length})`);
  const enviados: string[] = [];
  const cliente = new ConnectorClient({
    baseUrl: 'http://x/api/v1',
    sharedSecret: 's',
    fetchImpl: async (url, init) => {
      enviados.push(String(init?.body));
      return { status: 200, text: async () => '{}' } as never;
    },
  });
  await enviarInforme(cliente, '33285833', texto);
  const partes = enviados.map(b => (JSON.parse(b) as { text: string }).text);
  assert.ok(partes.length >= 2, 'se manda en mas de un mensaje');
  assert.ok(partes.every(p => p.length <= 4000), 'ninguna parte supera el tope');
  assert.equal(partes.join('\n'), texto, 'el texto se conserva entero y en orden');
});
