import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { BaileysClient, hdDualUploadChild } from './baileys-client.js';

const child = (assoc: any) =>
  ({
    key: { id: 'HD1', remoteJid: 'x@s.whatsapp.net' },
    message: {
      associatedChildMessage: {
        message: {
          messageContextInfo: { messageAssociation: assoc },
          videoMessage: { seconds: 12 },
        },
      },
    },
  }) as any;

test('detects HD video (5) and image (10) children by parentMessageKey', () => {
  assert.deepEqual(hdDualUploadChild(child({ associationType: 5, parentMessageKey: { id: 'P1' } })), {
    parentId: 'P1',
    kind: 'VIDEO',
  });
  assert.deepEqual(
    hdDualUploadChild(child({ associationType: 10, parentMessageKey: { id: 'P2' } })),
    { parentId: 'P2', kind: 'IMAGE' }
  );
});

test('ignores other associations, missing parent and ordinary messages', () => {
  assert.equal(
    hdDualUploadChild(child({ associationType: 1, parentMessageKey: { id: 'P1' } })),
    null
  );
  assert.equal(hdDualUploadChild(child({ associationType: 5 })), null);
  assert.equal(hdDualUploadChild({ key: { id: 'M' }, message: { videoMessage: {} } } as any), null);
});

test('reads the association from the outer messageContextInfo too', () => {
  const msg = {
    key: { id: 'HD2' },
    message: {
      messageContextInfo: { messageAssociation: { associationType: 5, parentMessageKey: { id: 'P3' } } },
      associatedChildMessage: { message: { videoMessage: { seconds: 3 } } },
    },
  } as any;
  assert.deepEqual(hdDualUploadChild(msg), { parentId: 'P3', kind: 'VIDEO' });
});

test('ingestHdVariantChild stores the HD copy on the parent, not as its own message', async () => {
  const query = pg.Pool.prototype.query;
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const stored: unknown[][] = [];
  const client = Object.create(BaileysClient.prototype) as any;
  client.logger = { warn() {}, info() {} };
  client.downloadAndStoreMediaUnlocked = async (...args: unknown[]) => {
    stored.push(args);
    return { fileSize: 4 };
  };
  client.withMediaPersistenceLock = async (_key: string, fn: () => Promise<unknown>) => fn();
  (pg.Pool.prototype as any).query = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('FROM messages')) return { rows: [{ id: 'parent-uuid' }] };
    return { rows: [] };
  };
  try {
    const msg = child({ associationType: 10, parentMessageKey: { id: 'P1' } });
    assert.equal(await client.ingestHdVariantChild(msg, { parentId: 'P1', kind: 'IMAGE' }, {}), true);
    assert.equal(stored.length, 1);
    assert.equal(stored[0][1], 'parent-uuid');
    assert.equal(stored[0][2], 'IMAGE');
    assert.equal(stored[0][4], 'hd');
    assert.equal(calls.some(c => /INSERT INTO messages/.test(c.sql)), false);
    assert.equal(await client.ingestHdVariantChild(msg, { parentId: 'P1', kind: 'IMAGE' }, { skipMediaDownload: true }), false);
    assert.equal(stored.length, 1, 'no storeMedia: child keeps its own row');
    (pg.Pool.prototype as any).query = async () => ({ rows: [] });
    assert.equal(await client.ingestHdVariantChild(msg, { parentId: 'P2', kind: 'IMAGE' }, {}), false);
  } finally {
    pg.Pool.prototype.query = query;
  }
});
