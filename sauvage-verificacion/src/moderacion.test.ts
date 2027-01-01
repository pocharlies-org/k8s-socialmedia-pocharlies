import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  configModeracionDesdeEntorno,
  crearApiModeracion,
  ejecutarModeracion,
  type ConfigModeracion,
  type ModerationApi,
  type ResultadoModeracion,
} from './moderacion';
import type { EstadoDb } from './estado';
import type { Veredicto } from './vision';
import type { FetchFn } from './connector-client';

interface FilaAccion {
  user_id: string;
  action: string;
  at: string;
  confirmed: boolean;
  motivo: string | null;
}

function fakeDb(opts: {
  veredictos: Array<[string, Veredicto]>;
  acciones?: FilaAccion[];
  reloj?: () => string;
}) {
  const acciones: FilaAccion[] = (opts.acciones ?? []).map(a => ({ ...a }));
  const veredictos: Array<[string, Veredicto]> = [...opts.veredictos];
  const db: EstadoDb = {
    query: async (sql, params) => {
      if (sql.includes('INSERT INTO savage_actions')) {
        acciones.push({
          user_id: String(params?.[0]),
          action: String(params?.[1]),
          at: (opts.reloj ?? (() => new Date().toISOString()))(),
          confirmed: Boolean(params?.[2]),
          motivo: (params?.[3] as string | undefined) ?? null,
        });
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO savage_verdicts')) {
        veredictos.push([String(params?.[1]), params?.[2] as Veredicto]);
        return { rows: [] };
      }
      if (sql.includes('FROM savage_actions')) {
        return { rows: acciones.map(a => ({ ...a })) };
      }
      if (sql.includes('FROM savage_verdicts')) {
        return { rows: veredictos.map(([u, v]) => ({ user_id: u, verdict: v })) };
      }
      throw new Error(`sql no esperado: ${sql}`);
    },
  };
  return { db, acciones, veredictos };
}

interface OpcionesApi {
  enGrupo: string[];
  admins?: string[];
  reauditoria?: Record<string, Veredicto>;
  addMissing?: boolean;
  dentroTrasAdd?: boolean;
  link?: string;
  dmFalla?: string[];
  banFalla?: string[];
  banError?: Record<string, string>;
}

function fakeApi(o: OpcionesApi) {
  const ops: string[] = [];
  const dms: Array<{ userId: string; texto: string }> = [];
  const api: ModerationApi = {
    participantes: async () => ({
      ids: new Set(o.enGrupo),
      admins: new Set(o.admins ?? []),
    }),
    async reauditar(userId) {
      ops.push(`reauditar:${userId}`);
      const v = o.reauditoria?.[userId] ?? 'no_auditar';
      return { verdict: v, rawText: `reaudita=${v}` };
    },
    async dm(userId, texto) {
      ops.push(`dm:${userId}`);
      if (o.dmFalla?.includes(userId)) throw new Error(`dm fallo status=500 ID=${userId}`);
      dms.push({ userId, texto });
    },
    async ban(userId) {
      ops.push(`ban:${userId}`);
      if (o.banFalla?.includes(userId)) throw new Error(`ban fallo status=503 ID=${userId}`);
      if (o.banError?.[userId]) throw new Error(o.banError[userId]);
    },
    async unban(userId) {
      ops.push(`unban:${userId}`);
    },
    async add(userId) {
      ops.push(`add:${userId}`);
      return { missing: o.addMissing === true };
    },
    async inviteLink() {
      ops.push('invite-export');
      return o.link ?? 'https://t.me/+TEST';
    },
    async esParticipante(userId) {
      ops.push(`participants:${userId}`);
      return o.dentroTrasAdd === true;
    },
  };
  return { api, ops, dms };
}

const cfg: ConfigModeracion = {
  moderation: true,
  group: '-1003365295248',
  account: 'professional',
  connectorProUrl: 'http://connector.invalid/api/v1',
  connectorPersonalUrl: 'http://personal.invalid/api/v1',
  connectorSecret: 's',
  litellmUrl: 'http://litellm.invalid/v1/chat/completions',
  litellmKey: 'k',
  visionModel: 'm',
  promptVision: 'p',
};

async function conLogs(fn: () => Promise<void>): Promise<string[]> {
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.join(' '));
  };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return logs;
}

