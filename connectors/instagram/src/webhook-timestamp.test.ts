/**
 * DGX-1958 / DGX-2008 — the Instagram webhook arrives with `timestamp` in MILLISECONDS
 * (measured in prod: DMs stored as year 58883, which overflowed asyncpg and made
 * /api/messages/stats answer 500, and sorted the DMs above everything in /messages).
 * Both DM paths (`messaging.*` and `changes.messages`) must normalize s vs ms by magnitude
 * through `webhookTimestampToIso` instead of assuming seconds.
 *
 * App = the real `createWebhookRouter` behind its signature guard; requests go through `fetch`.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import {
  createWebhookRouter,
  mapPeers,
  attachmentPreview,
  webhookTimestampToIso,
  WebhookEvent,
} from './webhook';

const SECRET = 'app-secret-000000000000000000';
const BIZ_ID = 'biz-acct';

const sign = (body: string): string =>
  'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex');

const changesBody = (timestamp: unknown): string =>
  JSON.stringify({
    object: 'instagram',
    entry: [
      {
        id: BIZ_ID,
        changes: [
          {
            field: 'messages',
            value: {
              sender: { id: 'user-1' },
              recipient: { id: BIZ_ID },
              message: { mid: 'mid-1', text: 'hola' },
              ...(timestamp === undefined ? {} : { timestamp }),
            },
          },
        ],
      },
    ],
  });

async function boot(): Promise<{
  base: string;
  events: WebhookEvent[];
  close(): Promise<void>;
}> {
  const events: WebhookEvent[] = [];
  const router = createWebhookRouter(
    'verify-token',
    new Map([[BIZ_ID, 'skirmshop']]),
    (_account, event) => events.push(event),
    { secrets: [SECRET], log: { warn: () => {} } }
  );
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => ((req as any).rawBody = buf) }));
  app.use(router);
  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    events,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

const post = async (base: string, body: string): Promise<number> =>
  (
    await fetch(`${base}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
      body,
    })
  ).status;

test('changes.messages timestamp in ms stays in ms (DGX-1958)', async t => {
  const app = await boot();
  t.after(() => app.close());
  const ms = 1795989241639; // the prod value that became year 58883
  assert.equal(await post(app.base, changesBody(ms)), 200);
  assert.equal(app.events.length, 1);
  assert.equal(app.events[0].timestamp, new Date(ms).toISOString());
});

test('seconds and numeric strings still normalize to the same instant', async t => {
  const app = await boot();
  t.after(() => app.close());
  assert.equal(await post(app.base, changesBody(1700000000)), 200);
  assert.equal(await post(app.base, changesBody('1700000000')), 200);
  assert.equal(app.events.length, 2);
  for (const event of app.events) {
    assert.equal(event.timestamp, new Date(1700000000000).toISOString());
  }
});

test('missing timestamp falls back to now, not Invalid Date', async t => {
  const app = await boot();
  t.after(() => app.close());
  const before = Date.now();
  assert.equal(await post(app.base, changesBody(undefined)), 200);
  assert.equal(app.events.length, 1);
  const ts = Date.parse(app.events[0].timestamp);
  assert.ok(
    ts >= before - 1000 && ts <= Date.now() + 1000,
    `fallback out of range: ${app.events[0].timestamp}`
  );
});

test('webhookTimestampToIso: ms passthrough, seconds converted, invalid falls to now (DGX-2008)', () => {
  const MS = 1_764_492_000_000;
  assert.equal(webhookTimestampToIso(MS), new Date(MS).toISOString());
  assert.equal(webhookTimestampToIso(String(MS)), new Date(MS).toISOString());
  assert.equal(webhookTimestampToIso(MS / 1000), new Date(MS).toISOString());
  for (const bad of [undefined, 0, 'abc', NaN]) {
    const iso = webhookTimestampToIso(bad as number | string | undefined);
    assert.ok(Math.abs(Date.now() - Date.parse(iso)) < 60_000, String(bad));
  }
});

test('mapPeers: id→perfil (username + foto) desde el payload de conversaciones (DGX-2020, DGX-2032)', () => {
  const map = mapPeers({
    data: [
      {
        participants: {
          data: [
            { id: '111', username: 'akastaten', profile_picture_url: 'https://cdn/p111.jpg' },
            { id: '222' },
          ],
        },
      },
      { participants: { data: [{ id: '333', username: 'rimbo_jr_' }] } },
      {},
    ],
  });
  assert.equal(map.get('111')?.username, 'akastaten');
  assert.equal(map.get('111')?.picture, 'https://cdn/p111.jpg');
  assert.equal(map.get('333')?.username, 'rimbo_jr_');
  assert.equal(map.has('222'), false);
  assert.equal(mapPeers(null).size, 0);
});

test('attachmentPreview: ningún tipo queda como [unsupported_type] (DGX-2032)', () => {
  assert.equal(attachmentPreview('image'), '📷 Foto');
  assert.equal(attachmentPreview('unsupported_type'), '📩 Mensaje no compatible');
  assert.equal(attachmentPreview('story_mention'), '📖 Mención en una historia');
  assert.equal(attachmentPreview('reel_compartido'), '📩 Mensaje (reel_compartido)');
  assert.equal(attachmentPreview(undefined), '📎 Adjunto');
});
