import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { callFirmado, connectorFixture, TEST_CONNECTOR_SECRET as SECRET } from '../test-harness';

/**
 * DGX-2366: POST /messages/read/:chatId con {topicId} marca leído SOLO ese
 * tópico de un fórum: messages.readDiscussion hasta su último mensaje (General,
 * id 1, es el historial del canal → readHistory con maxId) y limpia las
 * menciones, reacciones y votos sin leer de ese tópico. Sin topicId, igual que
 * siempre: readHistory del chat entero.
 */
const CHAT = -1001234567890;

type Topic = {
  raw: { topMessage: number };
  unreadMentionsCount: number;
  unreadReactionsCount: number;
  unreadPollVotesCount: number;
};

function topic(topMessage: number, counts: Partial<Topic> = {}): Topic {
  return {
    raw: { topMessage },
    unreadMentionsCount: 0,
    unreadReactionsCount: 0,
    unreadPollVotesCount: 0,
    ...counts,
  };
}

class FakeMtcute {
  topics: Record<number, Topic> = {};
  calls: Array<{ name: string; args: unknown[] }> = [];
  async resolvePeer(peer: unknown) {
    return { _: 'inputPeerChannel', channelId: 1, accessHash: 1, peer };
  }
  async getForumTopicsById(_peer: unknown, ids: number[]) {
    this.calls.push({ name: 'getForumTopicsById', args: [_peer, ids] });
    return ids.map(id => this.topics[id]).filter(Boolean);
  }
  async readHistory(peer: unknown, opts?: unknown) {
    this.calls.push({ name: 'readHistory', args: [peer, opts] });
  }
  async call(request: Record<string, unknown>) {
    this.calls.push({ name: String(request._), args: [request] });
    return true;
  }
}

const serveBase = connectorFixture(SECRET, afterEach);
const rawCalls = (fake: FakeMtcute, name: string) =>
  fake.calls.filter(c => c.name === name).map(c => c.args[0] as Record<string, unknown>);
const read = (base: string, body?: unknown) =>
  callFirmado(base, 'POST', `/api/v1/messages/read/${CHAT}`, SECRET, body);

test('sin topicId marca el chat entero como siempre (readHistory sin maxId)', async () => {
  const fake = new FakeMtcute();
  const base = await serveBase(fake);
  const r = await read(base, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { markedAsRead: true });
  assert.deepEqual(fake.calls[0], { name: 'readHistory', args: [CHAT, undefined] });
  assert.equal(rawCalls(fake, 'messages.markDialogUnread')[0].unread, false, 'quita la marca de no leído');
  assert.equal(fake.calls.length, 2);
});

test('con topicId marca solo el tópico: readDiscussion hasta su último mensaje y sus menciones', async () => {
  const fake = new FakeMtcute();
  fake.topics[4338] = topic(9001, { unreadMentionsCount: 1, unreadReactionsCount: 2, unreadPollVotesCount: 3 });
  const base = await serveBase(fake);
  const r = await read(base, { topicId: 4338 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { markedAsRead: true });
  assert.equal(rawCalls(fake, 'readHistory').length, 0, 'no se marca el historial entero del chat');
  const [discussion] = rawCalls(fake, 'messages.readDiscussion');
  assert.equal(discussion.msgId, 4338);
  assert.equal(discussion.readMaxId, 9001);
  assert.equal(rawCalls(fake, 'messages.readMentions')[0].topMsgId, 4338);
  assert.equal(rawCalls(fake, 'messages.readReactions')[0].topMsgId, 4338);
  assert.equal(rawCalls(fake, 'messages.readPollVotes')[0].topMsgId, 4338);
});

test('sin contadores auxiliares solo manda readDiscussion (no limpia menciones de otros)', async () => {
  const fake = new FakeMtcute();
  fake.topics[4338] = topic(9001);
  const base = await serveBase(fake);
  const r = await read(base, { topicId: '4338' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(fake.calls.map(c => c.name), ['getForumTopicsById', 'messages.readDiscussion']);
});

test('General (id 1) se marca con readHistory hasta su último mensaje y readMentions con topMsgId 1', async () => {
  const fake = new FakeMtcute();
  fake.topics[1] = topic(9002, { unreadMentionsCount: 1 });
  const base = await serveBase(fake);
  const r = await read(base, { topicId: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(rawCalls(fake, 'messages.readDiscussion').length, 0);
  assert.deepEqual(fake.calls.find(c => c.name === 'readHistory'), {
    name: 'readHistory',
    args: [CHAT, { maxId: 9002 }],
  });
  assert.equal(rawCalls(fake, 'messages.readMentions')[0].topMsgId, 1);
});

test('topicId inválido es 400 y no toca Telegram', async () => {
  const fake = new FakeMtcute();
  const base = await serveBase(fake);
  for (const topicId of ['hola', 0, -3, 1.5]) {
    const r = await read(base, { topicId });
    assert.equal(r.status, 400, `topicId ${JSON.stringify(topicId)}`);
    assert.equal(r.body.error, 'Invalid topicId');
  }
  assert.deepEqual(fake.calls, []);
});

test('tópico inexistente es 500 con error y no escribe en Telegram', async () => {
  const fake = new FakeMtcute();
  const base = await serveBase(fake);
  const r = await read(base, { topicId: 777 });
  assert.equal(r.status, 500);
  assert.match(String(r.body.error), /Forum topic 777 not found/);
  assert.deepEqual(fake.calls.map(c => c.name), ['getForumTopicsById']);
});

test('con upTo marca solo hasta ese mensaje (MSG-42)', async () => {
  const fake = new FakeMtcute();
  fake.topics[4338] = topic(9001, { unreadMentionsCount: 1 });
  const base = await serveBase(fake);
  assert.equal((await read(base, { upTo: 8000 })).status, 200);
  assert.deepEqual(fake.calls[0], { name: 'readHistory', args: [CHAT, { maxId: 8000 }] });
  fake.calls.length = 0;
  assert.equal((await read(base, { topicId: 4338, upTo: 8000 })).status, 200);
  assert.equal(rawCalls(fake, 'messages.readDiscussion')[0].readMaxId, 8000);
  assert.equal(rawCalls(fake, 'messages.readMentions').length, 0, 'lo que queda por ver sigue pendiente');
  fake.calls.length = 0;
  assert.equal((await read(base, { upTo: 'x' })).status, 400);
  assert.deepEqual(fake.calls, []);
});
