import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aplicarVeredictos, filtrarVeredictos, idsEnDudaDesdeLog } from './veredicto';
import type { EstadoDb } from './estado';

test('idsEnDudaDesdeLog: solo dudoso/no_auditar de la pasada, nunca los ya decididos', () => {
  const log = [
    'cargando...',
    'veredicto ID=100 verdict=cara',
    'veredicto ID=200 verdict=sin_cara',
    'veredicto ID=300 verdict=dudoso',
    'veredicto ID=400 verdict=no_auditar',
    'barrido total=4 auditados=2 no_auditados=2',
  ].join('\n');
  assert.deepEqual([...idsEnDudaDesdeLog(log)].sort(), ['300', '400']);
});

test('INFRA-2496: la salida de la IA se trata como dato: descarta invalidas, ids no dudosos y veredictos no permitidos', async () => {
  const permitidos = new Set(['300', '400']);
  const lineas = [
    '{"id":"300","verdict":"cara","raw":"ok"}',
    '{"id":"999","verdict":"cara","raw":"id que no dejo la pasada"}',
    '{"id":"400","verdict":"no_auditar","raw":"veredicto no permitido"}',
    'no es json',
    '',
    '{"id":"400","verdict":"sin_cara"}',
    '{"verdict":"cara"}',
    '[1,2,3]',
  ];
  const r = filtrarVeredictos(lineas, permitidos);
  assert.deepEqual(
    r.aceptados.map(a => [a.id, a.verdict]),
    [['300', 'cara'], ['400', 'sin_cara']]
  );
  const d = r.descartes.join('\n');
  assert.match(d, /linea=2 ID=999 motivo=no_dudoso_hoy/);
  assert.match(d, /linea=3 ID=400 motivo=verdict_invalido/);
  assert.match(d, /linea=4 motivo=json_invalido/);
  assert.match(d, /linea=7 motivo=campos_invalidos/);
  assert.match(d, /linea=8 motivo=forma_invalida/);
  assert.equal(r.descartes.length, 5, 'una linea apuntada por cada descarte');

  const guardados: unknown[] = [];
  const logs: string[] = [];
  const logReal = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.join(' ')); };
  try {
    const db: EstadoDb = {
      query: async (sql, params) => {
        assert.match(sql, /INSERT INTO savage_verdicts/);
        guardados.push(params);
        return { rows: [] };
      },
    };
    await aplicarVeredictos(db, 'professional', r);
  } finally {
    console.log = logReal;
  }
  assert.deepEqual(guardados, [
    ['professional', '300', 'cara', 'ok'],
    ['professional', '400', 'sin_cara', 'decidido por la sesion de opencode'],
  ]);
  assert.equal(logs.filter(l => l.startsWith('veredicto-agente descartado')).length, 5);
  assert.equal(logs.filter(l => l.startsWith('veredicto-agente ID=')).length, 2);
});
