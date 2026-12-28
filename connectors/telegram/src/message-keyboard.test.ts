import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramClientWrapper } from './telegram-client';
import { inlineKeyboardForStorage, isBotAuthored, rawInlineButtonsOf } from './message-keyboard';
import type { KeyboardEditableMessage } from './message-keyboard';

const CHAT = -1001234567890;

test('inlineKeyboardForStorage: filas y orden de Telegram, tipos cerrados y solo dataB64', () => {
  const rows = inlineKeyboardForStorage([
    [
      { text: 'Anthropic', type: 'callback', dataB64: 'bXA6YW50aHJvcGlj', data: 'mp:anthropic' },
      { text: 'Docs', type: 'url', url: 'https://example.org/docs' },
    ],
    [
      { text: 'Panel', type: 'webview', url: 'https://panel.example.org' },
      { text: 'Pago', type: 'buy' },
    ],
    [
      { text: '2FA', type: 'callback', dataB64: 'dGZu', requiresPassword: true },
      { text: 'Sin datos', type: 'callback' },
    ],
  ]);
  assert.deepEqual(rows, [
    [
      { type: 'callback', text: 'Anthropic', dataB64: 'bXA6YW50aHJvcGlj' },
      { type: 'url', text: 'Docs', url: 'https://example.org/docs' },
    ],
    [
      { type: 'unsupported', kind: 'webview', text: 'Panel' },
      { type: 'unsupported', kind: 'buy', text: 'Pago' },
    ],
    [
      { type: 'unsupported', kind: 'callback_password', text: '2FA' },
      { type: 'unsupported', kind: 'callback_no_data', text: 'Sin datos' },
    ],
  ]);
  // Decoded `data` is never stored (binary payloads can hold NUL bytes).
  assert.equal('data' in (rows[0][0] as { data?: string }), false);
  // Absent markup → empty keyboard (removed on an edit event).
  assert.deepEqual(inlineKeyboardForStorage(undefined), []);
  // Empty rows/buttons drop out; a keyboard with no buttons is [].
  assert.deepEqual(inlineKeyboardForStorage([[]]), []);
});

test('inlineKeyboardForStorage: callback con datos binarios conserva bytes exactos en base64', () => {
  const bytes = Buffer.from([0x00, 0xff, 0x3c, 0x26]);
  const raw = rawInlineButtonsOf({
    type: 'inline',
    buttons: [[{ _: 'keyboardButtonCallback', text: 'BotFather', data: bytes }]],
  });
  assert.equal(raw?.[0][0].dataB64, bytes.toString('base64'));
  // Binary data does not round-trip as UTF-8: no decoded `data`.
  assert.equal(raw?.[0][0].data, undefined);
  const rows = inlineKeyboardForStorage(raw);
  assert.deepEqual(rows, [[{ type: 'callback', text: 'BotFather', dataB64: 'AP88Jg==' }]]);
});

test('rawInlineButtonsOf: solo ReplyInlineMarkup; el teclado de respuesta no cuenta', () => {
  const replyKeyboard = {
    type: 'reply',
    buttons: [[{ _: 'keyboardButton', text: 'Sí' }]],
  };
  assert.equal(rawInlineButtonsOf(replyKeyboard), undefined);
  assert.equal(rawInlineButtonsOf(null), undefined);
  const inline = rawInlineButtonsOf({
    type: 'inline',
    buttons: [
      [
        { _: 'keyboardButtonUrlAuth', text: 'Entrar', url: 'https://login.example.org' },
        { _: 'keyboardButtonSwitchInline', text: 'Compartir' },
      ],
    ],
  });
  assert.deepEqual(inlineKeyboardForStorage(inline), [
    [
      { type: 'unsupported', kind: 'urlauth', text: 'Entrar' },
      { type: 'unsupported', kind: 'switchinline', text: 'Compartir' },
    ],
  ]);
});

test('isBotAuthored: bot emisor o mensaje enviado a través de un bot', () => {
  assert.equal(isBotAuthored({ sender: { type: 'user', isBot: true } }), true);
  assert.equal(isBotAuthored({ sender: { type: 'user', isBot: false } }), false);
  assert.equal(isBotAuthored({ sender: null, viaBot: { id: 7 } }), true);
  assert.equal(isBotAuthored({ sender: { type: 'chat' } }), false);
});

function wrapper(): TelegramClientWrapper {
  return new TelegramClientWrapper({ apiId: 1, apiHash: 'x', sessionString: 's' });
}

function keyboardEdit(
  w: TelegramClientWrapper,
  message: Partial<KeyboardEditableMessage>
): unknown {
  return (w as unknown as { inboundKeyboardEdit(m: unknown): unknown }).inboundKeyboardEdit({
    id: 42,
    chat: { id: CHAT },
    editDate: new Date('2026-12-22T10:00:00Z'),
    ...message,
  });
}

test('inboundKeyboardEdit: un bot cambia solo los botones (mismo texto) sin editDate → null', () => {
  const w = wrapper();
  assert.equal(
    keyboardEdit(w, {
      sender: { type: 'user', isBot: true },
      markup: {
        type: 'inline',
        buttons: [[{ _: 'keyboardButtonCallback', text: 'A', data: Buffer.from('a') }]],
      },
      editDate: null,
    }),
    null
  );
});

test('inboundKeyboardEdit: foto completa del teclado nuevo y retirada como []', () => {
  const w = wrapper();
  const next = keyboardEdit(w, {
    sender: { type: 'user', isBot: true },
    markup: {
      type: 'inline',
      buttons: [[{ _: 'keyboardButtonCallback', text: 'Siguiente', data: Buffer.from('mp:2') }]],
    },
  });
  assert.deepEqual(next, {
    conversationId: String(CHAT),
    telegramMessageId: '42',
    inlineKeyboard: [[{ type: 'callback', text: 'Siguiente', dataB64: 'bXA6Mg==' }]],
    editDate: new Date('2026-12-22T10:00:00Z'),
    isOutbound: false,
  });
  // The bot removes the keyboard: same text, no markup → [] (not skipped).
  const removed = keyboardEdit(w, { sender: { type: 'user', isBot: true }, markup: null });
  assert.deepEqual(removed, {
    conversationId: String(CHAT),
    telegramMessageId: '42',
    inlineKeyboard: [],
    editDate: new Date('2026-12-22T10:00:00Z'),
    isOutbound: false,
  });
  // A human editing their own text without a keyboard is not a keyboard change.
  assert.equal(keyboardEdit(w, { sender: { type: 'user', isBot: false }, markup: null }), null);
});
