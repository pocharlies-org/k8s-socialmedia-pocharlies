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
//
// INFRA-2508: the phone ignored the 7.1.0 ask (category=peer wrapped in
// deviceSentMessage) and the connector sent one message per key. The patched
// Baileys sends peer messages unwrapped, and the ask now goes as ONE protocol
// message with every missing id, push_priority=high and the meta node — the
// shape WA Web / whatsmeow / upstream requestAppStateKeys use.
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
  assert.equal(pm.appStateSyncKeyRequest.keyIds[0].keyId.toString('base64'), 'AAAAAAvU');
  assert.equal(sent[0].options.additionalAttributes.category, 'peer');
  assert.equal(sent[0].options.additionalAttributes.push_priority, 'high');
  assert.deepEqual(sent[0].options.additionalNodes, [
    { tag: 'meta', attrs: { appdata: 'default' } },
  ]);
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
      sent.push(content.protocolMessage.appStateSyncKeyRequest.keyIds[0].keyId.toString('base64'));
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

test('INFRA-2508: asks for every missing key in ONE peer message, with decoded key ids and high push priority', async () => {
  const sent: Array<{ jid: string; content: any; options: any }> = [];
  const sock = {
    user: { id: '34600000000:10@s.whatsapp.net' },
    relayMessage: async (jid: string, content: any, options: any) => {
      sent.push({ jid, content, options });
      return 'MSGID';
    },
  };
  const requested = new Set<string>();
  await requestMissingAppStateKeys(
    sock as any,
    '34600000000@c.us',
    ['AAAAAAvU', 'AAAAAAvO', 'AAAAAAvU'],
    requested
  );
  await requestMissingAppStateKeys(sock as any, '34600000000@c.us', ['AAAAAAvU'], requested);
  await requestMissingAppStateKeys(sock as any, '34600000000@c.us', ['AAAAAAvO', 'AAAAAAwJ'], requested);
  assert.equal(sent.length, 2, 'one message per batch of not-yet-requested ids');
  assert.equal(sent[0].jid, '34600000000@c.us');
  const ids = sent[0].content.protocolMessage.appStateSyncKeyRequest.keyIds;
  assert.deepEqual(
    ids.map((entry: any) => entry.keyId.toString('base64')),
    ['AAAAAAvU', 'AAAAAAvO'],
    'the key ids go decoded (Buffer), not as base64 text'
  );
  assert.equal(sent[0].options.additionalAttributes.category, 'peer');
  assert.equal(sent[0].options.additionalAttributes.push_priority, 'high');
  assert.deepEqual(sent[0].options.additionalNodes, [
    { tag: 'meta', attrs: { appdata: 'default' } },
  ]);
  assert.deepEqual(
    sent[1].content.protocolMessage.appStateSyncKeyRequest.keyIds.map((entry: any) =>
      entry.keyId.toString('base64')
    ),
    ['AAAAAAwJ'],
    'an id already requested on this socket is not asked again'
  );
});

test('a failed request is forgotten so the next park retries it', async () => {
  const sock = {
    relayMessage: async () => {
      throw new Error('not connected');
    },
  };
  const requested = new Set<string>();
  const logs: string[] = [];
  await requestMissingAppStateKeys(sock as any, 'me@c.us', ['AAAAAAvU', 'AAAAAAvO'], requested, l =>
    logs.push(l)
  );
  assert.equal(requested.has('AAAAAAvU'), false);
  assert.equal(requested.has('AAAAAAvO'), false);
  assert.match(logs.join('\n'), /failed/);
});

// The patch on @whiskeysockets/baileys@7.1.0 carries the upstream fixes that make the
// phone answer. Checked on the installed source so a lost patch fails CI here.
test('INFRA-2508: the patched Baileys sends peer messages unwrapped and asks with the WA Web shape', async () => {
  const { readFile } = await import('node:fs/promises');
  const lib = `${process.cwd()}/node_modules/@whiskeysockets/baileys/lib`;

  const send = await readFile(`${lib}/Socket/messages-send.js`, 'utf8');
  assert.match(
    send,
    /const isPeerCategory = additionalAttributes\?\.\['category'\] === 'peer';/,
    'peer category detected at the own-device copy'
  );
  assert.match(
    send,
    /createParticipantNodes\(meRecipients, isPeerCategory \? message : meMsg \|\| message, extraAttrs\)/,
    'category=peer skips the deviceSentMessage wrapper (upstream 6d0b4a923b)'
  );

  const chats = await readFile(`${lib}/Socket/chats.js`, 'utf8');
  assert.match(
    chats,
    /version: wantsSnapshot \? '0' : String\(state\.version\)/,
    'a snapshot is asked with version 0 (upstream 3e60fe1b84, HIST-257)'
  );
  assert.match(chats, /const previousVersion = page\.snapshot \? 0 : state\.version;/);
  assert.match(
    chats,
    /const uploaded = \(await upload\(\)\) \?\? \(await upload\(\)\) \?\? \(await upload\(\)\);/,
    'a 409 patch conflict is retried instead of surfacing as 422 rejected_by_whatsapp'
  );

  const processMessage = await readFile(`${lib}/Utils/process-message.js`, 'utf8');
  assert.match(
    processMessage,
    /if \(!keyData\?\.keyData\?\.length\) \{/,
    'a key share without key data (phone does not have the key) is skipped'
  );
  assert.match(
    processMessage,
    /myAppStateKeyId: newestAppStateSyncKeyId\(creds\.myAppStateKeyId, newKeys\)/,
    'the current key stays the newest one when old keys arrive'
  );

  const { newestAppStateSyncKeyId } = await import(`${lib}/Utils/app-state.js`);
  // key id = 2 bytes device (BE) + 4 bytes epoch (BE), base64
  const keyId = (device: number, epoch: number) => {
    const b = Buffer.alloc(6);
    b.writeUInt16BE(device, 0);
    b.writeUInt32BE(epoch, 2);
    return b.toString('base64');
  };
  const newest = keyId(1, 30);
  const old = keyId(2, 20);
  assert.equal(newestAppStateSyncKeyId(newest, [old]), newest);
  assert.equal(newestAppStateSyncKeyId(undefined, [old, newest]), newest);
  assert.equal(newestAppStateSyncKeyId(newest, [keyId(0, 30)]), keyId(0, 30), 'lowest device wins a tie');
});
