import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import {
  connectorFixture,
  getFirmado,
  TEST_CONNECTOR_SECRET as SECRET,
  TEST_GROUP_ID as CHAT,
} from '../test-harness';

// GET /chats/:id/banned (INFRA-1949): the «Removed users» list, paged.

class FakeMtcute {
  readonly calls: Array<Record<string, unknown>> = [];
  peerType = 'inputPeerChannel';
  pages: unknown[][] = [];
  total = 0;

  async resolvePeer(): Promise<unknown> {
    return { _: this.peerType };
  }

  async getChatMembers(_peer: unknown, params: Record<string, unknown>): Promise<unknown[]> {
    this.calls.push(params);
    const page = (this.pages.shift() ?? []) as unknown[] & { total?: number };
    page.total = this.total;
    return page;
  }
}

function banned(id: number, username: string | null) {
  return {
    raw: { peer: { _: 'peerUser', userId: id } },
    user: { id, firstName: `P${id}`, lastName: null, username, isBot: false, isDeleted: false },
  };
}

const NO_AUTHOR = { kickedBy: null, kickedByName: null, kickedByUsername: null, date: null };

const serve = connectorFixture(SECRET, afterEach);
const get = (base: string, path: string) => getFirmado(base, path, SECRET);

test('pages with offset up to count; a user with and without username', async () => {
  const fake = new FakeMtcute();
  fake.total = 201;
  fake.pages = [
    Array.from({ length: 200 }, (_, i) => banned(1 + i, null)),
    [banned(201, 'alguien')],
  ];
  const base = await serve(fake);

  const first = await get(base, `/api/v1/chats/${CHAT}/banned?limit=1000`);
  assert.equal(first.status, 200);
  assert.equal(first.body.count, 201, 'count is the total, not the page length');
  assert.deepEqual((first.body.participants as unknown[])[0], {
    id: '1',
    firstName: 'P1',
    lastName: null,
    username: null,
    isBot: false,
    deleted: false,
    ...NO_AUTHOR,
  });

  const second = await get(base, `/api/v1/chats/${CHAT}/banned?offset=200`);
  assert.equal((second.body.participants as Array<{ username: string }>)[0].username, 'alguien');
  assert.deepEqual(fake.calls, [
    { limit: 200, offset: 0, type: 'banned' },
    { limit: 200, offset: 200, type: 'banned' },
  ]);
});

test('a removed channel is listed by its title instead of breaking the page', async () => {
  const fake = new FakeMtcute();
  fake.total = 1;
  fake.pages = [
    [
      {
        raw: { peer: { _: 'peerChannel', channelId: 55 } },
        _peers: { get: () => ({ title: 'Spam', username: 'spamchan' }) },
      },
    ],
  ];
  const base = await serve(fake);

  const r = await get(base, `/api/v1/chats/${CHAT}/banned`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.participants, [
    {
      id: '-1000000000055',
      firstName: 'Spam',
      lastName: null,
      username: 'spamchan',
      isBot: false,
      deleted: false,
      ...NO_AUTHOR,
    },
  ]);
});

test('kicked_by and date come out, with the admin name when the response carries it', async () => {
  const fake = new FakeMtcute();
  fake.total = 2;
  const known = banned(1, null);
  const unknown = banned(2, null);
  fake.pages = [
    [
      {
        ...known,
        raw: { ...known.raw, kickedBy: 77, date: 1_700_000_000 },
        _peers: { has: () => true, get: () => ({ firstName: 'Eb', username: 'eb' }) },
      },
      {
        ...unknown,
        raw: { ...unknown.raw, kickedBy: 88, date: 1_700_000_000 },
        _peers: { has: () => false },
      },
    ],
  ];
  const base = await serve(fake);

  const r = await get(base, `/api/v1/chats/${CHAT}/banned`);
  const [first, second] = r.body.participants as Array<Record<string, unknown>>;
  const pick = (p: Record<string, unknown>) => [
    p.kickedBy,
    p.kickedByName,
    p.kickedByUsername,
    p.date,
  ];
  assert.deepEqual(pick(first), ['77', 'Eb', 'eb', '2023-11-14T22:13:20.000Z']);
  assert.deepEqual(pick(second), ['88', null, null, '2023-11-14T22:13:20.000Z']);
});

test('a basic group is refused: mtcute would return its members as banned', async () => {
  const fake = new FakeMtcute();
  fake.peerType = 'inputPeerChat';
  const base = await serve(fake);

  const r = await get(base, '/api/v1/chats/-12345/banned');
  assert.equal(r.status, 400);
  assert.equal(fake.calls.length, 0);
});
