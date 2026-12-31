import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectorClient } from './connector-client';
import { entregarInforme, identidadesDe, reunirArtefacto, type Identidad } from './informe';
import { construirArtefacto } from './artefacto';
import type { EstadoDb } from './estado';

interface BdFalsa {
  filas?: Array<Record<string, unknown>>;
  reingresos?: string[];
  acciones?: Array<Record<string, unknown>>;
  mensajes?: Array<Record<string, unknown>>;
}

/** BD falsa con la forma de las consultas de reunirArtefacto. */
function dbInforme(o: BdFalsa): EstadoDb {
  return {
    query: async (sql: string) => {
      if (sql.includes('FROM messages')) return { rows: o.mensajes ?? [] };
      if (sql.includes('FROM savage_actions') && sql.includes('date_trunc')) {
        return { rows: (o.reingresos ?? []).map(user_id => ({ user_id })) };
      }
      if (sql.includes('FROM savage_actions')) return { rows: o.acciones ?? [] };
      if (sql.includes('FROM savage_verdicts')) {
        if (sql.includes('date_trunc')) return { rows: o.filas ?? [] };
        return { rows: o.filas ?? [] };
      }
      return { rows: [] };
    },
  };
}

const identidades: Map<string, Identidad> = identidadesDe([
  { id: '111', firstName: 'Ana', lastName: 'Ruiz', username: 'anar', isBot: false },
  { id: '222', firstName: 'Bea', lastName: null, username: null, isBot: false },
  {
    id: '8425738595',
    firstName: 'Sauvage',
    lastName: null,
    username: 'sauvageadminbot',
    isBot: true,
  },
]);

test('reunirArtefacto clasifica por veredicto y cuadra total con el declarado', async () => {
  const db = dbInforme({
    filas: [
      { user_id: '1', verdict: 'cara' },
      { user_id: '2', verdict: 'sin_cara', raw_text: '{"veredicto":"sin_cara"}' },
      {
        user_id: '3',
        verdict: 'no_auditar',
        raw_text: 'fotos de perfil no visibles por privacidad (403)',
      },
      { user_id: '4', verdict: 'dudoso', raw_text: 'foto 1/2: {"veredicto":"dudoso"}' },
      { user_id: '5', verdict: 'sin_cara', raw_text: 'foto 1/2: {"veredicto":"sin_cara"}' },
      { user_id: '8425738595', verdict: 'sin_cara', raw_text: 'bot' },
    ],
    reingresos: ['7'],
  });
  const enGrupo = new Set(['1', '2', '3', '4', '5', '7', '8425738595']);
  const m = await reunirArtefacto(db, 'professional', identidades, enGrupo, 7);
  assert.equal(m.total, 7);
  assert.equal(m.auditados, 5, 'el bot excluido no cuenta');
  assert.equal(m.incompleta, undefined);
  assert.deepEqual(
    m.incumplidores.map(e => e.persona.id),
    ['2', '5']
  );
  assert.deepEqual(m.incumplidores[0].persona.motivo, '{"veredicto":"sin_cara"}');
  assert.deepEqual(
    m.reingresos.map(e => e.persona.id),
    ['7']
  );
  assert.deepEqual(
    m.pendientes.map(e => e.motivo),
    ['fotos de perfil no visibles por privacidad (403)']
  );
  assert.deepEqual(
    m.ambiguedades.map(e => e.motivo),
    ['foto 1/2: {"veredicto":"dudoso"}']
  );
  assert.equal(m.ambiguedades[0].persona.decisiva, 1);
});

test('INFRA-1777: una lista leida que no cuadra con el total declarado sale marcada', async () => {
  const db = dbInforme({ filas: [] });
  const enGrupo = new Set(Array.from({ length: 190 }, (_, i) => String(i)));
  const m = await reunirArtefacto(db, 'professional', new Map(), enGrupo, 344);
  assert.equal(m.total, 344);
  assert.equal(m.incompleta, 'leidos=190 de 344');
  assert.match(construirArtefacto(m), /LECTURA INCOMPLETA \(leidos=190 de 344\)/);
});

