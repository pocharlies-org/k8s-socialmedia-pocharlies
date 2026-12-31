import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  asignarFotos,
  construirArtefacto,
  fotoDecisiva,
  publicarArtefacto,
  type AlmacenArtefactos,
  type ConfigPublicacion,
  type ModeloArtefacto,
  type PersonaArtefacto,
} from './artefacto';

function persona(over: Partial<PersonaArtefacto> = {}): PersonaArtefacto {
  return {
    id: '111',
    nombre: 'Ana Ruiz',
    username: '@anar',
    motivo: 'foto 1/2: {"veredicto":"sin_cara","motivo":"el pelo tapa la cara"}',
    fotos: ['QUJD'],
    decisiva: 1,
    notificaciones: [{ accion: 'dm', at: '2026-12-11T06:30:00Z' }],
    hablado: { total: 2, ultimo: '2026-12-11T07:00:00Z', textos: ['hola, ya cambio la foto'] },
    ...over,
  };
}

function modelo(over: Partial<ModeloArtefacto> = {}): ModeloArtefacto {
  const p = persona();
  const v = persona({
    id: '222',
    nombre: 'Bea',
    username: '@bea',
    fotos: [],
    decisiva: null,
    notificaciones: [],
    hablado: { total: 0, textos: [] },
  });
  return {
    titulo: 'Informe Sauvage 2026-12-18',
    generadoAt: '2026-12-18T06:40:00Z',
    total: 342,
    auditados: 341,
    incumplidores: [{ persona: p, motivo: 'sin_cara' }],
    reingresos: [{ persona: v, motivo: 'readmision confirmada' }],
    pendientes: [{ persona: v, motivo: 'sin foto visible (404)' }],
    ambiguedades: [{ persona: p, motivo: 'foto 1/2: {"veredicto":"dudoso"}' }],
    moderacion: {
      candidatos: 1,
      avisados: 1,
      expulsados: 0,
      sinAccion: [{ persona: p, motivo: 'sin_cara' }],
      candidatosDetalle: [
        { persona: p, motivo: 'sin_cara', nota: 'pendiente de confirmacion de Dani' },
      ],
    },
    ...over,
  };
}

// INFRA-1827 criterio 2: el artifact lleva por persona @username, la foto, si
// se le ha notificado (cual y cuando) y si nos ha hablado, con el motivo.
test('INFRA-1827: el artifact contiene por persona @username, foto, notificacion, si nos ha hablado y motivo', () => {
  const html = construirArtefacto(modelo());
  assert.match(html, /Ana Ruiz @anar/, 'nombre visible y @username');
  assert.match(html, /data:image\/jpeg;base64,QUJD/, 'la foto de perfil en cuestion embebida');
  assert.match(html, /Notificacion/);
  assert.match(html, /Guia por DM/);
  assert.match(html, /2026-12-11 06:30 UTC/);
  assert.match(html, /Nos ha hablado/);
  assert.match(html, /Si — 2 mensajes/);
  assert.match(html, /hola, ya cambio la foto/);
  assert.match(html, /el pelo tapa la cara/, 'motivo del veredicto');
  for (const id of [
    'incumplidores',
    'reingresos',
    'pendientes',
    'ambiguedades',
    'moderacion',
    'candidatos',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `seccion ${id}`);
  }
  assert.match(html, /<!doctype html>/i, 'pagina HTML autocontenida');
  assert.match(html, /<style>/, 'CSS en linea');
  assert.ok(!/<script[^>]+src=/.test(html), 'sin recursos externos');
});

test('INFRA-1827: sin notificacion ni mensajes lo dice explicitamente', () => {
  const html = construirArtefacto(
    modelo({
      incumplidores: [],
      reingresos: [],
      ambiguedades: [],
      moderacion: undefined,
      pendientes: [
        {
          persona: persona({
            fotos: [],
            decisiva: null,
            notificaciones: [],
            hablado: { total: 0, textos: [] },
          }),
          motivo: 'fotos de perfil no visibles por privacidad (403)',
        },
      ],
    })
  );
  assert.match(html, /Sin notificacion/);
  assert.match(html, /No consta/);
  assert.match(html, /Sin foto/);
  assert.match(html, /privacidad \(403\)/);
});

test('INFRA-1827: fotoDecisiva lee la foto marcada por vision', () => {
  assert.equal(fotoDecisiva('foto 2/3: {"veredicto":"sin_cara"}'), 2);
  assert.equal(fotoDecisiva('decidido por la sesion de opencode'), null);
  assert.equal(fotoDecisiva(undefined), null);
});

test('INFRA-1827: asignarFotos usa la foto local de la pasada sin volver a Telegram', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sauvage-artefacto-'));
  writeFileSync(join(dir, '111-2.jpg'), Buffer.from('FOTO2'));
  const p = persona({ id: '111', decisiva: 2, fotos: [] });
  const m = modelo({
    incumplidores: [{ persona: p, motivo: 'sin_cara' }],
    reingresos: [],
    pendientes: [],
    ambiguedades: [],
    moderacion: undefined,
  });
  let llamadas = 0;
  await asignarFotos(m, {
    fotosDir: dir,
    buscarFotos: async () => {
      llamadas++;
      return { ok: true, fotos: ['TEL'] };
    },
  });
  assert.equal(llamadas, 0, 'la foto local evita pedirla al conector');
  assert.deepEqual(p.fotos, [Buffer.from('FOTO2').toString('base64')]);
  assert.equal(p.decisiva, 1);
});

// Criterio 4: publicacion en u/<slug>/ con el ACL primero, ttl y URL privada.
test('INFRA-1827: publicarArtefacto escribe el ACL primero y devuelve la URL privada', async () => {
  const puestas: Array<{ key: string; contentType: string; tags?: Record<string, string> }> = [];
  const cfg: ConfigPublicacion = {
    endpoint: 'https://s3.sbg.io.cloud.ovh.net',
    region: 'sbg',
    bucket: 'artifacts',
    accessKey: 'a',
    secretKey: 's',
    ownerEmail: 'me@e-dani.com',
    baseUrl: 'https://artifacts.e-dani.com',
    days: 7,
  };
  const store: AlmacenArtefactos = {
    async putObject(_bucket, key, _data, contentType, tags) {
      puestas.push({ key, contentType, tags });
    },
    async ensureTtlRule(bucket, days) {
      assert.equal(bucket, 'artifacts');
      assert.equal(days, 7);
    },
  };
  const r = await publicarArtefacto(
    '<!doctype html><h1>x</h1>',
    'Informe Sauvage 2026-12-18',
    cfg,
    store
  );
  assert.match(r.url, /^https:\/\/artifacts\.e-dani\.com\/informe-sauvage-2026-12-18-[0-9a-f]{8}$/);
  assert.equal(r.expiresOn, new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10));
  assert.equal(puestas.length, 2);
  assert.match(puestas[0].key, /^u\/informe-sauvage-2026-12-18-[0-9a-f]{8}\/\.acl\.json$/);
  assert.equal(puestas[0].contentType, 'application/json');
  assert.deepEqual(puestas[0].tags, { ttl: '7' });
  assert.match(puestas[1].key, /^u\/informe-sauvage-2026-12-18-[0-9a-f]{8}\/index\.html$/);
  assert.equal(puestas[1].contentType, 'text/html; charset=utf-8');
});
