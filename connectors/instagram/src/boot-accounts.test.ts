/**
 * SC-1258 — P0 para C10: tolerar cero cuentas de env con el store ON.
 *
 * Criterio C1:
 *  - flag ON + env de cuentas vacío → loadAccounts NO aborta (0 cuentas
 *    legacy, log claro), el conector arranca, /health responde 200 y la ruta
 *    por actor servida por el store funciona con filas fake del store.
 *  - flag OFF + env vacío → se conserva el `exit(1)` histórico. El spy de
 *    `onFatal` es exactamente el camino que en producción ejecuta
 *    `logger.error + process.exit(1)` (ver main.ts `die` por defecto).
 *
 * Criterio C2 (no regresión): con cuentas presentes el resultado es idéntico
 * con el flag ON o OFF — mismas claves, mismos tokens, sin abort.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { generateHMACSignature } from '@mcp-socialmedia/shared';
import type { CredentialChannel, CredentialStore, StoredCredential } from '@mcp-socialmedia/shared';
import { createInstagramApp, loadAccounts } from './main';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

/** Env without a single account field — the exact state C10 leaves behind. */
const EMPTY_ACCOUNTS_ENV = {
  INSTAGRAM_ACCOUNTS: '',
  INSTAGRAM_ACCESS_TOKEN: '',
} as NodeJS.ProcessEnv;

for (const businessAccountId of ['biz-a', '']) {
  test(`legacy env webhook requires raw-byte signature (business ID ${businessAccountId ? 'configured' : 'discovered'})`, async () => {
    const originalFetch = globalThis.fetch;
    const events: unknown[] = [];
    let server: Server | undefined;
    const env = {
      INSTAGRAM_ACCESS_TOKEN: 'test-access-token',
      INSTAGRAM_BUSINESS_ACCOUNT_ID: businessAccountId,
      FACEBOOK_APP_SECRET: 'test-app-secret',
      WEBHOOK_VERIFY_TOKEN: 'test-verify-token',
    };
    try {
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        if (String(url).includes('graph.instagram.com')) {
          return new Response(JSON.stringify({ id: 'biz-a' }), { status: 200 });
        }
        return originalFetch(url as never, init as never);
      }) as typeof fetch;
      const accounts = loadAccounts({ env });
      const app = await createInstagramApp({
        env,
        accounts,
        credentialStore: null,
        publisher: {
          publish(account, event) {
            events.push({ account, event });
          },
        },
      });
      const listening = await listen(app);
      server = listening.server;
      const body =
        '{ "object": "instagram", "entry": [{ "id": "biz-a", "messaging": [{ "sender": { "id": "sender-a" }, "recipient": { "id": "biz-a" }, "timestamp": 1700000000, "message": { "mid": "message-a", "text": "hello" } }] }] }';
      const sign = (raw: string) =>
        'sha256=' + createHmac('sha256', env.FACEBOOK_APP_SECRET).update(raw).digest('hex');
      const post = (signature?: string) =>
        originalFetch(listening.base + '/webhook', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(signature === undefined ? {} : { 'x-hub-signature-256': signature }),
          },
          body,
        });
      assert.equal((await post()).status, 401);
      assert.equal((await post('sha256=' + '0'.repeat(64))).status, 401);
      assert.equal((await post(sign(JSON.stringify(JSON.parse(body))))).status, 401);
      assert.equal(events.length, 0, 'unsigned or altered requests never publish events');
      assert.equal((await post(sign(body))).status, 200);
      assert.equal(events.length, 1);
      assert.equal((events[0] as { account: string }).account, 'default');
      assert.equal(
        (
          await originalFetch(
            listening.base +
              '/webhook?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=challenge'
          )
        ).status,
        200
      );
      accounts.get('default')!.config.appSecret = '';
      await new Promise<void>(resolve => server!.close(() => resolve()));
      server = undefined;
      const missingSecretApp = await createInstagramApp({
        env: { ...env, FACEBOOK_APP_SECRET: '' },
        accounts,
        credentialStore: null,
        publisher: { publish() {} },
      });
      const missingSecret = await listen(missingSecretApp);
      server = missingSecret.server;
      const postMissingSecret = () =>
        originalFetch(missingSecret.base + '/webhook', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
          body,
        });
      assert.equal(
        (await postMissingSecret()).status,
        503,
        'missing app secret never permits unsigned delivery'
      );
      assert.equal(events.length, 1);
    } finally {
      globalThis.fetch = originalFetch;
      if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    }
  });
}

