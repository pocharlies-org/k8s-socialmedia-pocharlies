/**
 * INFRA-2226: packs de stickers del conector de Telegram — listar, ver uno,
 * portada, instalar/desinstalar y sus errores.
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateHMACSignature } from '@mcp-socialmedia/shared';
import { connectorFixture, getFirmado, TEST_CONNECTOR_SECRET as SECRET } from '../test-harness';

const serve = connectorFixture(SECRET, afterEach);
const WEBP = Buffer.from('RIFF0000WEBPVP8 ', 'latin1');
const pack = {
  shortName: 'gatos',
  title: 'Gatos',
  count: 1,
  type: 'sticker',
  installedDate: new Date(),
  isArchived: false,
  isOfficial: false,
};

class FakeMtcute {
  calls: unknown[] = [];
  downloads: string[] = [];
  withParams() {
    return this;
  }
  async getInstalledStickers() {
    return [pack];
  }
  async getStickerSet(id: string) {
    if (id !== 'gatos') throw new Error('STICKERSET_INVALID');
    const sticker = {
      fileId: 'FILE1',
      mimeType: 'application/x-tgsticker',
      width: 512,
      height: 512,
      getThumbnail: () => ({ fileId: 'THUMB1' }),
    };
    return { ...pack, stickers: [{ sticker, emoji: '🐱' }] };
  }
  async downloadAsBuffer(fileId: string) {
    this.downloads.push(fileId);
    return WEBP;
  }
  async call(request: unknown) {
    this.calls.push(request);
    return {};
  }
}

const summary = {
  id: 'gatos',
  title: 'Gatos',
  count: 1,
  type: 'sticker',
  installed: true,
  archived: false,
  official: false,
};

function firmar(method: string) {
  const ts = Math.floor(Date.now() / 1000);
  return {
    method,
    headers: {
      'x-connector-signature': generateHMACSignature({}, ts, SECRET),
      'x-connector-timestamp': String(ts),
    },
  };
}

test('GET /stickers/packs y /stickers/packs/:id: packs instalados y sus stickers', async () => {
  const base = await serve(new FakeMtcute());
  const list = await getFirmado(base, '/api/v1/stickers/packs', SECRET);
  assert.deepEqual(list.body, { platform: 'telegram', supported: true, packs: [summary] });
  const one = await getFirmado(base, '/api/v1/stickers/packs/gatos', SECRET);
  assert.deepEqual(one.body, {
    ...summary,
    stickers: [
      {
        id: 'FILE1',
        emoji: '🐱',
        mimeType: 'application/x-tgsticker',
        width: 512,
        height: 512,
        thumbnailId: 'THUMB1',
      },
    ],
  });
});

test('portada y fichero: bytes con su Content-Type; un id que no es file id → 400', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  for (const path of ['/api/v1/stickers/packs/gatos/icon', '/api/v1/stickers/files/FILE1']) {
    const res = await fetch(`${base}${path}`, firmar('GET'));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/webp');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), WEBP);
  }
  assert.deepEqual(fake.downloads, ['THUMB1', 'FILE1']);
  const bad = await fetch(`${base}/api/v1/stickers/files/file%3Aetc`, firmar('GET'));
  assert.equal(bad.status, 400);
});

test('instalar y desinstalar; pack inexistente → 404', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  for (const [method, installed] of [
    ['POST', true],
    ['DELETE', false],
  ] as const) {
    const res = await fetch(`${base}/api/v1/stickers/packs/gatos/install`, firmar(method));
    assert.deepEqual(await res.json(), { id: 'gatos', installed });
  }
  const stickerset = { _: 'inputStickerSetShortName', shortName: 'gatos' };
  assert.deepEqual(fake.calls, [
    { _: 'messages.installStickerSet', stickerset, archived: false },
    { _: 'messages.uninstallStickerSet', stickerset },
  ]);
  const missing = await getFirmado(base, '/api/v1/stickers/packs/nada', SECRET);
  assert.equal(missing.status, 404);
});
