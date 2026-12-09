import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { generateHMACSignature } from '@mcp-socialmedia/shared';
import { createRouter } from './controller';
import { TelegramClientWrapper } from '../telegram-client';

/**
 * DGX-2154: el icono de un tópico es un custom emoji. PATCH /chats/:id/topics/:topicId
 * acepta iconEmojiId (id decimal como string) y lo baja a editForumTopic como Long;
 * GET /emojis/custom devuelve los emojis que la cuenta puede usar (pack por defecto
 * de Telegram + packs instalados), que es lo único que la consola debe ofrecer.
 */

const SECRET = 'test-connector-secret';
const CHAT = -1001234567890;

class FakeMtcute {
  forumTopicCalls: Array<Record<string, unknown>> = [];
  emojiStickerSets: Array<{ shortName?: string; title?: string }> = [];
  stickerSets = new Map<string, { title: string; stickers: { emoji: string; id: string }[] }>();
  calls: string[] = [];

  async resolvePeer(chatId: number) {
    return chatId;
  }
  async editForumTopic(params: Record<string, unknown>) {
    this.forumTopicCalls.push(params);
    return { id: 1 };
  }
  async call(request: { _: string }) {
    this.calls.push(request._);
    return { _: 'messages.allStickers', sets: this.emojiStickerSets };
  }
  async getStickerSet(input: { system?: string } | string) {
    const key = typeof input === 'string' ? input : (input.system ?? '');
    this.calls.push(`getStickerSet:${key}`);
    const set = this.stickerSets.get(key);
    if (!set) throw new Error(`set ${key} not found`);
    return {
      title: set.title,
      stickers: set.stickers.map(s => ({
        emoji: s.emoji,
        sticker: { customEmojiId: { toString: () => s.id } },
      })),
    };
  }
}

function wrapperWith(fake: FakeMtcute): TelegramClientWrapper {
  const wrapper = new TelegramClientWrapper({ apiId: 1, apiHash: 'x', sessionString: 's' });
  const internals = wrapper as unknown as { client: unknown; connected: boolean };
  internals.client = fake;
  internals.connected = true;
  return wrapper;
}

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
  delete process.env.ENABLE_SENDING;
  delete process.env.EMERGENCY_DISABLE_SENDING;
});

async function serve(fake = new FakeMtcute()) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createRouter(wrapperWith(fake), SECRET, {}));
  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  open.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  return { base, fake };
}

function signed(method: string, body: unknown): RequestInit {
  const ts = Math.floor(Date.now() / 1000);
  return {
    method,
    headers: {
      'content-type': 'application/json',
      'x-connector-timestamp': String(ts),
      'x-connector-signature': generateHMACSignature(body, ts, SECRET),
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  };
}

test('PATCH con iconEmojiId baja el id a editForumTopic como Long', async () => {
  const { base, fake } = await serve();
  const res = await fetch(`${base}/chats/${CHAT}/topics/4338`, signed('PATCH', { iconEmojiId: '5312232506072583871' }));
  assert.equal(res.status, 200);
  assert.equal(fake.forumTopicCalls.length, 1);
  const call = fake.forumTopicCalls[0];
  assert.equal((call.icon as { toString(): string }).toString(), '5312232506072583871');
  assert.equal(call.topicId, 4338);
  assert.equal('title' in call, false);
});

test('PATCH rechaza iconEmojiId no numérico y la combinación con clearIcon', async () => {
  const { base, fake } = await serve();
  const url = `${base}/chats/${CHAT}/topics/4338`;
  const bad = await fetch(url, signed('PATCH', { iconEmojiId: 'hola' }));
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /numeric string/);
  const zero = await fetch(url, signed('PATCH', { iconEmojiId: '0' }));
  assert.equal(zero.status, 400);
  const both = await fetch(url, signed('PATCH', { iconEmojiId: '12', clearIcon: true }));
  assert.equal(both.status, 400);
  assert.match((await both.json()).error, /mutually exclusive/);
  assert.equal(fake.forumTopicCalls.length, 0, 'ningún body inválido llega a Telegram');
});

test('PATCH con clearIcon sigue quitando el icono (icon: null)', async () => {
  const { base, fake } = await serve();
  const res = await fetch(`${base}/chats/${CHAT}/topics/4338`, signed('PATCH', { clearIcon: true }));
  assert.equal(res.status, 200);
  assert.equal(fake.forumTopicCalls[0].icon, null);
});

test('GET /emojis/custom devuelve el pack por defecto y los instalados de la cuenta', async () => {
  const fake = new FakeMtcute();
  fake.emojiStickerSets = [{ shortName: 'mis_iconos', title: 'Mis iconos' }];
  fake.stickerSets.set('default_topic_icons', {
    title: 'Telegram (por defecto)',
    stickers: [{ emoji: '🏋️', id: '111' }],
  });
  fake.stickerSets.set('mis_iconos', {
    title: 'Mis iconos',
    stickers: [{ emoji: '💊', id: '222' }],
  });
  const { base } = await serve(fake);
  const res = await fetch(`${base}/emojis/custom`, signed('GET', {}));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { emojis: { id: string; emoji: string; pack: string }[] };
  assert.deepEqual(body.emojis, [
    { id: '111', emoji: '🏋️', pack: 'Telegram (por defecto)' },
    { id: '222', emoji: '💊', pack: 'Mis iconos' },
  ]);
  assert.deepEqual(fake.calls, [
    'messages.getEmojiStickers',
    'getStickerSet:default_topic_icons',
    'getStickerSet:mis_iconos',
  ]);
});

test('un pack instalado ilegible no vacía el picker', async () => {
  const fake = new FakeMtcute();
  fake.emojiStickerSets = [{ shortName: 'roto', title: 'Roto' }];
  fake.stickerSets.set('default_topic_icons', {
    title: 'Telegram (por defecto)',
    stickers: [{ emoji: '🏋️', id: '111' }],
  });
  const { base } = await serve(fake);
  const res = await fetch(`${base}/emojis/custom`, signed('GET', {}));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { emojis: unknown[] };
  assert.equal(body.emojis.length, 1);
});
