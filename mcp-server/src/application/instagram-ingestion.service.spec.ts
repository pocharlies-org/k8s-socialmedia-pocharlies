import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetAccountRegistryCache } from '../domain/account-registry';
import { InstagramIngestionService, type InstagramEvent } from './instagram-ingestion.service';

jest.mock('pino', () => () => ({
  info: jest.fn(),
  debug: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

function capture() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: jest.fn(async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return { rowCount: 1, rows: [] };
    }),
  };
  return { calls, service: new InstagramIngestionService(pool as any) };
}

const dm = (account: string): InstagramEvent => ({
  platform: 'instagram',
  account,
  eventType: 'dm',
  senderId: '17841400000000001',
  senderUsername: 'buyer',
  conversationId: 't1',
  messageId: 'm1',
  text: 'hola',
  timestamp: '2026-09-24T10:00:00.000Z',
});

const insertInto = (calls: Array<{ sql: string; params: unknown[] }>, table: string) =>
  calls.find(c => c.sql.includes(`INSERT INTO ${table} `))!.params;

describe('InstagramIngestionService avatares (DGX-2032)', () => {
  it('copia la foto del par a storage y la escribe en conversations.avatar_url', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rowCount: 1, rows: [] };
      }),
    };
    const uploads: string[] = [];
    const storage = {
      uploadFile: async (key: string) => {
        uploads.push(key);
        return `s3://bucket/${key}`;
      },
    };
    const service = new InstagramIngestionService(pool as any, storage as any);
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(Buffer.from('img'), { headers: { 'content-type': 'image/jpeg' } })
      );
    await service.handleEvent({ ...dm('skirmshop'), peerAvatarUrl: 'https://cdn/par.jpg' });
    expect(uploads).toEqual(['avatars/conversations/ig_skirmshop_thread_t1']);
    // params: [convId, name, isGroup, type, ts, account, avatarRef]
    expect(insertInto(calls, 'conversations')[6]).toBe(
      's3://bucket/avatars/conversations/ig_skirmshop_thread_t1'
    );
    // La ingesta IG reventaba en prod con «INSERT has more target columns than
    // expressions»: columnas 8, placeholders 7. Ningún test miraba el SQL.
    for (const c of calls) {
      const max = Math.max(...[...c.sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1])));
      expect(max).toBe(c.params.length);
    }
    fetchSpy.mockRestore();
  });

  it('sin foto en el evento deja avatar_url en null (COALESCE conserva la anterior)', async () => {
    const shop = capture();
    await shop.service.handleEvent(dm('skirmshop'));
    expect(insertInto(shop.calls, 'conversations')[6]).toBeNull();
  });
});

describe('InstagramIngestionService account isolation', () => {
  it('files each account under its registry namespace', async () => {
    const shop = capture();
    await shop.service.handleEvent(dm('skirmshop'));
    expect(insertInto(shop.calls, 'messages')[7]).toBe('professional');

    const other = capture();
    await other.service.handleEvent(dm('barbelpapis'));
    expect(insertInto(other.calls, 'messages')[7]).toBe('personal');
  });

  it('keeps the same sender as two participants across two accounts', async () => {
    const a = capture();
    const b = capture();
    await a.service.handleEvent(dm('skirmshop'));
    await b.service.handleEvent(dm('barbelpapis'));
    const pa = insertInto(a.calls, 'participants')[0];
    const pb = insertInto(b.calls, 'participants')[0];
    expect(pa).toBe('ig_skirmshop_17841400000000001');
    expect(pb).toBe('ig_barbelpapis_17841400000000001');
    expect(insertInto(a.calls, 'messages')[2]).toBe(pa); // sender_wa_id matches
  });

  it('keeps conversation and message ids unchanged (no split of existing threads)', async () => {
    const { calls, service } = capture();
    await service.handleEvent(dm('skirmshop'));
    expect(insertInto(calls, 'conversations')[0]).toBe('ig_skirmshop_thread_t1');
    expect(insertInto(calls, 'messages')[0]).toBe('ig_skirmshop_m1');
  });

  it('refuses an undeclared account instead of filing it under personal', async () => {
    const { calls, service } = capture();
    await expect(service.handleEvent(dm('ghost'))).rejects.toThrow(
      'Unknown or disabled instagram account: ghost'
    );
    expect(calls).toHaveLength(0);
  });
});

// DGX-1978: the connector publishes our own sends with direction OUTBOUND.
describe('InstagramIngestionService outbound sends', () => {
  it('stores an OUTBOUND dm without overwriting the thread name', async () => {
    const { calls, service } = capture();
    await service.handleEvent({
      ...dm('skirmshop'),
      direction: 'OUTBOUND',
      senderId: '17841444094675941',
      senderUsername: undefined,
      conversationId: '17841400000000001-17841444094675941',
      messageId: 'sent-m1',
      text: 'gracias!',
    });
    const msg = insertInto(calls, 'messages');
    expect(msg[8]).toBe('OUTBOUND');
    expect(msg[2]).toBe('ig_skirmshop_17841444094675941');
    expect(insertInto(calls, 'conversations')[1]).toBeNull(); // name kept by COALESCE
  });

  it('keeps inbound events INBOUND (direction absent in the payload)', async () => {
    const { calls, service } = capture();
    await service.handleEvent(dm('skirmshop'));
    expect(insertInto(calls, 'messages')[8]).toBe('INBOUND');
  });
});

// SKIRM-107: Instagram files its rows under `ig_<account>_…` keys and never goes
// through accountKey, so the cross-account guard leaves this path as it was.
describe('InstagramIngestionService and the cross-account guard', () => {
  it('stores an id that looks namespaced to another account under its ig_ key, as before', async () => {
    const { calls, service } = capture();
    await service.handleEvent({
      ...dm('skirmshop'),
      senderId: 'leila:1',
      conversationId: 'leila:t1',
      messageId: 'leila:m1',
    });
    expect(insertInto(calls, 'conversations')[0]).toBe('ig_skirmshop_thread_leila:t1');
    expect(insertInto(calls, 'messages')[0]).toBe('ig_skirmshop_leila:m1');
    expect(insertInto(calls, 'messages')[7]).toBe('professional');
  });

  it('a disabled Instagram account is still refused, as before', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-ingestion-'));
    const file = path.join(dir, 'accounts.json');
    fs.writeFileSync(
      file,
      JSON.stringify([
        { channel: 'whatsapp', accountId: 'personal', connectorUrl: 'http://wa-personal:3001' },
        { channel: 'instagram', accountId: 'old_ig', namespace: 'personal', enabled: false },
      ])
    );
    const previous = process.env.SOCIAL_ACCOUNTS_FILE;
    process.env.SOCIAL_ACCOUNTS_FILE = file;
    resetAccountRegistryCache();
    try {
      const { calls, service } = capture();
      await expect(service.handleEvent(dm('old_ig'))).rejects.toThrow(
        'Unknown or disabled instagram account: old_ig'
      );
      expect(calls).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.SOCIAL_ACCOUNTS_FILE;
      else process.env.SOCIAL_ACCOUNTS_FILE = previous;
      resetAccountRegistryCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
