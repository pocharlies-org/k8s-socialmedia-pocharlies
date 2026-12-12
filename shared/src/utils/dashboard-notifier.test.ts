import test from 'node:test';
import assert from 'node:assert/strict';
import {
  notifyAccountState,
  resetAccountStateAnnouncementsForTests,
} from './dashboard-notifier';

// DGX-2192 P2: a connector announces its connection state to dgx-messages'
// private account-state callback. Everything here runs against a fake receiver
// (globalThis.fetch is replaced) — no real traffic, no third-party messages.

interface Sent {
  url: string;
  body: Record<string, unknown>;
}

function fakeReceiver(): { sent: Sent[]; restore: () => void } {
  const sent: Sent[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  return {
    sent,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

async function withEnv(
  env: Record<string, string | undefined>,
  fn: () => Promise<void>
): Promise<void> {
  const previous: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    previous[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetAccountStateAnnouncementsForTests();
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetAccountStateAnnouncementsForTests();
  }
}

test('sin DASHBOARD_ACCOUNT_STATE_URL no sale ninguna llamada', async () => {
  const { sent, restore } = fakeReceiver();
  try {
    await withEnv(
      { DASHBOARD_ACCOUNT_STATE_URL: undefined, CONNECTOR_SHARED_SECRET: 's3cret', CONNECTOR_ACCOUNT: 'professional' },
      async () => {
        await notifyAccountState('whatsapp', 'connected');
        await notifyAccountState('whatsapp', 'disconnected');
        assert.deepEqual(sent, []);
      }
    );
  } finally {
    restore();
  }
});

test('con la variable puesta avisa con el id namespaced de DGX-2187', async () => {
  const { sent, restore } = fakeReceiver();
  try {
    await withEnv(
      {
        DASHBOARD_ACCOUNT_STATE_URL: 'http://dgx-messages.messages.svc.cluster.local:8001/',
        CONNECTOR_SHARED_SECRET: 's3cret',
        CONNECTOR_ACCOUNT: 'professional',
      },
      async () => {
        await notifyAccountState('whatsapp', 'connected');
        assert.equal(sent.length, 1);
        assert.equal(
          sent[0].url,
          'http://dgx-messages.messages.svc.cluster.local:8001/api/messages/_connector/account-state'
        );
        assert.deepEqual(sent[0].body, {
          account: 'whatsapp:professional',
          channel: 'whatsapp',
          state: 'connected',
        });
      }
    );
  } finally {
    restore();
  }
});

test('arranca una vez y solo repite en el cambio (no reenvía el mismo estado)', async () => {
  const { sent, restore } = fakeReceiver();
  try {
    await withEnv(
      {
        DASHBOARD_ACCOUNT_STATE_URL: 'http://dgx:8001',
        CONNECTOR_SHARED_SECRET: 's3cret',
        CONNECTOR_ACCOUNT: 'leila',
      },
      async () => {
        // startup
        await notifyAccountState('telegram', 'disconnected');
        // same state again (e.g. a re-emitted event) — must not re-send
        await notifyAccountState('telegram', 'disconnected');
        await notifyAccountState('telegram', 'disconnected');
        assert.equal(sent.length, 1);
        // a real change sends again
        await notifyAccountState('telegram', 'connected');
        assert.equal(sent.length, 2);
        assert.deepEqual(sent[1].body, {
          account: 'telegram:leila',
          channel: 'telegram',
          state: 'connected',
        });
      }
    );
  } finally {
    restore();
  }
});

test('cuenta sin CONNECTOR_ACCOUNT = personal (default de la casa)', async () => {
  const { sent, restore } = fakeReceiver();
  try {
    await withEnv(
      { DASHBOARD_ACCOUNT_STATE_URL: 'http://dgx:8001', CONNECTOR_SHARED_SECRET: 's3cret', CONNECTOR_ACCOUNT: undefined },
      async () => {
        await notifyAccountState('whatsapp', 'qr');
        assert.equal(sent.length, 1);
        assert.deepEqual(sent[0].body, {
          account: 'whatsapp:personal',
          channel: 'whatsapp',
          state: 'qr',
        });
      }
    );
  } finally {
    restore();
  }
});
