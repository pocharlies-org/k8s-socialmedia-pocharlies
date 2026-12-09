/**
 * DGX-2150: GET /chats/:id/muted — el silenciado que trae Telegram, leído vivo del
 * diálogo (getPeerDialogs → Dialog.isMuted). El dispatch de avisos lo consulta para
 * que el mute del móvil mande sobre la política `instant`.
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { connectorFixture, getFirmado, TEST_CONNECTOR_SECRET as SECRET } from '../test-harness';

const serve = connectorFixture(SECRET, afterEach);
const CHAT = '-1003365295248';

class FakeMtcute {
  peerDialogs: Array<{ isMuted: boolean | null } | null> = [{ isMuted: true }];
  calls: unknown[] = [];
  async getPeerDialogs(peer: unknown) {
    this.calls.push(peer);
    return this.peerDialogs;
  }
}

test('GET /chats/:id/muted: silenciado → {muted:true}, con el peer numérico a mtcute', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  const res = await getFirmado(base, `/api/v1/chats/${CHAT}/muted`, SECRET);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { muted: true });
  assert.deepEqual(fake.calls, [Number(CHAT)]);
});

test('GET /chats/:id/muted: default de cuenta (isMuted null) o sin diálogo = no silenciado', async () => {
  const fake = new FakeMtcute();
  fake.peerDialogs = [{ isMuted: null }];
  const base = await serve(fake);
  let res = await getFirmado(base, `/api/v1/chats/${CHAT}/muted`, SECRET);
  assert.deepEqual(res.body, { muted: false });
  fake.peerDialogs = [null];
  res = await getFirmado(base, `/api/v1/chats/${CHAT}/muted`, SECRET);
  assert.deepEqual(res.body, { muted: false });
});

test('GET /chats/:id/muted: sin firma → 401 (ruta HMAC como el resto del conector)', async () => {
  const base = await serve(new FakeMtcute());
  const res = await fetch(`${base}/api/v1/chats/${CHAT}/muted`);
  assert.equal(res.status, 401);
});