const T = (action: string, extra: Partial<FilaAccion> = {}): FilaAccion => ({
  user_id: '0',
  action,
  at: '2026-12-01T10:00:00.000Z',
  confirmed: false,
  motivo: null,
  ...extra,
});

// ————— Bandera y configuracion —————

test('SAUVAGE_MODERATION off: no toca a nadie ni llama a la API', async () => {
  const { db, acciones } = fakeDb({ veredictos: [['100', 'sin_cara']] });
  const { api, ops } = fakeApi({ enGrupo: ['100'] });
  const res = await ejecutarModeracion({ ...cfg, moderation: false }, db, api);
  assert.equal(res.off, true);
  assert.deepEqual(ops, []);
  assert.deepEqual(acciones, []);
});

test('config: con la bandera on exige OPENAI_API_KEY; sin el no arranca', () => {
  assert.throws(
    () =>
      configModeracionDesdeEntorno({
        SAUVAGE_MODERATION: 'on',
        CONNECTOR_SHARED_SECRET: 's',
        DATABASE_URL: 'postgres://x',
      }),
    /OPENAI_API_KEY/
  );
  const c = configModeracionDesdeEntorno({
    SAUVAGE_MODERATION: 'on',
    CONNECTOR_SHARED_SECRET: 's',
    DATABASE_URL: 'postgres://x',
    OPENAI_API_KEY: 'k',
  });
  assert.equal(c.moderation, true);
});

// ————— INFRA-2496: sin decision de Dani, CERO llamadas externas —————

test('INFRA-2496: bandera on y sin decision → zero send/ban/unban/add/invite-export; solo candidato', async () => {
  const { db, acciones } = fakeDb({
    veredictos: [
      ['100', 'sin_cara'],
      ['101', 'sin_cara'],
      ['102', 'dudoso'],
      ['103', 'no_auditar'],
    ],
    acciones: [T('ban', { user_id: '200', at: '2026-11-01T00:00:00.000Z' })],
  });
  // 200 esta expulsado (fuera del grupo) y sin decision posterior al ban.
  const { api, ops } = fakeApi({ enGrupo: ['100', '101', '102', '103'] });
  const res = await ejecutarModeracion(cfg, db, api);
  assert.deepEqual(ops, [], 'ninguna llamada externa sin decision');
  assert.equal(res.ban, 0);
  assert.equal(res.dm, 0);
  assert.equal(res.candidatos, 2);
  assert.deepEqual(
    acciones.filter(a => a.action === 'candidato').map(a => a.user_id).sort(),
    ['100', '101']
  );
  assert.equal(acciones.filter(a => a.action === 'ban').length, 1, 'solo el ban historico de 200');
  assert.ok(!acciones.some(a => ['unban', 'add', 'link'].includes(a.action)));
});

test('decision confirmada posterior al candidato → SOLO el ban de esa persona, sin DM ni guia', async () => {
  const { db, acciones } = fakeDb({
    veredictos: [['100', 'sin_cara'], ['101', 'sin_cara']],
    acciones: [
      T('candidato', { user_id: '100', at: '2026-12-01T00:00:00.000Z', motivo: 'sin_cara' }),
      T('candidato', { user_id: '101', at: '2026-12-01T00:00:00.000Z', motivo: 'sin_cara' }),
      T('decision', { user_id: '100', at: '2026-12-02T00:00:00.000Z', confirmed: true }),
    ],
  });
  const { api, ops, dms } = fakeApi({ enGrupo: ['100', '101'] });
  const res = await ejecutarModeracion(cfg, db, api);
  assert.deepEqual(ops, ['ban:100']);
  assert.deepEqual(dms, []);
  assert.equal(res.ban, 1);
  assert.equal(acciones.filter(a => a.action === 'ban').length, 1);
});

test('decision rechazada (aunque no hubiera fila candidato) → omitido rechazado, sin llamadas', async () => {
  const { db, acciones } = fakeDb({
    veredictos: [['100', 'sin_cara']],
    acciones: [T('decision', { user_id: '100', at: '2026-12-02T00:00:00.000Z', confirmed: false })],
  });
  const { api, ops } = fakeApi({ enGrupo: ['100'] });
  const res = await ejecutarModeracion(cfg, db, api);
  assert.deepEqual(ops, []);
  assert.equal(res.omitidos, 1);
  assert.ok(acciones.some(a => a.user_id === '100' && a.action === 'omitido' && a.motivo === 'rechazado'));
});