test('registry app isolates account listing and keeps OAuth routes before account authorization', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ig-registry-app-')), 'accounts.json');
  writeFileSync(
    file,
    JSON.stringify([
      { channel: 'instagram', accountId: 'test-one', enabled: true, secretEnv: 'ONE' },
      { channel: 'instagram', accountId: 'second', enabled: true, secretEnv: 'TWO' },
    ])
  );
  const env = {
    SOCIAL_ACCOUNTS_FILE: file,
    INSTAGRAM_ACCOUNTS: 'test-one,second',
    ONE: 'one',
    TWO: 'two',
    CONNECTOR_SHARED_SECRET: CONNECTOR_KEY,
  };
  const accounts = loadAccounts({ env });
  assert.equal(accounts.size, 2);
  assert.equal(accounts.get('test-one')?.ready, false);
  const app = await createInstagramApp({
    env,
    accounts,
    credentialStore: null,
    publisher: { publish() {} },
  });
  const { server, base } = await listen(app);
  const get = (path: string, token = '') =>
    fetch(base + path, {
      headers: connectorHeaders({ authorization: `Bearer ${token}` }),
    });
  try {
    assert.deepEqual(await (await get('/health')).json(), { status: 'alive' });
    assert.equal((await get('/api/v1/accounts')).status, 401);
    const list = await get('/api/v1/accounts', 'one');
    assert.equal(list.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await list.json(), {
      accounts: [{ name: 'test-one', status: 'setup-required' }],
    });
    assert.equal((await get('/api/v1/second/profile', 'one')).status, 401);
    assert.equal((await get('/api/v1/test-one/profile', 'one')).status, 503);
    const oauth = await fetch(base + '/api/v1/oauth/instagram/authorize-url', {
      headers: connectorHeaders({ 'x-user-sub': 'test-user' }),
    });
    assert.equal(oauth.status, 400);
    assert.equal((await oauth.json()).error.code, 'instagram_pairing_unavailable');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

class FakeStore implements CredentialStore {
  rows = new Map<string, StoredCredential>();
  reads = 0;

  seed(key: string, payload: Record<string, unknown>): void {
    this.rows.set(`${key}/instagram`, {
      sessionKey: key,
      channel: 'instagram',
      payload: payload as StoredCredential['payload'],
      updatedAt: new Date(),
    });
  }
  async get(sessionKey: string, channel: CredentialChannel): Promise<StoredCredential | null> {
    this.reads++;
    return this.rows.get(`${sessionKey}/${channel}`) ?? null;
  }
  async put(
    sessionKey: string,
    channel: CredentialChannel,
    payload: Record<string, unknown>
  ): Promise<void> {
    this.rows.set(`${sessionKey}/${channel}`, {
      sessionKey,
      channel,
      payload: payload as StoredCredential['payload'],
      updatedAt: new Date(),
    });
  }
  async delete(sessionKey: string, channel: CredentialChannel): Promise<void> {
    this.rows.delete(`${sessionKey}/${channel}`);
  }
}

async function listen(app: Awaited<ReturnType<typeof createInstagramApp>>): Promise<{
  server: Server;
  base: string;
}> {
  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${port}` };
}

/** SKIRM-112: /api/v1 needs the connector signature; a GET signs `{}`. */
const CONNECTOR_KEY = 'boot-test-connector-key';
function connectorHeaders(extra: Record<string, string>): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000);
  return {
    'x-connector-timestamp': String(ts),
    'x-connector-signature': generateHMACSignature({}, ts, CONNECTOR_KEY),
    ...extra,
  };
}

test('flag ON + env de cuentas vacío → arranca con 0 legacy y log claro (C1)', () => {
  const infos: string[] = [];
  let fatalCalls = 0;
  const accounts = loadAccounts({
    env: EMPTY_ACCOUNTS_ENV,
    storeEnabled: true,
    onFatal: () => {
      fatalCalls++;
    },
    info: msg => infos.push(msg),
  });
  assert.equal(fatalCalls, 0, 'con el store ON cero cuentas NO es fatal');
  assert.equal(accounts.size, 0);
  assert.ok(
    infos.some(m => m.includes('0 legacy account(s), credential-store ENABLED')),
    `log claro ausente: ${JSON.stringify(infos)}`
  );
});

test('flag OFF + env vacío → se conserva el abort histórico (C1)', () => {
  // Sin onFatal inyectado, loadAccounts ejecuta el default: logger.error +
  // process.exit(1). El spy prueba que ESE camino se toma (es el mismo que
  // aborta el proceso en producción).
  const fatal: string[] = [];
  const accounts = loadAccounts({
    env: EMPTY_ACCOUNTS_ENV,
    storeEnabled: false,
    onFatal: msg => fatal.push(msg),
  });
  assert.equal(fatal.length, 1);
  assert.match(
    fatal[0],
    /No accounts configured\. Set INSTAGRAM_ACCOUNTS or INSTAGRAM_ACCESS_TOKEN\./
  );
  assert.equal(accounts.size, 0);

  // INSTAGRAM_ACCOUNTS malformado (enumera cuentas sin token) cae bajo la
  // misma regla: fatal con flag OFF, válido con flag ON.
  const malformed = { INSTAGRAM_ACCOUNTS: 'skirmshop,barbelpapis' } as NodeJS.ProcessEnv;
  const fatalOff: string[] = [];
  loadAccounts({ env: malformed, storeEnabled: false, onFatal: msg => fatalOff.push(msg) });
  assert.equal(fatalOff.length, 1);
  assert.match(fatalOff[0], /No valid accounts configured\./);
  const infos: string[] = [];
  const on = loadAccounts({
    env: malformed,
    storeEnabled: true,
    onFatal: () => {},
    info: m => infos.push(m),
  });
  // Con el store ON las cuentas enumeradas sin token NO se descartan: quedan
  // como store-only (ready false) para que /health por actor y el enrutado de
  // webhooks las conozcan.
  assert.equal(on.size, 2);
  assert.equal(on.get('skirmshop')?.ready, false);
  assert.ok(infos.some(m => m.includes('store-only')));
});

test('C2 no regresión: con cuentas presentes, flag ON y OFF dan el mismo mapa', () => {
  const env = {
    INSTAGRAM_ACCOUNTS: 'skirmshop, barbelpapis',
    INSTAGRAM_SKIRMSHOP_ACCESS_TOKEN: 'tok-a',
    INSTAGRAM_SKIRMSHOP_BUSINESS_ACCOUNT_ID: 'biz-a',
    INSTAGRAM_BARBELPAPIS_ACCESS_TOKEN: 'tok-b',
    INSTAGRAM_BARBELPAPIS_BUSINESS_ACCOUNT_ID: 'biz-b',
  } as NodeJS.ProcessEnv;
  let fatal = 0;
  const off = loadAccounts({ env, storeEnabled: false, onFatal: () => fatal++ });
  const on = loadAccounts({ env, storeEnabled: true, onFatal: () => fatal++ });
  assert.equal(fatal, 0);
  for (const accounts of [off, on]) {
    assert.deepEqual([...accounts.keys()], ['skirmshop', 'barbelpapis']);
    assert.equal(accounts.get('skirmshop')?.config.accessToken, 'tok-a');
    assert.equal(accounts.get('barbelpapis')?.config.businessAccountId, 'biz-b');
  }
});

test('boot con store ON y 0 cuentas: /health 200 y ruta por actor sirve desde el store (C1)', async () => {
  const originalFetch = globalThis.fetch;
  const profileCalls: string[] = [];
  try {
    // Instagram Graph stub: getProfile responde con el token que resolvió el store.
    // Sólo interceptamos las URLs de Meta — el test sigue llamando a /health y
    // a las rutas del conector con el fetch real.
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (!u.includes('graph.instagram.com') && !u.includes('graph.facebook.com')) {
        return originalFetch(url as never, init as never);
      }
      profileCalls.push(u);
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: '17841444094675941', username: 'mi_cuenta', followers_count: 7 }),
        text: async () => '',
      };
    }) as unknown as typeof fetch;

    const store = new FakeStore();
    store.seed('u-123:mi_cuenta', {
      accessToken: 'EAAL-store-token',
      businessAccountId: '17841444094675941',
      username: 'mi_cuenta',
      issuedAt: Date.now() - 3 * 24 * 3600 * 1000,
      expiresAt: Date.now() + 57 * 24 * 3600 * 1000,
    });

    const accounts = loadAccounts({
      env: EMPTY_ACCOUNTS_ENV,
      storeEnabled: true,
      onFatal: () => assert.fail('no debía abortar con el store ON'),
      info: () => {},
    });
    assert.equal(accounts.size, 0);

    const app = await createInstagramApp({
      env: {
        ...EMPTY_ACCOUNTS_ENV,
        CREDENTIAL_STORE_ENABLED: 'true',
        CONNECTOR_SHARED_SECRET: CONNECTOR_KEY,
      },
      accounts,
      credentialStore: store,
      publisher: { publish: () => {} },
    });
    const { server, base } = await listen(app);
    try {
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);
      const body = (await health.json()) as Record<string, unknown>;
      assert.equal(body.status, 'ok');
      assert.deepEqual(body.accounts, {}, '/health con 0 cuentas legacy debe ser un objeto vacío');

      // Ruta por actor: sin filas legacy, sólo el store puede servirla.
      const profile = await fetch(`${base}/api/v1/mi_cuenta/profile`, {
        headers: connectorHeaders({ 'x-user-sub': 'u-123' }),
      });
      const profileText = await profile.text();
      assert.equal(profile.status, 200, profileText);
      const prof = JSON.parse(profileText) as { username: string };
      assert.equal(prof.username, 'mi_cuenta');
      assert.equal(store.reads, 1, 'la petición debe haber leído exactamente la fila del store');
      assert.ok(
        profileCalls.some(u => u.includes('access_token=EAAL-store-token')),
        `el perfil debe servirse con el token de la fila del store: ${JSON.stringify(profileCalls)}`
      );

      // Un sub sin fila sigue recibiendo el error explícito (SC-1194 criterio 4).
      const denied = await fetch(`${base}/api/v1/mi_cuenta/profile`, {
        headers: connectorHeaders({ 'x-user-sub': 'pm-test-sin-fila' }),
      });
      assert.equal(denied.status, 400);
      const deniedBody = (await denied.json()) as { error: { code: string } };
      assert.equal(deniedBody.error.code, 'no_instagram_credential');
    } finally {
      server.close();
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('store-only accounts (INSTAGRAM_ACCOUNTS sin token) se registran y enrutan webhooks', async () => {
  const env = {
    INSTAGRAM_ACCOUNTS: 'skirmshop,barbelpapis',
    INSTAGRAM_SKIRMSHOP_BUSINESS_ACCOUNT_ID: '25864160563286488',
    INSTAGRAM_BARBELPAPIS_BUSINESS_ACCOUNT_ID: '26215012984785350',
    FACEBOOK_APP_SECRET: 'test-app-secret',
    WEBHOOK_VERIFY_TOKEN: 'test-verify-token',
    CONNECTOR_SHARED_SECRET: CONNECTOR_KEY,
  } as NodeJS.ProcessEnv;
  const accounts = loadAccounts({
    env,
    storeEnabled: true,
    onFatal: () => assert.fail('no debía abortar con el store ON'),
    info: () => {},
  });
  assert.deepEqual([...accounts.keys()], ['skirmshop', 'barbelpapis']);
  assert.equal(accounts.get('skirmshop')?.ready, false);

  const events: Array<{ account: string; text?: string }> = [];
  const app = await createInstagramApp({
    env,
    accounts,
    credentialStore: null,
    publisher: {
      publish(account, event) {
        events.push({ account, text: event.text });
      },
    },
  });
  const { server, base } = await listen(app);
  try {
    const raw = JSON.stringify({
      object: 'instagram',
      entry: [
        {
          id: '25864160563286488',
          messaging: [
            {
              sender: { id: 's-1' },
              recipient: { id: '25864160563286488' },
              timestamp: 1700000000,
              message: { mid: 'm-1', text: 'hola' },
            },
          ],
        },
      ],
    });
    const sign =
      'sha256=' + createHmac('sha256', env.FACEBOOK_APP_SECRET).update(raw).digest('hex');
    const res = await fetch(`${base}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign },
      body: raw,
    });
    assert.equal(res.status, 200);
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(
      events,
      [{ account: 'skirmshop', text: 'hola' }],
      'el id de negocio de una cuenta store-only debe enrutar el evento a su cuenta'
    );
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