test('INFRA-1561 C3: moderacion lleva candidatos, avisados, expulsados y sin accion', async () => {
  const db = dbInforme({
    filas: [
      { user_id: '721652387', verdict: 'sin_cara', raw_text: 'sin_cara' },
      { user_id: '6468280801', verdict: 'sin_cara', raw_text: 'sin_cara' },
      { user_id: '999', verdict: 'cara' },
    ],
    acciones: [
      {
        user_id: '6468280801',
        action: 'dm',
        at: '2026-11-23T06:20:21Z',
        confirmed: false,
        motivo: null,
      },
    ],
  });
  const m = await reunirArtefacto(
    db,
    'professional',
    new Map(),
    new Set(['721652387', '6468280801', '999'])
  );
  assert.equal(m.moderacion?.candidatos, 2);
  assert.equal(m.moderacion?.avisados, 1);
  assert.equal(m.moderacion?.expulsados, 0);
  assert.deepEqual(
    m.moderacion?.sinAccion.map(e => e.persona.id),
    ['721652387']
  );
  assert.deepEqual(
    m.moderacion?.candidatosDetalle.map(e => e.persona.id),
    ['721652387', '6468280801']
  );
  assert.equal(m.moderacion?.candidatosDetalle[0].nota, 'pendiente de confirmacion de Dani');
});

test('INFRA-1756: el candidato rechazado deja de ser candidato y el confirmado se marca', async () => {
  const db = dbInforme({
    filas: [
      { user_id: '111', verdict: 'sin_cara', raw_text: 'sin_cara' },
      { user_id: '222', verdict: 'sin_cara', raw_text: 'sin_cara' },
    ],
    acciones: [
      {
        user_id: '111',
        action: 'candidato',
        at: '2026-12-11T06:30:01Z',
        confirmed: false,
        motivo: 'sin_cara',
      },
      {
        user_id: '111',
        action: 'decision',
        at: '2026-12-11T12:00:00Z',
        confirmed: true,
        motivo: 'dani',
      },
      {
        user_id: '222',
        action: 'candidato',
        at: '2026-12-11T06:30:03Z',
        confirmed: false,
        motivo: 'sin_cara',
      },
      {
        user_id: '222',
        action: 'decision',
        at: '2026-12-11T12:00:00Z',
        confirmed: false,
        motivo: 'dani',
      },
    ],
  });
  const m = await reunirArtefacto(db, 'professional', new Map(), new Set(['111', '222']));
  assert.deepEqual(
    m.moderacion?.candidatosDetalle.map(e => e.persona.id),
    ['111']
  );
  assert.equal(m.moderacion?.candidatosDetalle[0].nota, 'confirmado (expulsion proxima pasada)');
  assert.match(construirArtefacto(m), /confirmado \(expulsion proxima pasada\)/);
});

test('INFRA-1777: quien tiene anulacion_manual no sale en candidatos', async () => {
  const db = dbInforme({
    filas: [
      { user_id: '1246701575', verdict: 'sin_cara', raw_text: 'sin_cara' },
      { user_id: '721652387', verdict: 'sin_cara', raw_text: 'sin_cara' },
    ],
    acciones: [
      {
        user_id: '1246701575',
        action: 'cancelacion',
        at: '2026-11-30T00:02:57Z',
        confirmed: false,
        motivo: 'dueno: ignorar',
      },
      {
        user_id: '721652387',
        action: 'candidato',
        at: '2026-12-19T05:54:01Z',
        confirmed: false,
        motivo: 'sin_cara',
      },
    ],
  });
  const m = await reunirArtefacto(
    db,
    'professional',
    new Map(),
    new Set(['1246701575', '721652387'])
  );
  assert.equal(m.moderacion?.candidatos, 1);
  assert.deepEqual(
    m.moderacion?.candidatosDetalle.map(e => e.persona.id),
    ['721652387']
  );
});

// INFRA-1827 criterio 2: por persona, nombre y @username, notificacion (cual y
// cuando) y si nos ha hablado, leidos de savage_actions y messages.
test('INFRA-1827: notificacion y si nos ha hablado salen de las tablas y llegan al artifact', async () => {
  const db = dbInforme({
    filas: [
      {
        user_id: '111',
        verdict: 'sin_cara',
        raw_text: 'foto 1/1: {"veredicto":"sin_cara","motivo":"pelo"}',
      },
    ],
    reingresos: [],
    acciones: [
      { user_id: '111', action: 'dm', at: '2026-12-11T06:30:00Z', confirmed: false, motivo: null },
      {
        user_id: '111',
        action: 'link',
        at: '2026-12-12T06:30:00Z',
        confirmed: false,
        motivo: null,
      },
    ],
    mensajes: [
      {
        raw_id: 'tg_111',
        total: 3,
        ultimo: '2026-12-12T07:00:00Z',
        textos: ['hola, ya la cambie', 'gracias'],
      },
    ],
  });
  const m = await reunirArtefacto(db, 'professional', identidades, new Set(['111']));
  const p = m.incumplidores[0].persona;
  assert.equal(p.nombre, 'Ana Ruiz');
  assert.equal(p.username, '@anar');
  assert.deepEqual(
    p.notificaciones.map(n => n.accion),
    ['dm', 'link']
  );
  assert.equal(p.hablado.total, 3);
  assert.deepEqual(p.hablado.textos, ['hola, ya la cambie', 'gracias']);
  p.fotos = ['QUJD'];
  const html = construirArtefacto(m);
  assert.match(html, /Ana Ruiz @anar/);
  assert.match(html, /data:image\/jpeg;base64,QUJD/);
  assert.match(html, /Guia por DM — 2026-12-11 06:30 UTC/);
  assert.match(html, /Enlace de invitacion por DM — 2026-12-12 06:30 UTC/);
  assert.match(html, /Nos ha hablado/);
  assert.match(html, /Si — 3 mensajes/);
});