test('INFRA-2496: candidato y «dejar» de Dani (cumplido) cierra el caso aunque no haya decision', async () => {
  const { db, acciones } = fakeDb({
    veredictos: [['100', 'sin_cara']],
    acciones: [
      T('candidato', { user_id: '100', at: '2026-12-01T00:00:00.000Z', motivo: 'sin_cara' }),
      T('pendiente', { user_id: '100', at: '2026-12-02T00:00:00.000Z', motivo: 'cumplido' }),
    ],
  });
  const { api, ops } = fakeApi({ enGrupo: ['100'] });
  await ejecutarModeracion(cfg, db, api);
  assert.deepEqual(ops, []);
  assert.equal(
    acciones.filter(a => a.action === 'candidato' && a.at > '2026-12-02').length,
    1,
    'un incumplimiento nuevo tras el cierre vuelve a abrir candidato'
  );
});

test('cara con caso abierto → pendiente/cumplido sin llamadas; dudoso/no_auditar no se tocan', async () => {
  const { db, acciones } = fakeDb({
    veredictos: [['100', 'cara'], ['101', 'dudoso'], ['102', 'no_auditar']],
    acciones: [T('candidato', { user_id: '100', at: '2026-12-01T00:00:00.000Z', motivo: 'sin_cara' })],
  });
  const { api, ops } = fakeApi({ enGrupo: ['100', '101', '102'] });
  await ejecutarModeracion(cfg, db, api);
  assert.deepEqual(ops, []);
  assert.ok(acciones.some(a => a.user_id === '100' && a.action === 'pendiente' && a.motivo === 'cumplido'));
});

test('administradores, @SauvagePunisherBot y bots excluidos del control: ni candidato ni ban', async () => {
  const { db, acciones } = fakeDb({
    veredictos: [
      ['300', 'sin_cara'], // admin
      ['8367454381', 'sin_cara'], // @SauvagePunisherBot
      ['100', 'sin_cara'], // con decision
    ],
    acciones: [T('decision', { user_id: '100', at: '2026-12-02T00:00:00.000Z', confirmed: true })],
  });
  const { api, ops } = fakeApi({ enGrupo: ['300', '8367454381', '100'], admins: ['300'] });
  await ejecutarModeracion(cfg, db, api);
  assert.deepEqual(ops, ['ban:100']);
  assert.ok(!acciones.some(a => a.user_id === '300' || a.user_id === '8367454381'));
});

test('un ban no expulsable (admin del grupo) queda omitido no_expulsable', async () => {
  const { db, acciones } = fakeDb({
    veredictos: [['300', 'sin_cara']],
    acciones: [T('decision', { user_id: '300', at: '2026-12-02T00:00:00.000Z', confirmed: true })],
  });
  const { api } = fakeApi({ enGrupo: ['300'], banError: { '300': 'USER_ADMIN_INVALID' } });
  const res = await ejecutarModeracion(cfg, db, api);
  assert.equal(res.ban, 0);
  assert.equal(res.omitidos, 1);
  assert.ok(acciones.some(a => a.user_id === '300' && a.action === 'omitido' && a.motivo === 'no_expulsable'));
});

test('un fallo de ban no corta a los demas y se reporta', async () => {
  const { db } = fakeDb({
    veredictos: [['100', 'sin_cara'], ['101', 'sin_cara']],
    acciones: [
      T('candidato', { user_id: '100', at: '2026-12-01T00:00:00.000Z' }),
      T('decision', { user_id: '100', at: '2026-12-02T00:00:00.000Z', confirmed: true }),
      T('candidato', { user_id: '101', at: '2026-12-01T00:00:00.000Z' }),
      T('decision', { user_id: '101', at: '2026-12-02T00:00:00.000Z', confirmed: true }),
    ],
  });
  const { api, ops } = fakeApi({ enGrupo: ['100', '101'], banFalla: ['100'] });
  await assert.rejects(() => ejecutarModeracion(cfg, db, api), /1 fallos/);
  assert.deepEqual(ops, ['ban:100', 'ban:101']);
});

// ————— Rama B: expulsados —————

