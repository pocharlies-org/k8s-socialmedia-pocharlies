/**
 * DGX-2241: `@<digits>` of a group member goes out as a real WhatsApp mention
 * (`mentions` next to the text); anything else stays plain text.
 *
 * Run: pnpm --filter @mcp-socialmedia/connector test
 */
import './test-env';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BaileysClient } from './baileys-client';
import { groupMentionJids } from './group-mentions';

const GROUP = '120363000000000001@g.us';
const PARTICIPANTS = [
  { id: '68642335125543@lid', phoneNumber: '34677431173@s.whatsapp.net' },
  { id: '88905923739738@lid' },
  { id: '34633333333@s.whatsapp.net' },
];

test('groupMentionJids: LID, phone of a LID member, phone jid; strangers, emails and URLs are not mentions', () => {
  assert.deepEqual(groupMentionJids('Hola @68642335125543 y @34633333333', PARTICIPANTS), [
    '68642335125543@lid',
    '34633333333@s.whatsapp.net',
  ]);
  assert.deepEqual(groupMentionJids('@34677431173 mira', PARTICIPANTS), ['68642335125543@lid']);
  assert.deepEqual(
    groupMentionJids('@99999999999 a@88905923739738 http://x/@88905923739738', PARTICIPANTS),
    []
  );
  assert.deepEqual(groupMentionJids('sin menciones', PARTICIPANTS), []);
});

function fakeClient(): { client: BaileysClient; sent: any[] } {
  const client = new BaileysClient('/tmp/unused-session', 'k'.repeat(16));
  const sent: any[] = [];
  const internals = client as any;
  internals.sock = {
    ev: { on: () => {}, emit: () => {} },
    user: { id: '34600111222:5@s.whatsapp.net' },
    sendMessage: async (jid: string, content: any) => {
      sent.push({ jid, content });
      return { key: { remoteJid: jid, id: `SENT${sent.length}`, fromMe: true } };
    },
  };
  internals.captureSendRecipients = async () => null;
  internals.groupMetaCache.set(GROUP, { id: GROUP, participants: PARTICIPANTS });
  return { client, sent };
}

test('a group text with @<digits> of a member carries mentions; a 1:1 text never does', async () => {
  const { client, sent } = fakeClient();
  const send = (jid: string, text: string) => (client as any).sendTextWithTimeout(jid, text, 1000);
  await send(GROUP, 'Hola @88905923739738');
  await send(GROUP, 'Hola a todos');
  await send('34633333333@s.whatsapp.net', 'Hola @88905923739738');
  assert.deepEqual(
    sent.map(s => s.content),
    [
      { text: 'Hola @88905923739738', mentions: ['88905923739738@lid'] },
      { text: 'Hola a todos' },
      { text: 'Hola @88905923739738' },
    ]
  );
});

test('without the group metadata the text still goes, without mentions', async () => {
  const { client, sent } = fakeClient();
  (client as any).groupMetaCache.clear();
  (client as any).sock.groupMetadata = async () => {
    throw new Error('metadata down');
  };
  await (client as any).sendTextWithTimeout(GROUP, 'Hola @88905923739738', 1000);
  assert.deepEqual(sent[0].content, { text: 'Hola @88905923739738' });
});
