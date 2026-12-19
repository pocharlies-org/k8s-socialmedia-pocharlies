/**
 * A document sent over Telegram must carry the attachment's declared file name
 * and mimeType. Before the fix sendFile passed neither to InputMedia.document,
 * so mtcute uploaded the downloaded buffer as "unnamed" (upload-file.js
 * DEFAULT_FILE_NAME) with a guessed mime. Fallbacks: last URL segment for the
 * name, the served Content-Type for the mime. Voice/photo/sticker paths keep
 * their previous shape.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramClientWrapper } from './telegram-client';

type SentMedia = {
  type: string;
  file: unknown;
  fileName?: string;
  fileMime?: string;
  caption?: string;
};

function wrapperWithFetch(contentType: string | null) {
  const sent: SentMedia[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response('<html></html>', {
      status: 200,
      headers: contentType ? { 'content-type': contentType } : {},
    })) as typeof fetch;
  const wrapper = Object.create(TelegramClientWrapper.prototype) as Record<string, unknown>;
  wrapper.connected = true;
  wrapper.client = {
    sendMedia: async (_peer: unknown, media: SentMedia) => {
      sent.push(media);
      return { id: 1 };
    },
  };
  const sendFile = (
    filePath: string | Buffer,
    options?: Record<string, unknown>
  ): Promise<void> =>
    (wrapper as unknown as TelegramClientWrapper).sendFile(
      '123',
      filePath,
      options as Parameters<TelegramClientWrapper['sendFile']>[2]
    );
  return {
    sent,
    sendFile,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

const URL_WITH_NAME = 'https://s3.e-dani.com/artifacts/lan/qwen4-dgx-spark-125toks-97873b.html';

test('document carries the declared name and mimeType', async () => {
  const { sent, sendFile, restore } = wrapperWithFetch('text/html; charset=utf-8');
  try {
    await sendFile(URL_WITH_NAME, {
      fileName: 'qwen4-dgx-spark-125toks.html',
      mimeType: 'text/html',
    });
  } finally {
    restore();
  }
  assert.equal(sent[0].type, 'document');
  assert.equal(sent[0].fileName, 'qwen4-dgx-spark-125toks.html');
  assert.equal(sent[0].fileMime, 'text/html');
});

test('document without a name falls back to the last URL segment', async () => {
  const { sent, sendFile, restore } = wrapperWithFetch('application/octet-stream');
  try {
    await sendFile(`${URL_WITH_NAME}?sig=abc`);
  } finally {
    restore();
  }
  assert.equal(sent[0].fileName, 'qwen4-dgx-spark-125toks-97873b.html');
});

test('document without a mimeType takes the served Content-Type', async () => {
  const { sent, sendFile, restore } = wrapperWithFetch('text/html; charset=utf-8');
  try {
    await sendFile(URL_WITH_NAME, { fileName: 'report.html' });
  } finally {
    restore();
  }
  assert.equal(sent[0].fileMime, 'text/html');
});

test('voice note keeps its voice.ogg shape', async () => {
  const { sent, sendFile, restore } = wrapperWithFetch(null);
  try {
    await sendFile(Buffer.from('ogg'), { voiceNote: true, caption: 'hola' });
  } finally {
    restore();
  }
  assert.equal(sent[0].type, 'voice');
  assert.equal(sent[0].fileName, 'voice.ogg');
  assert.equal(sent[0].caption, 'hola');
});

test('sticker keeps its webp document shape', async () => {
  const { sent, sendFile, restore } = wrapperWithFetch(null);
  try {
    await sendFile(Buffer.from('webp'), { sticker: true });
  } finally {
    restore();
  }
  assert.equal(sent[0].type, 'document');
  assert.equal(sent[0].fileName, 'sticker.webp');
  assert.equal(sent[0].fileMime, 'image/webp');
});

test('video goes as InputMedia.video (not a document), with its caption', async () => {
  const { sent, sendFile, restore } = wrapperWithFetch(null);
  try {
    await sendFile(Buffer.from('mp4'), { video: true, caption: 'clip' });
  } finally {
    restore();
  }
  assert.equal(sent[0].type, 'video');
  assert.equal(sent[0].caption, 'clip');
  assert.notEqual(sent[0].type, 'document');
});

test('videoNote keeps its round video shape', async () => {
  const { sent, sendFile, restore } = wrapperWithFetch(null);
  try {
    await sendFile(Buffer.from('mp4'), { videoNote: true });
  } finally {
    restore();
  }
  assert.equal(sent[0].type, 'video');
  assert.equal((sent[0] as SentMedia & { isRound?: boolean }).isRound, true);
});
