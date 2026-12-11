import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { callFirmado, connectorFixture, TEST_CONNECTOR_SECRET as SECRET } from '../test-harness';

/**
 * DGX-2154: el icono de un tópico es un custom emoji. PATCH /chats/:id/topics/:topicId
 * acepta iconEmojiId (id decimal como string) y lo baja a messages.editForumTopic como Long;
 * GET /emojis/custom devuelve los emojis que la cuenta puede usar (pack por defecto
 * de Telegram + packs instalados), que es lo único que la consola debe ofrecer.
 *
 * Regresiones (foro privado, reproducido 10-12): la mtcute 0.29.7 instalada cierra
 * messages.editForumTopic con _findMessageInUpdate, que lanza tras una edición YA aplicada
 * (un edit de tópico no devuelve update de mensaje) — el conector debe responder 200 con
 * UNA sola escritura; y `icon: null` se cae (iconEmojiId queda omitido), así que quitar el
 * icono debe mandar el borrado explícito iconEmojiId=0, nunca omitir el campo.
 */

const CHAT = -1001234567890;
const serveBase = connectorFixture(SECRET, afterEach);

afterEach(() => {
  delete process.env.ENABLE_SENDING;
  delete process.env.EMERGENCY_DISABLE_SENDING;
});

/** El error real que lanza la mtcute instalada tras aplicar la edición (edit-forum-topic.js). */
const MTCUTE_UPDATE_ASSERTION =
  'Type assertion error at _findInUpdate (@ .updates[*]): expected updateNewMessage | ' +
  'updateNewChannelMessage | updateNewScheduledMessage, but got none';

class FakeMtcute {
  forumTopicCalls: Array<Record<string, unknown>> = [];
  rawCalls: Array<{ _: string; [k: string]: unknown }> = [];
  emojiStickerSets: Array<{ shortName?: string; title?: string }> = [];
  stickerSets = new Map<string, { title: string; stickers: { emoji: string; id: string }[] }>();
  calls: string[] = [];
  /** Lo que Telegram devuelve por messages.editForumTopic (contrato v1: updates). */
  editUpdates: { _: string; updates?: unknown[]; update?: unknown } = { _: 'updates', updates: [] };

  async resolvePeer(chatId: number) {
    return chatId;
  }
  async editForumTopic(params: Record<string, unknown>) {
    // La vía high-level de la mtcute instalada: aplica la edición y LUEZA lanza.
    // Si el conector vuelve a ella, toda regresión de escritura cae con 500.
    this.forumTopicCalls.push(params);
    throw new Error(MTCUTE_UPDATE_ASSERTION);
  }
  async call(request: { _: string; [k: string]: unknown }) {
    this.calls.push(request._);
    this.rawCalls.push(request);
    if (request._ === 'messages.getEmojiStickers') {
      return { _: 'messages.allStickers', sets: this.emojiStickerSets };
    }
    return this.editUpdates;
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

const editCalls = (fake: FakeMtcute) =>
  fake.rawCalls.filter(r => r._ === 'messages.editForumTopic');

test('regresión DGX-2154: Telegram acepta el cambio de icono sin update de mensaje → 200 con una sola escritura', async () => {
  const fake = new FakeMtcute();
  const base = await serveBase(fake);
  const r = await callFirmado(
    base, 'PATCH', `/api/v1/chats/${CHAT}/topics/4338`, SECRET, { iconEmojiId: '5312232506072583871' }
  );
  assert.equal(r.status, 200, `la edición aplicada no debe salir 500: ${JSON.stringify(r.body)}`);
  assert.equal(fake.forumTopicCalls.length, 0, 'no se pasa por la vía high-level que lanza tras aplicar');
  const writes = editCalls(fake);
  assert.equal(writes.length, 1, 'una sola escritura: no se repite el RPC tras el 200');
  assert.equal((writes[0].iconEmojiId as { toString(): string }).toString(), '5312232506072583871');
  assert.equal(writes[0].topicId, 4338);
  assert.equal('title' in writes[0], false);
});

test('regresión DGX-2154: clearIcon manda el borrado explícito (iconEmojiId 0), no omite el campo', async () => {
  const fake = new FakeMtcute();
  const base = await serveBase(fake);
  const r = await callFirmado(base, 'PATCH', `/api/v1/chats/${CHAT}/topics/4338`, SECRET, {
    clearIcon: true,
  });
  assert.equal(r.status, 200, `quitar el icono no debe salir 500: ${JSON.stringify(r.body)}`);
  const writes = editCalls(fake);
  assert.equal(writes.length, 1);
  assert.ok('iconEmojiId' in writes[0], 'el borrado va explícito: omitir el campo es TOPIC_NOT_MODIFIED');
  assert.equal((writes[0].iconEmojiId as { toString(): string }).toString(), '0');
});

test('closed (mismo RPC) responde 200 sin la aserción de update', async () => {
  const fake = new FakeMtcute();
  const base = await serveBase(fake);
  const r = await callFirmado(base, 'POST', `/api/v1/chats/${CHAT}/topics/4338/closed`, SECRET, {
    closed: true,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(fake.forumTopicCalls.length, 0);
  const writes = editCalls(fake);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].closed, true);
  assert.equal('iconEmojiId' in writes[0], false);
});

// Cliente v1 (contrato http.telegram-connector.chats-topics.v1, consumidor
// social_manage_forum): el 200 de PATCH y /closed lleva serviceMessageId — el id
// REAL del service message que Telegram devuelve en los updates (closed lo trae;
// el cambio de icono no devuelve mensaje → null honesto, nunca un id inventado).
test('cliente v1: /closed conserva serviceMessageId con el id real del service message', async () => {
  const fake = new FakeMtcute();
  fake.editUpdates = {
    _: 'updates',
    updates: [{ _: 'updateNewChannelMessage', message: { id: { toString: () => '777' } } }],
  };
  const base = await serveBase(fake);
  const r = await callFirmado(base, 'POST', `/api/v1/chats/${CHAT}/topics/4338/closed`, SECRET, {
    closed: true,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.serviceMessageId, '777', 'la forma v1 del 200 sigue sirviéndose');
});

test('cliente v1: PATCH de icono mantiene el campo serviceMessageId (null sin mensaje, sin inventar)', async () => {
  const fake = new FakeMtcute();
  const base = await serveBase(fake);
  const r = await callFirmado(
    base, 'PATCH', `/api/v1/chats/${CHAT}/topics/4338`, SECRET, { iconEmojiId: '5312232506072583871' }
  );
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok('serviceMessageId' in r.body, 'el campo del contrato v1 no desaparece de la respuesta');
  assert.equal(r.body.serviceMessageId, null, 'sin service message de Telegram no hay id que devolver');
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
  assert.equal(editCalls(fake).length, 0, 'ningún body inválido llega a Telegram');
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