test('rama B sin decision posterior al ban: ni re-auditoria, ni unban, ni add, ni enlace/DM', async () => {
  const { db } = fakeDb({
    veredictos: [],
    acciones: [T('ban', { user_id: '200', at: '2026-11-01T00:00:00.000Z' })],
  });
  const { api, ops } = fakeApi({ enGrupo: [] });
  const logs = await conLogs(async () => {
    await ejecutarModeracion(cfg, db, api);
  });
  assert.deepEqual(ops, []);
  assert.ok(logs.some(l => l.includes('esperando-decision ID=200')));
});

test('rama B con decision confirmada: solo ese expulsado, reauditar→unban→add y confirmado por participantes', async () => {
  const { db, acciones } = fakeDb({
    veredictos: [],
    acciones: [
      T('ban', { user_id: '200', at: '2026-11-01T00:00:00.000Z' }),
      T('decision', { user_id: '200', at: '2026-12-02T00:00:00.000Z', confirmed: true }),
      T('ban', { user_id: '201', at: '2026-11-01T00:00:00.000Z' }),
    ],
  });
  const { api, ops, dms } = fakeApi({
    enGrupo: [],
    reauditoria: { '200': 'cara' },
    dentroTrasAdd: true,
  });
  const res = await ejecutarModeracion(cfg, db, api);
  assert.deepEqual(ops, ['reauditar:200', 'unban:200', 'add:200', 'participants:200']);
  assert.deepEqual(dms, []);
  assert.equal(res.readmitidos, 1);
  assert.ok(acciones.some(a => a.user_id === '200' && a.action === 'confirmado' && a.confirmed));
  assert.ok(!acciones.some(a => a.user_id === '201' && ['unban', 'add', 'link'].includes(a.action)));
});

test('rama B: add bloqueado por privacidad → enlace de invitacion por DM UNA vez, con decision', async () => {
  const db1 = fakeDb({
    veredictos: [],
    acciones: [
      T('ban', { user_id: '200', at: '2026-11-01T00:00:00.000Z' }),
      T('decision', { user_id: '200', at: '2026-12-02T00:00:00.000Z', confirmed: true }),
    ],
  });
  const api1 = fakeApi({ enGrupo: [], reauditoria: { '200': 'cara' }, addMissing: true, dentroTrasAdd: true });
  const res1 = await ejecutarModeracion(cfg, db1.db, api1.api);
  assert.deepEqual(api1.ops, ['reauditar:200', 'unban:200', 'add:200', 'invite-export', 'dm:200', 'participants:200']);
  assert.equal(res1.dm, 1);
  assert.match(api1.dms[0].texto, /https:\/\/t\.me\/\+TEST/);
  assert.ok(db1.acciones.some(a => a.user_id === '200' && a.action === 'link'));

  // Pasada siguiente con el mismo estado (el add sigue missing): no repite el DM.
  const api2 = fakeApi({ enGrupo: [], reauditoria: { '200': 'cara' }, addMissing: true, dentroTrasAdd: false });
  await ejecutarModeracion(cfg, db1.db, api2.api);
  assert.ok(!api2.ops.includes('dm:200'));
  assert.ok(!api2.ops.includes('invite-export'));
});

test('rama B: re-auditoria sin cara → omitido sigue_sin_cara, sin unban', async () => {
  const { db, acciones } = fakeDb({
    veredictos: [],
    acciones: [
      T('ban', { user_id: '200', at: '2026-11-01T00:00:00.000Z' }),
      T('decision', { user_id: '200', at: '2026-12-02T00:00:00.000Z', confirmed: true }),
    ],
  });
  const { api, ops } = fakeApi({ enGrupo: [], reauditoria: { '200': 'sin_cara' } });
  const res = await ejecutarModeracion(cfg, db, api);
  assert.deepEqual(ops, ['reauditar:200']);
  assert.equal(res.omitidos, 1);
  assert.ok(acciones.some(a => a.user_id === '200' && a.action === 'omitido' && a.motivo === 'sigue_sin_cara'));
});

