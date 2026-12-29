import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { connectorFixture, getFirmado, TEST_CONNECTOR_SECRET as SECRET } from '../test-harness';

// MSG-60: GET /users/:id/common-chats lists the groups shared with one user.
class FakeMtcute {
  asked: unknown[] = [];
  async getPeer(): Promise<unknown> {
    return {};
  }
  async getCommonChats(peer: unknown): Promise<unknown[]> {
    this.asked.push(peer);
    return [{ id: -1001234567890, title: 'Cena', chatType: 'supergroup', membersCount: 12 }];
  }
}

const serve = connectorFixture(SECRET, afterEach);

test('common-chats answers id, title, members and total', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  const r = await getFirmado(base, '/api/v1/users/42/common-chats', SECRET);
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 1);
  const [chat] = r.body.chats as Record<string, unknown>[];
  assert.equal(chat.id, '-1001234567890');
  assert.equal(chat.title, 'Cena');
  assert.equal(chat.membersCount, 12);
  assert.equal(fake.asked.length, 1);
});

test('contacts: the address book, filtered without accents', async () => {
  const fake = {
    getContacts: async (): Promise<unknown[]> => [
      { id: 7, firstName: 'Lucía', lastName: null, username: null, phoneNumber: '34600000007' },
      { id: 8, firstName: 'Marta', lastName: null, username: 'marta', phoneNumber: null },
    ],
  };
  const base = await serve(fake);
  const r = await getFirmado(base, '/api/v1/contacts?q=lucia', SECRET);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.contacts, [
    { id: '7', name: 'Lucía', username: null, phone: '+34600000007' },
  ]);
});
