/**
 * DGX-2237: a message sent from the owner's phone (another device, key.fromMe)
 * reaches the connector, but its row is not stored while the database holds the
 * INSERT (14-12: the shared Postgres kept every COMMIT waiting 33 min). Messages+
 * kept saying «al día». The connector must announce «pendiente» while a received
 * message is still unstored, and «al_dia» once it lands.
 *
 * No socket and no DB: a fake sock captures the handlers, pg.Pool#query is
 * stubbed and the dashboard callback is a fake fetch.
 */
import './test-env';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { resetAccountStateAnnouncementsForTests } from '@mcp-socialmedia/shared';
import { BaileysClient } from './baileys-client';

test('own message from the phone with the store held: pendiente, then al_dia when stored', async () => {
  process.env.WA_INGEST_PENDING_MS = '30';
  process.env.DASHBOARD_ACCOUNT_STATE_URL = 'http://dgx-messages.test:8001';
  process.env.CONNECTOR_ACCOUNT = 'personal';
  resetAccountStateAnnouncementsForTests();

  let release!: () => void;
  const held = new Promise<void>(resolve => (release = resolve));
  const original = pg.Pool.prototype.query;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (pg.Pool.prototype as any).query = async function (sql: string) {
    if (/INSERT INTO messages/i.test(sql)) {
      await held;
      return { rows: [{ id: '1' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const states: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith('/_connector/account-state')) {
      states.push(JSON.parse(String(init?.body)).state);
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  try {
    const client = new BaileysClient('/tmp/unused-session', 'k'.repeat(16));
    const handlers: Record<string, (update: any) => Promise<unknown>> = {};
    const internals = client as any;
    internals.sock = {
      ev: { on: (event: string, fn: (update: any) => Promise<unknown>) => (handlers[event] = fn) },
      user: { id: '34999:3@s.whatsapp.net', lid: '9999:3@lid' },
      profilePictureUrl: async () => undefined,
      signalRepository: { lidMapping: { getLIDForPN: async () => null } },
      end: () => {},
    };
    internals.ready = true;
    internals.lastState = 'CONNECTED';
    internals.meJid = '34999@s.whatsapp.net';
    internals.bindSocketEvents(async () => {});

    const upsert = handlers['messages.upsert']({
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '9999@lid', id: '3AC45CB7295D8FA737F3', fromMe: true },
          message: { conversation: 'prueba desde el móvil' },
          messageTimestamp: Math.floor(Date.now() / 1000),
        },
      ],
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(states, ['pendiente'], 'a held store must announce pendiente');

    release();
    await upsert;
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(states, ['pendiente', 'al_dia'], 'once stored the account is al_dia again');
  } finally {
    globalThis.fetch = originalFetch;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (pg.Pool.prototype as any).query = original;
    delete process.env.WA_INGEST_PENDING_MS;
    delete process.env.DASHBOARD_ACCOUNT_STATE_URL;
    resetAccountStateAnnouncementsForTests();
  }
});
