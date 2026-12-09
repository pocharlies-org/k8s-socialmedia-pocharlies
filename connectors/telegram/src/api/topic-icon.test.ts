import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { callFirmado, connectorFixture, TEST_CONNECTOR_SECRET as SECRET } from '../test-harness';

/**
 * DGX-2154: el icono de un tópico es un custom emoji. PATCH /chats/:id/topics/:topicId
 * acepta iconEmojiId (id decimal como string) y lo baja a editForumTopic como Long;
 * GET /emojis/custom devuelve los emojis que la cuenta puede usar (pack por defecto
 * de Telegram + packs instalados), que es lo único que la consola debe ofrecer.
 */

const CHAT = -1001234567890;
const serveBase = connectorFixture(SECRET, afterEach);

afterEach(() => {
  delete process.env.ENABLE_SENDING;
  delete process.env.EMERGENCY_DISABLE_SENDING;
});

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

test('PATCH con iconEmojiId baja el id a editForumTopic como Long', async () => {
  const fake = new FakeMtcute();
  const base = await serveBase(fake);
  const r = await callFirmado(
    base, 'PATCH', `/api/v1/chats/${CHAT}/topics/4338`, SECRET, { iconEmojiId: '5312232506072583871' }
  );
  assert.equal(r.status, 200);
  assert.equal(fake.forumTopicCalls.length, 1);
  const call = fake.forumTopicCalls[0];
  assert.equal((call.icon as { toString(): string }).toString(), '5312232506072583871');
  assert.equal(call.topicId, 4338);
  assert.equal('title' in call, false);
});

test('PATCH rechaza iconEmojiId no numérico y la combinación con clearIcon', async () => {
  const fake = new FakeMtcute();
  const base = await serveBase(fake);
  const path = `/api/v1/chats/${CHAT}/topics/4338`;
  const bad = await callFirmado(base, 'PATCH', path, SECRET, { iconEmojiId: 'hola' });
  assert.equal(bad.status, 400);
  assert.match(String(bad.body.error), /numeric string/);
  const zero = await callFirmado(base, 'PATCH', path, SECRET, { iconEmojiId: '0' });
  assert.equal(zero.status, 400);
  const both = await callFirmado(base, 'PATCH', path, SECRET, { iconEmojiId: '12', clearIcon: true });
  assert.equal(both.status, 400);
  assert.match(String(both.body.error), /mutually exclusive/);
  assert.equal(fake.forumTopicCalls.length, 0, 'ningún body inválido llega a Telegram');
});

test('PATCH con clearIcon sigue quitando el icono (icon: null)', async () => {
  const fake = new FakeMtcute();
  const base = await serveBase(fake);
  const r = await callFirmado(base, 'PATCH', `/api/v1/chats/${CHAT}/topics/4338`, SECRET, {
    clearIcon: true,
  });
  assert.equal(r.status, 200);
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
  const base = await serveBase(fake);
  const r = await callFirmado(base, 'GET', '/api/v1/emojis/custom', SECRET);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.emojis, [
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
  const base = await serveBase(fake);
  const r = await callFirmado(base, 'GET', '/api/v1/emojis/custom', SECRET);
  assert.equal(r.status, 200);
  assert.equal((r.body.emojis as unknown[]).length, 1);
});
