import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import {
  callFirmado,
  getFirmado,
  TEST_CONNECTOR_SECRET as SECRET,
  TEST_GROUP_ID as GROUP,
} from '../test-harness';
import { TelegramClientWrapper } from '../telegram-client';
import { createRouter } from './controller';

/**
 * MSG-63: person options of the Ficha for a direct Telegram chat.
 *   GET/POST /chats/:id/block    (http.telegram-connector.chats-block.v1)
 *   GET/POST /chats/:id/report   (http.telegram-connector.chats-report.v1)
 *   POST     /chats/:id/contact  (http.telegram-connector.chats-contact.v1)
 *   GET/POST /chats/:id/ttl      (http.telegram-connector.chats-ttl.v1)
 *
 * The happy paths go through the REAL wrapper over a fake mtcute client, which
 * pins the arguments reaching mtcute (blockUser/unblockUser, account.reportPeer
 * with the TL reason, addContact with the phone Telegram knows, setChatTtl).
 */

const PERSON = '5550001';

function rpc(code: number, text: string): Error {
  return Object.assign(new Error(`${code}: ${text}`), { code, text });
}

class FakeMtcute {
  readonly calls: Array<[string, unknown]> = [];
  kind: 'user' | 'chat' = 'user';
  blocked = false;
  ttlPeriod = 0;
  phone: string | null = '+34600111222';
  firstName = 'Bruno';
  lastName = 'Telegram';
  reportResult: unknown = true;
  rpcError: Error | null = null;

  withParams(): FakeMtcute {
    return this;
  }
  async resolvePeer(peer: unknown): Promise<Record<string, unknown>> {
    this.calls.push(['resolvePeer', peer]);
    return this.kind === 'user'
      ? { _: 'inputPeerUser', userId: Number(PERSON), accessHash: 1 }
      : { _: 'inputPeerChannel', channelId: 1, accessHash: 1 };
  }
  async getFullUser(peer: unknown): Promise<Record<string, unknown>> {
    this.calls.push(['getFullUser', peer]);
    if (this.rpcError) throw this.rpcError;
    return {
      isBlocked: this.blocked,
      ttlPeriod: this.ttlPeriod,
      phoneNumber: this.phone,
      firstName: this.firstName,
      lastName: this.lastName,
    };
  }
  async getFullChat(peer: unknown): Promise<Record<string, unknown>> {
    this.calls.push(['getFullChat', peer]);
    return { ttlPeriod: this.ttlPeriod };
  }
  async getPeer(peer: unknown): Promise<Record<string, unknown>> {
    this.calls.push(['getPeer', peer]);
    return {};
  }
  async blockUser(peer: unknown): Promise<void> {
    this.calls.push(['blockUser', peer]);
    this.blocked = true;
  }
  async unblockUser(peer: unknown): Promise<void> {
    this.calls.push(['unblockUser', peer]);
    this.blocked = false;
  }
  async setChatTtl(peer: unknown, period: number): Promise<void> {
    this.calls.push(['setChatTtl', [peer, period]]);
    this.ttlPeriod = period;
  }
  async addContact(params: unknown): Promise<void> {
    this.calls.push(['addContact', params]);
  }
  async call(request: unknown): Promise<unknown> {
    this.calls.push(['call', request]);
    if (this.rpcError) throw this.rpcError;
    return this.reportResult;
  }
}

const openServers: Array<() => Promise<void>> = [];
const serve = async (fake: FakeMtcute): Promise<string> => {
  const wrapper = new TelegramClientWrapper({ apiId: 1, apiHash: 'x', sessionString: 's' });
  const internals = wrapper as unknown as { client: unknown; connected: boolean; selfIsBot: boolean };
  internals.client = fake;
  internals.connected = true;
  internals.selfIsBot = false;
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createRouter(wrapper, SECRET));
  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  openServers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

afterEach(async () => {
  for (const close of openServers.splice(0)) await close();
  delete process.env.ENABLE_SENDING;
  delete process.env.EMERGENCY_DISABLE_SENDING;
});

const post = (base: string, path: string, body?: unknown) =>
  callFirmado(base, 'POST', path, SECRET, body);
