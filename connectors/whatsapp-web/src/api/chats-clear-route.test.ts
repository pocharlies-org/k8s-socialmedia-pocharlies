/**
 * MSG-64: «Vaciar chat» en el conector de WhatsApp — POST /chats/clear.
 *
 * Firma HMAC (body firmado con el id dentro), puerta de envío
 * (ENABLE_SENDING / EMERGENCY_DISABLE_SENDING) y confirm explícito. El cliente
 * de Baileys va simulado: aquí se comprueba la ruta y lo que recibe.
 *
 * Run: pnpm --filter @mcp-socialmedia/connector test
 */
import '../test-env';
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { createRouter } from './controller';
import { generateHMACSignature } from './auth';

const secret = 'clear-fixture';

async function serve(): Promise<{
  calls: unknown[][];
  post: (path: string, body: unknown, signed?: boolean) => Promise<Response>;
  close: () => Promise<void>;
}> {
  const calls: unknown[][] = [];
  const app = express();
  app.use(express.json());
  app.use(
    createRouter(
      {
        isConnected: () => true,
        getCachedState: () => 'open',
        clearChat: async (...args: unknown[]) => {
          calls.push(['clear', ...args]);
          return {
            action: 'clear',
            chatId: '34600@c.us',
            conversationId: 'whatsapp:34600@c.us',
            persisted: true,
            state: null,
          };
        },
      } as any,
      { getCurrentQR: () => null } as any,
      secret
    )
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (path: string, body: unknown, signed = true) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (signed) {
      headers['x-connector-timestamp'] = String(timestamp);
      headers['x-connector-signature'] = generateHMACSignature(body, timestamp, secret);
    }
    return fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body), headers });
  };
  return {
    calls,
    post,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve()))
      ),
  };
}

async function withSending<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.ENABLE_SENDING;
  if (value === undefined) delete process.env.ENABLE_SENDING;
  else process.env.ENABLE_SENDING = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.ENABLE_SENDING;
    else process.env.ENABLE_SENDING = previous;
  }
}

test('POST /chats/clear llama a clearChat con el id y devuelve cleared/confirmed', async () => {
  const s = await serve();
  try {
    const r = await withSending('true', () =>
      s.post('/chats/clear', { conversationId: '34600@c.us', confirm: true, actor: 'dani' })
    );
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), {
      action: 'clear',
      chatId: '34600@c.us',
      conversationId: 'whatsapp:34600@c.us',
      persisted: true,
      state: null,
      cleared: true,
      confirmed: true,
    });
    assert.deepEqual(s.calls, [['clear', '34600@c.us', { actor: 'dani' }]]);
  } finally {
    await s.close();
  }
});

test('sin confirm, sin id o sin firma no toca WhatsApp', async () => {
  const s = await serve();
  try {
    const noConfirm = await withSending('true', () =>
      s.post('/chats/clear', { conversationId: '34600@c.us' })
    );
    assert.equal(noConfirm.status, 400);
    assert.equal((await noConfirm.json()).failureClass, 'invalid_request');
    const noId = await withSending('true', () => s.post('/chats/clear', { confirm: true }));
    assert.equal(noId.status, 400);
    const unsigned = await withSending('true', () =>
      s.post('/chats/clear', { conversationId: '34600@c.us', confirm: true }, false)
    );
    assert.equal(unsigned.status, 401);
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
  }
});

test('con la puerta de envío cerrada responde 403 disabled_sending', async () => {
  const s = await serve();
  try {
    const r = await withSending('false', () =>
      s.post('/chats/clear', { conversationId: '34600@c.us', confirm: true })
    );
    assert.equal(r.status, 403);
    assert.equal((await r.json()).failureClass, 'disabled_sending');
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
  }
});
