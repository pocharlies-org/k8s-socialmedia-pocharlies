/**
 * MSG-64: «Vaciar chat» en el conector de Telegram — POST /api/v1/chats/:id/clear.
 *
 * Firma HMAC, puerta de envío (requireSending) y confirm explícito; llama a
 * mtcute `deleteHistory(peer, { mode: 'clear' })` (messages.deleteHistory con
 * justClear), que deja el diálogo en la lista. El cliente mtcute va simulado.
 *
 * Run: pnpm --filter @mcp-socialmedia/telegram-connector test
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { connectorFixture, callFirmado, TEST_CONNECTOR_SECRET as SECRET, wrapperWith } from '../test-harness';

const serve = connectorFixture(SECRET, afterEach);
afterEach(() => {
  delete process.env.ENABLE_SENDING;
});

class ClearMtcute {
  calls: Array<[string, unknown]> = [];
  peer: Record<string, unknown> = { _: 'inputPeerUser', userId: 5550001, accessHash: 1 };
  fallosResolve = 0;
  withParams() {
    return this;
  }
  async resolvePeer(peer: unknown) {
    this.calls.push(['resolvePeer', peer]);
    if (this.fallosResolve > 0) {
      this.fallosResolve -= 1;
      throw new Error('Telegram rejected the edit (PEER_ID_INVALID)');
    }
    return this.peer;
  }
  async getPeer(peer: unknown) {
    this.calls.push(['getPeer', peer]);
    return this.peer;
  }
  async deleteHistory(peer: unknown, params: unknown) {
    this.calls.push(['deleteHistory', [peer, params]]);
  }
  async call(req: Record<string, unknown>) {
    this.calls.push(['call', req]);
    return { _: 'updates', seq: 0, date: 0, chats: [], users: [], updates: [], pts: 7, ptsCount: 1 };
  }
  handleClientUpdate(upd: unknown) {
    this.calls.push(['handleClientUpdate', upd]);
  }
}

test('POST /chats/:id/clear vacía el historial con deleteHistory mode clear', async () => {
  process.env.ENABLE_SENDING = 'true';
  const fake = new ClearMtcute();
  const base = await serve(fake);
  const res = await callFirmado(base, 'POST', '/api/v1/chats/5550001/clear', SECRET, {
    confirm: true,
    actor: 'dani',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { chatId: '5550001', cleared: true, confirmed: true });
  assert.equal(fake.calls[0][0], 'resolvePeer');
  assert.deepEqual(fake.calls[1], [
    'deleteHistory',
    [{ _: 'inputPeerUser', userId: 5550001, accessHash: 1 }, { mode: 'clear' }],
  ]);
});

test('POST /chats/:id/clear: un supergrupo/canal usa channels.deleteHistory sin forEveryone', async () => {
  process.env.ENABLE_SENDING = 'true';
  const fake = new ClearMtcute();
  fake.peer = { _: 'inputPeerChannel', channelId: 123, accessHash: 1 };
  const base = await serve(fake);
  const res = await callFirmado(base, 'POST', '/api/v1/chats/-100123/clear', SECRET, { confirm: true });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { chatId: '-100123', cleared: true, confirmed: true });
  assert.deepEqual(
    fake.calls.map(c => c[0]),
    ['resolvePeer', 'call', 'handleClientUpdate']
  );
  assert.deepEqual(fake.calls[1], [
    'call',
    {
      _: 'channels.deleteHistory',
      channel: { _: 'inputChannel', channelId: 123, accessHash: 1 },
      maxId: 0,
    },
  ]);
  assert.deepEqual(fake.calls[2], [
    'handleClientUpdate',
    {
      _: 'updates',
      seq: 0,
      date: 0,
      chats: [],
      users: [],
      updates: [{ _: 'mtcute.dummyUpdate', channelId: 123, pts: 7, ptsCount: 1 }],
    },
  ]);
  assert.ok(!fake.calls.some(c => c[0] === 'deleteHistory'), 'un canal no pasa por messages.deleteHistory');
});

test('POST /chats/:id/clear: sin confirm es 400 y con la puerta cerrada 403', async () => {
  const fake = new ClearMtcute();
  const base = await serve(fake);
  const noConfirm = await callFirmado(base, 'POST', '/api/v1/chats/5550001/clear', SECRET, {});
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.body.failureClass, 'invalid_request');
  process.env.ENABLE_SENDING = 'false';
  const closed = await callFirmado(base, 'POST', '/api/v1/chats/5550001/clear', SECRET, { confirm: true });
  assert.equal(closed.status, 403);
  assert.equal(closed.body.failureClass, 'disabled_sending');
  assert.equal(fake.calls.length, 0);
});

test('clearChat registra el actor en el log, como el conector de WhatsApp', async () => {
  const fake = new ClearMtcute();
  const wrapper = wrapperWith(fake);
  const lines: string[] = [];
  (wrapper as unknown as { logger: { info: (m: string) => void } }).logger = {
    info: (m: string) => lines.push(m),
  };
  assert.deepEqual(await wrapper.clearChat('5550001', 'dani'), {
    chatId: '5550001',
    cleared: true,
    confirmed: true,
  });
  assert.ok(lines.some(l => l === 'Chat clear 5550001 by dani'), JSON.stringify(lines));
});

test('clearChat calienta la caché de inputs con getPeer si resolvePeer lanza PEER_ID_INVALID', async () => {
  const fake = new ClearMtcute();
  fake.fallosResolve = 1;
  const wrapper = wrapperWith(fake);
  assert.deepEqual(await wrapper.clearChat('5550001'), {
    chatId: '5550001',
    cleared: true,
    confirmed: true,
  });
  assert.deepEqual(
    fake.calls.map(c => c[0]),
    ['resolvePeer', 'getPeer', 'resolvePeer', 'deleteHistory']
  );
  assert.deepEqual(fake.calls[1][1], fake.calls[0][1], 'getPeer recibe el mismo peer que resolvePeer');
  assert.deepEqual(fake.calls[3], ['deleteHistory', [fake.peer, { mode: 'clear' }]]);
});
