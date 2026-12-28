/** INFRA-2226: WhatsApp no tiene packs para un dispositivo vinculado, y las rutas lo dicen. */
import './test-env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateHMACSignature } from '@mcp-socialmedia/shared';
import { createRouter } from './api/controller';

test('packs: lista vacía con supported:false; ver o instalar → 501 unsupported', async () => {
  const secret = 'sticker-packs-test-secret';
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createRouter({} as never, { getCurrentQR: () => null } as never, secret));
  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/stickers/packs`;
  const ts = Math.floor(Date.now() / 1000);
  const headers = {
    'x-connector-signature': generateHMACSignature({}, ts, secret),
    'x-connector-timestamp': String(ts),
  };
  try {
    const list = await fetch(base, { headers });
    assert.equal(list.status, 200);
    const body = (await list.json()) as { supported: boolean; packs: unknown[] };
    assert.equal(body.supported, false);
    assert.deepEqual(body.packs, []);
    for (const [method, path] of [
      ['GET', '/x'],
      ['POST', '/x/install'],
      ['DELETE', '/x/install'],
    ]) {
      const res = await fetch(`${base}${path}`, { method, headers });
      assert.equal(res.status, 501);
      assert.equal(((await res.json()) as { failureClass: string }).failureClass, 'unsupported');
    }
  } finally {
    server.close();
  }
});