// DGX-2020: a store-only account WITH an fbAccessToken must still register its IG user
// id (via the Facebook Login discovery branch) so its DMs route to it and not to the
// first account, and so the peer-username lookup has an authorized Graph surface.
// DGX-2028: a reply sent from the phone arrives with sender.id = our own IG id — the
// connector must name the thread by the peer (peerUsername from recipient.id) instead
// of by ourselves. One parameterized case per direction.
for (const c of [
  {
    name: 'DM entrante del par → senderUsername',
    sender: 's-1',
    recipient: '17841444094675941',
    expect: {
      senderUsername: 'pepe_gr',
      peerUsername: undefined,
      senderAvatarUrl: 'https://cdn/pepe.jpg',
      peerAvatarUrl: undefined,
    },
  },
  {
    name: 'eco de respuesta desde el móvil → peerUsername del recipient',
    sender: '17841444094675941',
    recipient: 's-1',
    expect: {
      senderUsername: undefined,
      peerUsername: 'pepe_gr',
      senderAvatarUrl: undefined,
      peerAvatarUrl: 'https://cdn/pepe.jpg',
    },
  },
]) {
  test(`store-only + fbAccessToken: ${c.name}`, async () => {
    const IG_USER_ID = '17841444094675941';
    const events: Array<Record<string, unknown>> = [];
    const env = {
      // barbelpapis first: the fallback for an unregistered recipient is the FIRST account,
      // so routing to skirmshop can only come from the id registered by the fb branch.
      INSTAGRAM_ACCOUNTS: 'barbelpapis,skirmshop',
      INSTAGRAM_BARBELPAPIS_BUSINESS_ACCOUNT_ID: '26215012984785350',
      INSTAGRAM_SKIRMSHOP_BUSINESS_ACCOUNT_ID: '25864160563286488',
      INSTAGRAM_SKIRMSHOP_FB_ACCESS_TOKEN: 'fb-user-token',
      FACEBOOK_APP_SECRET: 'test-app-secret',
      WEBHOOK_VERIFY_TOKEN: 'test-verify-token',
    } as NodeJS.ProcessEnv;
    stubInstagramGraph(IG_USER_ID, [
      { id: 's-1', username: 'pepe_gr', profile_picture_url: 'https://cdn/pepe.jpg' },
    ]);
    const { server, base } = await listen(await appWith(env, events));
    try {
      const status = await postSignedWebhook(base, env.FACEBOOK_APP_SECRET, {
        object: 'instagram',
        entry: [
          {
            id: IG_USER_ID,
            messaging: [
              {
                sender: { id: c.sender },
                recipient: { id: c.recipient },
                timestamp: 1700000000,
                message: { mid: 'm-1', text: 'hola' },
              },
            ],
          },
        ],
      });
      assert.equal(status, 200);
      await new Promise(r => setTimeout(r, 100));
      assert.deepEqual(
        events,
        [{ account: 'skirmshop', ...c.expect }],
        'el DM debe enrutarse a skirmshop (no al primer account) y publicarse nombrado por el par'
      );
    } finally {
      restoreFetch();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}

// DGX-2028: both accounts share the same system-user fbAccessToken, and /me/accounts
// answers only skirmshopes for it — without an explicit INSTAGRAM_<N>_INSTAGRAM_USER_ID
// the first account to boot claimed the other's routing. Each id must route to its own.
test('token fb compartido: cada id de IG enruta a su cuenta (user id explícito + no robar claims)', async () => {
  const SKIRM_ID = '17841444094675941';
  const BP_ID = '17841463712974291';
  const events: Array<{ account: string }> = [];
  const env = {
    INSTAGRAM_ACCOUNTS: 'barbelpapis,skirmshop',
    INSTAGRAM_BARBELPAPIS_BUSINESS_ACCOUNT_ID: '26215012984785350',
    INSTAGRAM_BARBELPAPIS_FB_ACCESS_TOKEN: 'fb-shared-token',
    INSTAGRAM_BARBELPAPIS_INSTAGRAM_USER_ID: BP_ID,
    INSTAGRAM_SKIRMSHOP_BUSINESS_ACCOUNT_ID: '25864160563286488',
    INSTAGRAM_SKIRMSHOP_FB_ACCESS_TOKEN: 'fb-shared-token',
    FACEBOOK_APP_SECRET: 'test-app-secret',
    WEBHOOK_VERIFY_TOKEN: 'test-verify-token',
  } as NodeJS.ProcessEnv;
  // /me/accounts answers ONLY skirmshopes — the production behavior of the shared token.
  stubInstagramGraph(SKIRM_ID, []);
  const { server, base } = await listen(await appWith(env, events));
  try {
    for (const [entryId, expected] of [
      [BP_ID, 'barbelpapis'],
      [SKIRM_ID, 'skirmshop'],
    ] as const) {
      await postSignedWebhook(base, env.FACEBOOK_APP_SECRET, {
        object: 'instagram',
        entry: [
          {
            id: entryId,
            messaging: [
              {
                sender: { id: 'peer-1' },
                recipient: { id: entryId },
                timestamp: 1700000000,
                message: { mid: `m-${entryId}`, text: 'hola' },
              },
            ],
          },
        ],
      });
      await new Promise(r => setTimeout(r, 100));
      assert.deepEqual(
        events.map(e => e.account),
        [expected],
        `el webhook con entry.id=${entryId} debe enrutar a ${expected}`
      );
      events.length = 0;
    }
  } finally {
    restoreFetch();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

const savedFetch = globalThis.fetch;
function restoreFetch(): void {
  globalThis.fetch = savedFetch;
}

/** Graph stub: /me/accounts answers only `ownId` (skirmshopes) and /conversations `peers`. */
function stubInstagramGraph(
  ownId: string,
  peers: Array<{ id: string; username: string; profile_picture_url?: string }>
): void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/me/accounts')) {
      return new Response(
        JSON.stringify({
          data: [{ instagram_business_account: { id: ownId, username: 'skirmshopes' } }],
        }),
        { status: 200 }
      );
    }
    if (u.includes('/conversations')) {
      return new Response(JSON.stringify({ data: [{ participants: { data: peers } }] }), {
        status: 200,
      });
    }
    if (u.includes('graph.instagram.com')) return new Response('{}', { status: 400 });
    return originalFetch(url as never, init as never);
  }) as typeof fetch;
}

async function appWith(env: NodeJS.ProcessEnv, events: Array<Record<string, unknown>>) {
  const accounts = loadAccounts({
    env,
    storeEnabled: true,
    onFatal: () => assert.fail('no debía abortar'),
    info: () => {},
  });
  return createInstagramApp({
    env,
    accounts,
    credentialStore: null,
    publisher: {
      publish(account, event) {
        events.push({
          account,
          senderUsername: event.senderUsername,
          peerUsername: event.peerUsername,
          senderAvatarUrl: event.senderAvatarUrl,
          peerAvatarUrl: event.peerAvatarUrl,
        });
      },
    },
  });
}

async function postSignedWebhook(
  base: string,
  appSecret: string,
  payload: unknown
): Promise<number> {
  const raw = JSON.stringify(payload);
  const sign = 'sha256=' + createHmac('sha256', appSecret).update(raw).digest('hex');
  const res = await fetch(`${base}/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign },
    body: raw,
  });
  return res.status;
}
