import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditadosHoy, cargarEstado, estadoCandidato, guardarVeredicto, type Accion, type EstadoDb } from './estado';

// C6: la pasada arranca cargando el estado previo y lo dice con esta linea.
test('cargarEstado loggea `estado cargado: N veredictos previos`', async () => {
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };
  try {
    const db: EstadoDb = { query: async () => ({ rows: [{ n: 347 }] }) };
    const n = await cargarEstado(db);
    assert.equal(n, 347);
  } finally {
    console.log = original;
  }
  assert.deepEqual(logs, ['estado cargado: 347 veredictos previos']);
});

test('auditadosHoy devuelve el conjunto de ids del dia (reanudacion tras pod matado)', async () => {
  let sqlVista = '';
  const db: EstadoDb = {
    query: async (sql, params) => {
      sqlVista = sql;
      assert.deepEqual(params, ['professional']);
      return { rows: [{ user_id: '10' }, { user_id: '20' }] };
    },
  };
  const hoy = await auditadosHoy(db, 'professional');
  assert.deepEqual([...hoy], ['10', '20']);
  assert.match(sqlVista, /date_trunc\('day', now\(\)\)/);
});

test('guardarVeredicto escribe cuenta, miembro, veredicto y texto bruto', async () => {
  let sqlVista = '';
  let paramsVistas: unknown[] = [];
  const db: EstadoDb = {
    query: async (sql, params) => {
      sqlVista = sql;
      paramsVistas = params ?? [];
      return { rows: [] };
    },
  };
  await guardarVeredicto(db, {
    account: 'professional',
    userId: '42',
    verdict: 'no_auditar',
    rawText: 'vision_http_504 :: Gateway Timeout',
  });
  assert.match(sqlVista, /INSERT INTO savage_verdicts/);
  assert.deepEqual(paramsVistas, ['professional', '42', 'no_auditar', 'vision_http_504 :: Gateway Timeout']);
});


const A = (action: string, extra: Partial<Accion> = {}): Accion => ({
  userId: '100',
  action,
  at: '2026-12-01T00:00:00.000Z',
  confirmed: false,
  motivo: null,
  ...extra,
});

test('estadoCandidato: sin filas → sin; candidato solo → pendiente; decision tras candidato → confirmada/rechazada', () => {
  assert.equal(estadoCandidato([]), 'sin');
  assert.equal(estadoCandidato([A('candidato')]), 'pendiente');
  assert.equal(
    estadoCandidato([A('candidato'), A('decision', { confirmed: true, at: '2026-12-02T00:00:00.000Z' })]),
    'confirmada'
  );
  assert.equal(
    estadoCandidato([A('candidato'), A('decision', { confirmed: false, at: '2026-12-02T00:00:00.000Z' })]),
    'rechazada'
  );
});

test('INFRA-2496: un «dejar» (decision=false) sin candidato previo cierra el caso como rechazada', () => {
  assert.equal(estadoCandidato([A('decision', { confirmed: false })]), 'rechazada');
});

test('INFRA-2496: un caso cumplido (pendiente/cumplido) queda cerrado aunque no haya decision', () => {
  assert.equal(
    estadoCandidato([
      A('candidato'),
      A('pendiente', { motivo: 'cumplido', at: '2026-12-02T00:00:00.000Z' }),
    ]),
    'sin'
  );
  // Un candidato nuevo posterior a la cara vuelve a abrir el caso.
  assert.equal(
    estadoCandidato([
      A('candidato'),
      A('pendiente', { motivo: 'cumplido', at: '2026-12-02T00:00:00.000Z' }),
      A('candidato', { at: '2026-12-10T00:00:00.000Z' }),
    ]),
    'pendiente'
  );
});