function clienteFalso(
  llamadas: Array<{ url: string; body: string }>,
  status = 200
): ConnectorClient {
  return new ConnectorClient({
    baseUrl: 'http://x/api/v1',
    sharedSecret: 's',
    fetchImpl: async (url, init) => {
      llamadas.push({ url, body: String(init?.body ?? '') });
      return { status, text: async () => '{}' } as never;
    },
  });
}

// INFRA-1827 criterio 1: se entrega solo al DM privado de Dani (33285833) y
// nunca al grupo de admins (-1003863786655).
test('INFRA-1827: el informe diario se entrega solo al DM de Dani y no al grupo de admins', async () => {
  const llamadas: Array<{ url: string; body: string }> = [];
  const r = await entregarInforme({
    pro: clienteFalso(llamadas),
    chatDani: '33285833',
    html: '<!doctype html><h1>Informe</h1>',
    titulo: 'Informe Sauvage 2026-12-18',
    publicar: async () => ({
      url: 'https://artifacts.e-dani.com/informe-sauvage-2026-12-18-abcd1234',
    }),
  });
  assert.equal(r.url, 'https://artifacts.e-dani.com/informe-sauvage-2026-12-18-abcd1234');
  assert.deepEqual(
    llamadas.map(l => l.url),
    ['http://x/api/v1/messages/33285833']
  );
  assert.match(
    llamadas[0].body,
    /https:\/\/artifacts\.e-dani\.com\/informe-sauvage-2026-12-18-abcd1234/
  );
  assert.ok(
    !llamadas.some(l => l.body.includes('-1003863786655') || l.url.includes('-1003863786655'))
  );
});

// INFRA-1827 criterio 5: fallo de publicacion o de envio deja linea en el log.
test('INFRA-1827: un fallo de publicacion deja linea en el log y no envia nada', async () => {
  const llamadas: Array<{ url: string; body: string }> = [];
  const errores: string[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => errores.push(a.join(' '));
  try {
    await assert.rejects(
      entregarInforme({
        pro: clienteFalso(llamadas),
        chatDani: '33285833',
        html: '<h1>x</h1>',
        titulo: 'Informe Sauvage 2026-12-18',
        publicar: async () => {
          throw new Error('S3 caido');
        },
      }),
      /S3 caido/
    );
  } finally {
    console.error = real;
  }
  assert.equal(llamadas.length, 0, 'sin publicacion no hay ningun mensaje');
  assert.ok(
    errores.some(l => l.includes('publicacion del artifact fallo') && l.includes('S3 caido'))
  );
  assert.ok(!llamadas.some(l => l.body.includes('-1003863786655')));
});

test('INFRA-1827: un fallo del DM deja linea en el log y no envia al grupo', async () => {
  const llamadas: Array<{ url: string; body: string }> = [];
  const errores: string[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => errores.push(a.join(' '));
  try {
    await assert.rejects(
      entregarInforme({
        pro: clienteFalso(llamadas, 500),
        chatDani: '33285833',
        html: '<h1>x</h1>',
        titulo: 'Informe Sauvage 2026-12-18',
        publicar: async () => ({ url: 'https://artifacts.e-dani.com/x-abcd1234' }),
      }),
      /envio al DM 33285833 fallo status=500/
    );
  } finally {
    console.error = real;
  }
  assert.deepEqual(
    llamadas.map(l => l.url),
    ['http://x/api/v1/messages/33285833']
  );
  assert.ok(errores.some(l => l.includes('envio al DM 33285833 fallo')));
  assert.ok(!llamadas.some(l => l.body.includes('-1003863786655')));
});