test('rama B: decision rechazada o readmitido ya confirmado o anulado → no se toca', async () => {
  const { db } = fakeDb({
    veredictos: [],
    acciones: [
      T('ban', { user_id: '200', at: '2026-11-01T00:00:00.000Z' }),
      T('decision', { user_id: '200', at: '2026-12-02T00:00:00.000Z', confirmed: false }),
      T('ban', { user_id: '201', at: '2026-11-01T00:00:00.000Z' }),
      T('decision', { user_id: '201', at: '2026-12-02T00:00:00.000Z', confirmed: true }),
      T('confirmado', { user_id: '201', at: '2026-12-03T00:00:00.000Z', confirmed: true }),
      T('ban', { user_id: '202', at: '2026-11-01T00:00:00.000Z' }),
      T('cancelacion', { user_id: '202', at: '2026-12-02T00:00:00.000Z' }),
    ],
  });
  const { api, ops } = fakeApi({ enGrupo: [] });
  await ejecutarModeracion(cfg, db, api);
  assert.deepEqual(ops, []);
});

test('rama B: un admin expulsado no se readmite', async () => {
  const { db } = fakeDb({
    veredictos: [],
    acciones: [
      T('ban', { user_id: '300', at: '2026-11-01T00:00:00.000Z' }),
      T('decision', { user_id: '300', at: '2026-12-02T00:00:00.000Z', confirmed: true }),
    ],
  });
  const { api, ops } = fakeApi({ enGrupo: [], admins: ['300'], reauditoria: { '300': 'cara' } });
  await ejecutarModeracion(cfg, db, api);
  assert.deepEqual(ops, []);
});

test('C7: anulacion manual en el grupo → omitido anulacion_manual y ningun ban', async () => {
  const { db, acciones } = fakeDb({
    veredictos: [['100', 'sin_cara']],
    acciones: [T('cancelacion', { user_id: '100', at: '2026-12-01T00:00:00.000Z' })],
  });
  const { api, ops } = fakeApi({ enGrupo: ['100'] });
  const res = await ejecutarModeracion(cfg, db, api);
  assert.deepEqual(ops, []);
  assert.equal(res.omitidos, 1);
  assert.ok(acciones.some(a => a.user_id === '100' && a.action === 'omitido' && a.motivo === 'anulacion_manual'));
});

// ————— crearApiModeracion —————

test('crearApiModeracion: participantes separa ids y admins', async () => {
  const fetchImpl: FetchFn = async url => {
    assert.match(url, /\/chats\/-1003365295248\/participants/);
    return {
      status: 200,
      text: async () =>
        JSON.stringify({
          participants: [
            { id: '1', firstName: 'A', lastName: null, username: null, isBot: false, isAdmin: false },
            { id: '2', firstName: 'B', lastName: null, username: null, isBot: false, isAdmin: true },
          ],
          total: 2,
        }),
    };
  };
  const { ids, admins } = await crearApiModeracion(cfg, fetchImpl).participantes();
  assert.deepEqual([...ids].sort(), ['1', '2']);
  assert.deepEqual([...admins], ['2']);
});

test('reauditar (INFRA-1655): prueba las fotos del perfil en orden hasta la primera cara', async () => {
  const llamadas: string[] = [];
  const fetchImpl: FetchFn = async (url, init) => {
    llamadas.push(url);
    if (url.includes('/photos')) {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({ photos: [{ data: 'Rk9UTzE=', size: 5 }, { data: 'Rk9UTzI=', size: 5 }] }),
      };
    }
    const cuerpo = String(init?.body ?? '');
    const v = cuerpo.includes('Rk9UTzI=') ? 'cara' : 'sin_cara';
    return {
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: `{"veredicto": "${v}"}` } }] }),
    };
  };
  const v = await crearApiModeracion(cfg, fetchImpl).reauditar('7848737553');
  assert.equal(v.verdict, 'cara');
  assert.match(v.rawText, /^foto 2\/2:/, 'la evidencia marca que foto dio la cara');
  assert.ok(llamadas.some(u => /\/peers\/7848737553\/photos\?limit=5$/.test(u)), 'baja las fotos por la ruta nueva');
});

test('INFRA-1831: USER_NOT_MUTUAL_CONTACT en el add se trata como missing (enlace de invitacion)', async () => {
  const fetchImpl: FetchFn = async url => {
    if (url.includes('/members')) {
      return { status: 500, text: async () => JSON.stringify({ error: 'RpcError: USER_NOT_MUTUAL_CONTACT' }) };
    }
    throw new Error(`url no esperada: ${url}`);
  };
  const api = crearApiModeracion(cfg, fetchImpl);
  assert.deepEqual(await api.add('1604472888'), { missing: true });
});
