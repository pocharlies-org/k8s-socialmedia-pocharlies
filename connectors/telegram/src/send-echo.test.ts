/**
 * INFRA-1920: a send of this connector had no event (Telegram dispatches no
 * update for it), so its row waited for the 30-minute backfill.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramClientWrapper, type TelegramMessage } from './telegram-client';

const SELF = 33285833;
const me = { type: 'user', id: SELF, firstName: 'Dani' };
const contact = { type: 'user', id: 777, firstName: 'Ana' };
const date = new Date('2026-12-24T10:00:00Z');

/** What sendText returns for a private chat: no reply header. */
const sentTo = (chat: typeof me) => ({
  id: 230500,
  date,
  text: 'prueba',
  media: null,
  forward: null,
  replyToMessage: null,
  markup: null,
  isOutgoing: chat !== me,
  chat,
  sender: me,
});

async function send(sent: unknown, replyTo?: number) {
  const events: TelegramMessage[] = [];
  const wrapper = Object.assign(Object.create(TelegramClientWrapper.prototype), {
    selfId: String(SELF),
    connected: true,
    client: { sendText: async () => sent },
    logger: { info() {}, error() {} },
    emit: (name: string, message: TelegramMessage) => {
      if (name === 'message') events.push(message);
    },
  }) as TelegramClientWrapper;
  const messageId = await wrapper.sendMessage('777', 'prueba', undefined, replyTo);
  return { messageId, events };
}

test('a reply sent by the connector emits its message with the real id and the quote', async () => {
  const { messageId, events } = await send(sentTo(contact), 230408);
  assert.equal(messageId, '230500');
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.telegramMessageId, '230500');
  assert.equal(event.conversationId, '777');
  assert.equal(event.isOutbound, true);
  assert.equal(event.content, 'prueba');
  assert.equal(event.telegramTimestamp, date);
  assert.equal(event.replyToMessageId, '230408');
});

test('Saved Messages: the send is emitted as outbound, without a quote when it is no reply', async () => {
  const { events } = await send(sentTo(me));
  assert.equal(events[0].isOutbound, true);
  assert.equal(events[0].replyToMessageId, undefined);
});

test('an unparseable answer does not turn a sent message into a failed send', async () => {
  const { messageId, events } = await send({ id: 230501 });
  assert.equal(messageId, '230501');
  assert.equal(events.length, 0);
});
