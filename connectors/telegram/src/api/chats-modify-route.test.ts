/** MSG-34: POST /chats/modify — validation and the call to the client. Persistence needs the DB: without it, persisted=false. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { connectorFixture, callFirmado, TEST_CONNECTOR_SECRET as SECRET } from '../test-harness';

const serve = connectorFixture(SECRET, afterEach);

/** A fake mtcute client behind the real wrapper. */
class Fake {
  peer = 'inputPeerChannel';
  calls: Array<Record<string, any>> = [];
  async resolvePeer() {
    return { _: this.peer };
  }
  async call(request: Record<string, any>) {
    this.calls.push(request);
  }
  async leaveChat() {
    this.calls.push({ _: 'leaveChat' });
  }
  async deleteHistory() {
    this.calls.push({ _: 'deleteHistory' });
  }
}

test('POST /chats/modify: the action reaches Telegram, mute with its end', async () => {
  process.env.ENABLE_SENDING = 'true';
  const fake = new Fake();
  const base = await serve(fake);
  const res = await callFirmado(base, 'POST', '/api/v1/chats/modify', SECRET, {
    conversationId: '-100123', action: 'mute', durationMs: 3600000,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.persisted, false);
  assert.equal(fake.calls[0]._, 'account.updateNotifySettings');
  assert.ok(fake.calls[0].settings.muteUntil > Date.now() / 1000);
});

test('POST /chats/modify: unknown action → 400, nothing reaches Telegram', async () => {
  process.env.ENABLE_SENDING = 'true';
  const fake = new Fake();
  const base = await serve(fake);
  const res = await callFirmado(base, 'POST', '/api/v1/chats/modify', SECRET, { conversationId: '42', action: 'nuke' });
  assert.equal(res.status, 400);
  assert.equal(fake.calls.length, 0);
});

test('POST /chats/modify delete: a group is left, a private chat loses its history', async () => {
  process.env.ENABLE_SENDING = 'true';
  const fake = new Fake();
  const base = await serve(fake);
  const borra = () =>
    callFirmado(base, 'POST', '/api/v1/chats/modify', SECRET, { conversationId: '42', action: 'delete' });
  assert.equal((await borra()).status, 200);
  fake.peer = 'inputPeerUser';
  assert.equal((await borra()).status, 200);
  assert.deepEqual(fake.calls.map(c => c._), ['leaveChat', 'deleteHistory']);
});