const get = (base: string, path: string) => getFirmado(base, path, SECRET);
const called = (fake: FakeMtcute, name: string) => fake.calls.filter(([n]) => n === name);

// ─── Bloquear / desbloquear ─────────────────────────────────────────────────

test('GET /chats/:id/block lee el estado de la persona desde userFull.blocked', async () => {
  const fake = new FakeMtcute();
  fake.blocked = true;
  const base = await serve(fake);
  const r = await get(base, `/api/v1/chats/${PERSON}/block`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { chatId: PERSON, blocked: true, known: true });
  assert.deepEqual(called(fake, 'getFullUser'), [['getFullUser', Number(PERSON)]]);
});

test('POST /chats/:id/block bloquea con blockUser y confirma releyendo el estado', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  const r = await post(base, `/api/v1/chats/${PERSON}/block`, { action: 'block', confirm: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { chatId: PERSON, action: 'block', blocked: true, changed: true, confirmed: true });
  assert.deepEqual(called(fake, 'blockUser'), [['blockUser', Number(PERSON)]]);
});

test('POST /chats/:id/block desbloquea con unblockUser', async () => {
  const fake = new FakeMtcute();
  fake.blocked = true;
  const base = await serve(fake);
  const r = await post(base, `/api/v1/chats/${PERSON}/block`, { action: 'unblock', confirm: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.blocked, false);
  assert.equal(r.body.changed, true);
  assert.equal(r.body.confirmed, true);
  assert.deepEqual(called(fake, 'unblockUser'), [['unblockUser', Number(PERSON)]]);
});

test('POST /chats/:id/block ya bloqueado no toca Telegram (changed=false)', async () => {
  const fake = new FakeMtcute();
  fake.blocked = true;
  const base = await serve(fake);
  const r = await post(base, `/api/v1/chats/${PERSON}/block`, { action: 'block', confirm: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.changed, false);
  assert.equal(r.body.confirmed, true);
  assert.deepEqual(called(fake, 'blockUser'), []);
});

test('POST /chats/:id/block sin confirm o con acción inválida → 400 invalid_request', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  for (const body of [{ action: 'block' }, { action: 'block', confirm: false }, { action: 'x', confirm: true }, {}]) {
    const r = await post(base, `/api/v1/chats/${PERSON}/block`, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.failureClass, 'invalid_request');
  }
  assert.deepEqual(fake.calls, []);
});

test('un grupo no es una persona: 400 not_a_person sin tocar Telegram', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  for (const [method, path, body] of [
    ['GET', `/api/v1/chats/${GROUP}/block`, undefined],
    ['POST', `/api/v1/chats/${GROUP}/block`, { action: 'block', confirm: true }],
    ['GET', `/api/v1/chats/${GROUP}/report`, undefined],
    ['POST', `/api/v1/chats/${GROUP}/report`, { reason: 'spam', confirm: true }],
    ['POST', `/api/v1/chats/${GROUP}/contact`, { firstName: 'X' }],
  ] as Array<[string, string, unknown]>) {
    const r = method === 'GET' ? await get(base, path) : await post(base, path, body);
    assert.equal(r.status, 400, path);
    assert.equal(r.body.failureClass, 'not_a_person', path);
  }
  assert.deepEqual(fake.calls, []);
});

test('EMERGENCY_DISABLE_SENDING=true → 403 disabled_sending en las rutas nuevas sin tocar Telegram', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  process.env.EMERGENCY_DISABLE_SENDING = 'true';
  const cases: Array<[string, string, unknown]> = [
    ['GET', `/api/v1/chats/${PERSON}/block`, undefined],
    ['POST', `/api/v1/chats/${PERSON}/block`, { action: 'block', confirm: true }],
    ['GET', `/api/v1/chats/${PERSON}/report`, undefined],
    ['POST', `/api/v1/chats/${PERSON}/report`, { reason: 'spam', confirm: true }],
    ['POST', `/api/v1/chats/${PERSON}/contact`, { firstName: 'X' }],
    ['GET', `/api/v1/chats/${PERSON}/ttl`, undefined],
    ['POST', `/api/v1/chats/${PERSON}/ttl`, { period: 86400, confirm: true }],
  ];
  for (const [method, path, body] of cases) {
    const r = method === 'GET' ? await get(base, path) : await post(base, path, body);
    assert.equal(r.status, 403, path);
    assert.equal(r.body.failureClass, 'disabled_sending', path);
  }
  assert.deepEqual(fake.calls, []);
});

