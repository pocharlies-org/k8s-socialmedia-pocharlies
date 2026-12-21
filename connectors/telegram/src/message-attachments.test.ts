/**
 * DGX-2263: parseMessage publishes the Telegram duration (seconds, integer) on
 * VOICE/AUDIO attachments as durationSeconds, additive to the existing fields.
 * A photo/document carries no durationSeconds and the rest of the shape is
 * unchanged.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramClientWrapper } from './telegram-client';

function fakeMessage(media: Record<string, unknown>) {
  return {
    id: 42,
    date: new Date('2026-12-21T10:00:00Z'),
    chat: { id: 123, type: 'user', displayName: 'Dani' },
    sender: { id: 123, type: 'user', username: 'dani' },
    media,
    text: null,
    isOutgoing: false,
    forward: null,
    replyToMessage: null,
    markup: null,
  } as any;
}

// parseMessage reads no instance state, so a bare prototype avoids building a client.
const wrapper = Object.create(TelegramClientWrapper.prototype) as any;

test('VOICE attachment carries Telegram duration as integer seconds', async () => {
  const msg = await wrapper.parseMessage(
    fakeMessage({ type: 'voice', fileId: 'f1', mimeType: 'audio/ogg', duration: 7.4 })
  );
  assert.equal(msg.messageType, 'VOICE');
  assert.deepEqual(msg.attachments, [
    { type: 'voice', fileId: 'f1', mimeType: 'audio/ogg', durationSeconds: 7 },
  ]);
});

test('AUDIO attachment carries Telegram duration as integer seconds', async () => {
  const msg = await wrapper.parseMessage(
    fakeMessage({ type: 'audio', fileId: 'f2', mimeType: 'audio/mpeg', duration: 185 })
  );
  assert.equal(msg.messageType, 'AUDIO');
  assert.deepEqual(msg.attachments, [
    { type: 'audio', fileId: 'f2', mimeType: 'audio/mpeg', durationSeconds: 185 },
  ]);
});

test('PHOTO attachment has no durationSeconds (optional field)', async () => {
  const msg = await wrapper.parseMessage(fakeMessage({ type: 'photo', fileId: 'f3' }));
  assert.equal(msg.messageType, 'PHOTO');
  assert.deepEqual(msg.attachments, [{ type: 'photo', fileId: 'f3' }]);
  assert.equal('durationSeconds' in msg.attachments[0], false);
});
