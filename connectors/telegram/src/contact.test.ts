/** MSG-49: a contact card goes out to Telegram and is read back with name and phone. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramClientWrapper, type TelegramMessage } from './telegram-client';

test('a sent contact card reaches Telegram and emits its name and phone', async () => {
  const sends: unknown[] = [];
  const events: TelegramMessage[] = [];
  const me = { type: 'user', id: 1, firstName: 'Dani' };
  const wrapper = Object.assign(Object.create(TelegramClientWrapper.prototype), {
    selfId: '1',
    connected: true,
    client: {
      sendMedia: async (peer: unknown, media: unknown) => {
        sends.push([peer, media]);
        return {
          id: 9,
          date: new Date('2026-12-27T10:00:00Z'),
          text: '',
          media: { type: 'contact', firstName: 'Ana', lastName: 'Ruiz', phoneNumber: '34600111222' },
          chat: me,
          sender: me,
        };
      },
    },
    logger: { info() {}, error() {} },
    emit: (_name: string, message: TelegramMessage) => events.push(message),
  }) as TelegramClientWrapper;

  assert.equal(await wrapper.sendContact('777', 'Ana Ruiz', '+34600111222'), '9');
  assert.deepEqual(sends, [
    [777, { type: 'contact', phone: '+34600111222', firstName: 'Ana Ruiz' }],
  ]);
  assert.equal(events[0].messageType, 'CONTACT');
  assert.equal(events[0].content, 'Ana Ruiz');
  assert.deepEqual(events[0].contact?.contacts, [
    { displayName: 'Ana Ruiz', phones: ['+34600111222'], waids: [] },
  ]);
});