test('fallo de Telegram al bloquear → 422 rejected_by_telegram', async () => {
  const fake = new FakeMtcute();
  fake.rpcError = rpc(400, 'USER_ID_INVALID');
  const base = await serve(fake);
  const r = await post(base, `/api/v1/chats/${PERSON}/block`, { action: 'block', confirm: true });
  assert.equal(r.status, 422);
  assert.equal(r.body.failureClass, 'rejected_by_telegram');
});

// ─── Reportar a una persona ─────────────────────────────────────────────────

test('GET /chats/:id/report devuelve los motivos de Telegram', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  const r = await get(base, `/api/v1/chats/${PERSON}/report`);
  assert.equal(r.status, 200);
  const reasons = r.body.reasons as Array<{ id: string; label: string }>;
  assert.ok(Array.isArray(reasons) && reasons.length >= 5);
  assert.ok(reasons.some(x => x.id === 'spam' && x.label));
  assert.deepEqual(fake.calls, []);
});

test('POST /chats/:id/report llama account.reportPeer con el motivo TL y el comentario', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  const r = await post(base, `/api/v1/chats/${PERSON}/report`, {
    reason: 'spam',
    comment: '  escribe spam  ',
    confirm: true,
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { chatId: PERSON, reason: 'spam', reported: true });
  const call = called(fake, 'call')[0][1] as Record<string, unknown>;
  assert.equal(call._, 'account.reportPeer');
  assert.deepEqual(call.reason, { _: 'inputReportReasonSpam' });
  assert.equal(call.message, 'escribe spam');
  assert.deepEqual(call.peer, { _: 'inputPeerUser', userId: Number(PERSON), accessHash: 1 });
});

test('POST /chats/:id/report sin comentario no manda message', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  const r = await post(base, `/api/v1/chats/${PERSON}/report`, { reason: 'spam', confirm: true });
  assert.equal(r.status, 200);
  const call = called(fake, 'call')[0][1] as Record<string, unknown>;
  assert.equal(call._, 'account.reportPeer');
  assert.equal('message' in call, false);
});

test('POST /chats/:id/report: motivo desconocido, sin confirm o comentario largo → 400', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  for (const body of [
    { reason: 'inventado', confirm: true },
    { reason: 'spam' },
    { reason: 'spam', confirm: true, comment: 'x'.repeat(501) },
  ]) {
    const r = await post(base, `/api/v1/chats/${PERSON}/report`, body);
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal(r.body.failureClass, 'invalid_request');
  }
  assert.deepEqual(fake.calls, []);
});

test('POST /chats/:id/report: si Telegram no confirma → 502 not_confirmed', async () => {
  const fake = new FakeMtcute();
  fake.reportResult = false;
  const base = await serve(fake);
  const r = await post(base, `/api/v1/chats/${PERSON}/report`, { reason: 'other', confirm: true });
  assert.equal(r.status, 502);
  assert.equal(r.body.failureClass, 'not_confirmed');
});

// ─── Editar el nombre del contacto ──────────────────────────────────────────

test('POST /chats/:id/contact edita el contacto con contacts.addContact y su teléfono conocido', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  const r = await post(base, `/api/v1/chats/${PERSON}/contact`, {
    firstName: '  Bruno ',
    lastName: ' Nuevo ',
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, {
    chatId: PERSON,
    firstName: 'Bruno',
    lastName: 'Nuevo',
    name: 'Bruno Nuevo',
    changed: true,
  });
  assert.deepEqual(called(fake, 'addContact'), [
    [
      'addContact',
      { userId: Number(PERSON), firstName: 'Bruno', lastName: 'Nuevo', phone: '+34600111222' },
    ],
  ]);
});

