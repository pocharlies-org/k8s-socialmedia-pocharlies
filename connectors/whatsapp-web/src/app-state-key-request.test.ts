import assert from 'node:assert/strict';
import { test } from 'node:test';
import { proto } from '@whiskeysockets/baileys';
import { requestMissingAppStateKeys, withAppStateKeyRequests } from './app-state-key-request';

// ---------------------------------------------------------------------------
// SKIRM-867: Baileys 7.1.0 (SC-7338) rewrote the app-state decode path.
// applyAppStatePage (Utils/app-state.ts) resolves every key id the page
// references with ONE keys.get('app-state-sync-key', ids) call and then throws
// Boom('app-state sync key is missing') — the park line no longer names the
// ids, so the log-parsing hook of DGX-1495 never fires and the phone is never
// asked. The ask must hang off the keystore read itself.
// ---------------------------------------------------------------------------

test('SKIRM-867: al procesar un patch con la clave ausente, el conector pide la clave al dispositivo principal', async () => {
  const sent: Array<{ jid: string; content: any; options: any }> = [];
  const sock = {
    user: { id: '34600000000:10@s.whatsapp.net' },
    relayMessage: async (jid: string, content: any, options: any) => {
      sent.push({ jid, content, options });
      return 'MSGID';
    },
  };
  // The multi-file store after sre deleted app-state-sync-key-* from the PVC:
  // no app-state key answers, every other type untouched.
  const store = {
    get: async (type: string, _ids: string[]) =>
      type === 'app-state-sync-key' ? {} : { '34600000000@s.whatsapp.net': {} },
    set: async () => {},
    clear: async () => {},
  };
  const requested = new Set<string>();
  const keys = withAppStateKeyRequests(store as any, ids => {
    void requestMissingAppStateKeys(sock as any, '34600000000@c.us', ids, requested);
  });

  // Exactly what Baileys 7.1.0 does when processing a patch whose mutation
  // rides on key "AAAAAAvU": one get with the referenced ids.
  const res = await keys.get('app-state-sync-key', ['AAAAAAvU']);
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(res, {}, 'the read still reports the key as absent');
  assert.equal(sent.length, 1, 'the missing key triggers exactly one ask');
  assert.equal(sent[0].jid, '34600000000@c.us', 'the ask goes to the primary device (self chat)');
  const pm = sent[0].content.protocolMessage;
  assert.equal(
    pm.type,
    proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,
    'the ask is the standard APP_STATE_SYNC_KEY_REQUEST protocol message'
  );
  assert.equal(pm.appStateSyncKeyRequest.keyIds[0].toString('base64'), 'AAAAAAvU');
  assert.equal(sent[0].options.additionalAttributes.category, 'peer');
});

test('SKIRM-867: una lectura servida completa no pide nada; otros tipos de clave no activan el ask', async () => {
  let asked: string[][] = [];
  const store = {
    get: async (type: string, ids: string[]) =>
      type === 'app-state-sync-key' ? Object.fromEntries(ids.map(id => [id, { keyData: Buffer.from('k') }])) : {},
    set: async () => {},
    clear: async () => {},
  };
  const keys = withAppStateKeyRequests(store as any, ids => asked.push(ids));
  await keys.get('app-state-sync-key', ['AAAAAAvU']);
  await keys.get('session', ['34600000000@s.whatsapp.net']);
  assert.deepEqual(asked, []);
});

test('SKIRM-867: el ask se repite por id ausente una sola vez por socket (set `requested` compartido)', async () => {
  const sent: string[] = [];
  const sock = {
    user: { id: '34600000000:10@s.whatsapp.net' },
    relayMessage: async (_jid: string, content: any) => {
      sent.push(content.protocolMessage.appStateSyncKeyRequest.keyIds[0].toString('base64'));
      return 'MSGID';
    },
  };
  const requested = new Set<string>();
  const store = { get: async () => ({}), set: async () => {}, clear: async () => {} };
  const keys = withAppStateKeyRequests(store as any, ids => {
    void requestMissingAppStateKeys(sock as any, 'me@c.us', ids, requested);
  });
  await keys.get('app-state-sync-key', ['AAAAAAvU']);
  await new Promise(resolve => setImmediate(resolve));
  await keys.get('app-state-sync-key', ['AAAAAAvU']);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ['AAAAAAvU'], 'the second park of the same socket does not re-ask');
});

test('relays the request to the primary device once per key, with the decoded key id', async () => {
  const sent: Array<{ jid: string; keyIds: Buffer[]; category?: string }> = [];
  const sock = {
    user: { id: '34600000000:10@s.whatsapp.net' },
    relayMessage: async (jid: string, content: any, options: any) => {
      sent.push({
        jid,
        keyIds: content.protocolMessage.appStateSyncKeyRequest.keyIds,
        category: options.additionalAttributes?.category,
      });
      return 'MSGID';
    },
  };
  const requested = new Set<string>();
  await requestMissingAppStateKeys(
    sock as any,
    '34600000000@c.us',
    ['AAAAAAvU', 'AAAAAAvU'],
    requested
  );
  await requestMissingAppStateKeys(sock as any, '34600000000@c.us', ['AAAAAAvU'], requested);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, '34600000000@c.us');
  assert.equal(sent[0].keyIds[0].toString('base64'), 'AAAAAAvU');
  assert.equal(sent[0].category, 'peer');
});

test('a failed request is forgotten so the next park retries it', async () => {
  const sock = {
    relayMessage: async () => {
      throw new Error('not connected');
    },
  };
  const requested = new Set<string>();
  const logs: string[] = [];
  await requestMissingAppStateKeys(sock as any, 'me@c.us', ['AAAAAAvU'], requested, l =>
    logs.push(l)
  );
  assert.equal(requested.has('AAAAAAvU'), false);
  assert.match(logs.join('\n'), /failed/);
});