test('POST /chats/:id/contact con el mismo nombre → changed=false (sigue llamando)', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  const r = await post(base, `/api/v1/chats/${PERSON}/contact`, { firstName: 'Bruno', lastName: 'Telegram' });
  assert.equal(r.status, 200);
  assert.equal(r.body.changed, false);
  assert.equal(called(fake, 'addContact').length, 1);
});

test('POST /chats/:id/contact sin nombre o demasiado largo → 400 invalid_request', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  for (const body of [{}, { firstName: '   ' }, { firstName: 'x'.repeat(65) }, { firstName: 'A', lastName: 'x'.repeat(65) }]) {
    const r = await post(base, `/api/v1/chats/${PERSON}/contact`, body);
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 40));
    assert.equal(r.body.failureClass, 'invalid_request');
  }
  assert.deepEqual(fake.calls, []);
});

// ─── Mensajes temporales ────────────────────────────────────────────────────

test('GET /chats/:id/ttl lee el temporizador de la persona', async () => {
  const fake = new FakeMtcute();
  fake.ttlPeriod = 604800;
  const base = await serve(fake);
  const r = await get(base, `/api/v1/chats/${PERSON}/ttl`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { chatId: PERSON, ttlPeriod: 604800 });
});

test('GET /chats/:id/ttl en un grupo lee el full del chat, no el de usuario', async () => {
  const fake = new FakeMtcute();
  fake.kind = 'chat';
  fake.ttlPeriod = 86400;
  const base = await serve(fake);
  const r = await get(base, `/api/v1/chats/${GROUP}/ttl`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { chatId: GROUP, ttlPeriod: 86400 });
  assert.deepEqual(called(fake, 'getFullChat'), [['getFullChat', Number(GROUP)]]);
  assert.deepEqual(called(fake, 'getFullUser'), []);
});

test('POST /chats/:id/ttl fija el plazo con setChatTtl y lo confirma releyendo', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  const r = await post(base, `/api/v1/chats/${PERSON}/ttl`, { period: 2592000, confirm: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, {
    chatId: PERSON,
    ttlPeriod: 2592000,
    previous: 0,
    changed: true,
    confirmed: true,
  });
  assert.deepEqual(called(fake, 'setChatTtl'), [['setChatTtl', [Number(PERSON), 2592000]]]);
});

test('POST /chats/:id/ttl apagar (0) y mismo plazo (changed=false, sin llamada)', async () => {
  const fake = new FakeMtcute();
  fake.ttlPeriod = 86400;
  const base = await serve(fake);
  const same = await post(base, `/api/v1/chats/${PERSON}/ttl`, { period: 86400, confirm: true });
  assert.equal(same.status, 200);
  assert.equal(same.body.changed, false);
  assert.equal(same.body.confirmed, true);
  assert.deepEqual(called(fake, 'setChatTtl'), []);
  const off = await post(base, `/api/v1/chats/${PERSON}/ttl`, { period: 0, confirm: true });
  assert.equal(off.status, 200);
  assert.equal(off.body.ttlPeriod, 0);
  assert.deepEqual(called(fake, 'setChatTtl'), [['setChatTtl', [Number(PERSON), 0]]]);
});

test('POST /chats/:id/ttl: plazo no admitido o sin confirm → 400 invalid_request', async () => {
  const fake = new FakeMtcute();
  const base = await serve(fake);
  for (const body of [
    { period: 3600, confirm: true },
    { period: '86400', confirm: true },
    { period: 86400 },
    {},
  ]) {
    const r = await post(base, `/api/v1/chats/${PERSON}/ttl`, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.failureClass, 'invalid_request');
  }
  assert.deepEqual(fake.calls, []);
});

test('sin firma → 401 en las rutas nuevas (HMAC como el resto del conector)', async () => {
  const base = await serve(new FakeMtcute());
  for (const path of [
    `/api/v1/chats/${PERSON}/block`,
    `/api/v1/chats/${PERSON}/report`,
    `/api/v1/chats/${PERSON}/ttl`,
  ]) {
    const r = await fetch(`${base}${path}`);
    assert.equal(r.status, 401, path);
  }
});
