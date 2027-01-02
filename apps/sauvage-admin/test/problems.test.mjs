import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dayWindow, yesterdayStr, isProblemsDue, localDateStr, filterEligible, isOnlyInternalLinks, isCommand,
  buildSystemPrompt, buildUserPrompt, chunkBatches, parseFindings, lucaNoticeText, kindLabel,
  PROBLEMS_PROMPT_VERSION, PROBLEM_KINDS, MAX_PROMPT_TEXT,
} from '../lib/problems.mjs';

const VERIFIED = 'professional:tg_-1003365295248';
const OPEN = 'professional:tg_-1003672565710';

test('S3 problems: ventana del día en Madrid (invierno y verano)', () => {
  const inv = dayWindow('2027-01-01');
  assert.equal(inv.start.toISOString(), '2026-12-31T23:00:00.000Z');
  assert.equal(inv.end.toISOString(), '2027-01-01T23:00:00.000Z');
  const ver = dayWindow('2027-07-01');
  assert.equal(ver.start.toISOString(), '2027-06-30T22:00:00.000Z');
  assert.equal(ver.end.toISOString(), '2027-07-01T22:00:00.000Z');
  assert.equal(yesterdayStr(new Date('2027-01-02T03:00:00Z')), '2027-01-01');
  assert.equal(localDateStr(new Date('2027-01-01T23:30:00Z')), '2027-01-02');
});

test('S3 problems: hora de arranque (00:20 Madrid) y variaciones de hora', () => {
  assert.equal(isProblemsDue(new Date('2027-01-01T23:10:00Z')), false); // 00:10 Madrid
  assert.equal(isProblemsDue(new Date('2027-01-01T23:20:00Z')), true);  // 00:20 Madrid
  assert.equal(isProblemsDue(new Date('2027-01-02T01:00:00Z'), { hour: 5 }), false);
  assert.equal(isProblemsDue(new Date('2027-01-02T04:30:00Z'), { hour: 5 }), true);
});

test('S3 problems: filtros excluyen admins, bots, comandos, enlaces internos, temas y borrados', () => {
  assert.equal(isCommand('  /start'), true);
  assert.equal(isCommand('hola / que tal'), false);
  assert.equal(isOnlyInternalLinks('https://t.me/c/1003365295248/906/12'), true);
  assert.equal(isOnlyInternalLinks('mira https://t.me/c/1003672565710/3/4'), false);
  assert.equal(isOnlyInternalLinks('https://t.me/c/1003672565710/3/4'), true);
  assert.equal(isOnlyInternalLinks('https://t.me/sauvageclub'), true);
  assert.equal(isOnlyInternalLinks('https://t.me/c/1003365295248/906/12 y algo más'), false);
  assert.equal(isOnlyInternalLinks('https://example.com/algo'), false);

  const rows = [
    { id: 1, conversation_id: VERIFIED, message_type: 'TEXT', topic_id: null, content: 'hola', sender_wa_id: 'professional:tg_10', sender_name: 'Persona Diez', wa_timestamp: '2027-01-01T10:00:00Z' },
    { id: 2, conversation_id: VERIFIED, message_type: 'TEXT', topic_id: null, content: 'soy admin', sender_wa_id: 'professional:tg_11', sender_name: 'Admin', wa_timestamp: '2027-01-01T10:00:01Z' },
    { id: 3, conversation_id: VERIFIED, message_type: 'TEXT', topic_id: null, content: 'soy bot', sender_wa_id: 'professional:tg_99', sender_name: 'Bot', wa_timestamp: '2027-01-01T10:00:02Z' },
    { id: 4, conversation_id: VERIFIED, message_type: 'TEXT', topic_id: null, content: '/reglas', sender_wa_id: 'professional:tg_10', wa_timestamp: '2027-01-01T10:00:03Z' },
    { id: 5, conversation_id: VERIFIED, message_type: 'TEXT', topic_id: null, content: 'https://t.me/c/1003365295248/906/12', sender_wa_id: 'professional:tg_10', wa_timestamp: '2027-01-01T10:00:04Z' },
    { id: 6, conversation_id: VERIFIED, message_type: 'TEXT', topic_id: '906', content: 'presentación', sender_wa_id: 'professional:tg_10', wa_timestamp: '2027-01-01T10:00:05Z' },
    { id: 7, conversation_id: VERIFIED, message_type: 'PHOTO', topic_id: null, content: '', sender_wa_id: 'professional:tg_10', wa_timestamp: '2027-01-01T10:00:06Z' },
    { id: 8, conversation_id: VERIFIED, message_type: 'TEXT', topic_id: null, content: 'borrado', sender_wa_id: 'professional:tg_10', is_deleted: true, wa_timestamp: '2027-01-01T10:00:07Z' },
    { id: 9, conversation_id: OPEN, message_type: 'TEXT', topic_id: null, content: 'abierto normal', sender_wa_id: 'professional:tg_20', wa_timestamp: '2027-01-01T10:00:08Z' },
    { id: 10, conversation_id: OPEN, message_type: 'TEXT', topic_id: null, content: 'admin del abierto', sender_wa_id: 'professional:tg_42', wa_timestamp: '2027-01-01T10:00:09Z' },
  ];
  const adminsByChat = new Map([['-1003365295248', new Set(['11', '33285833'])], ['-1003672565710', new Set(['42', '33285833'])]]);
  const out = filterEligible(rows, { adminsByChat, botIds: new Set(['99']) });
  assert.deepEqual(out.map(m => m.messageId), ['1', '9']);
  assert.equal(out[0].chatId, '-1003365295248');
  assert.equal(out[1].chatId, '-1003672565710');
});

test('S3 problems: prompt versionado con las normas de Dani y respuesta estricta', () => {
  assert.equal(PROBLEMS_PROMPT_VERSION, 'v4');
  const sys = buildSystemPrompt();
  for (const s of ['sexo', 'insulto_acoso', 'publicidad', 'spam', 'competencia', 'privado_sin_permiso', 'dudoso', 'Verificados']) assert.match(sys, new RegExp(s, 'i'));
  const msg = { messageId: '15', senderName: 'Alguien', content: 'x'.repeat(MAX_PROMPT_TEXT + 50) };
  const user = buildUserPrompt([msg], { chatKind: 'open' });
  assert.match(user, /\[id=15\]/);
  assert.ok(user.includes('x'.repeat(MAX_PROMPT_TEXT)));
  assert.ok(!user.includes('x'.repeat(MAX_PROMPT_TEXT + 1)));
  assert.deepEqual(chunkBatches([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);

  const parsed = parseFindings('```json\n[{"id":15,"kind":"spam","verdict":"dudoso","reason":"Repite mensajes"},{"id":99,"kind":"spam","verdict":"problema","reason":"no está"},{"id":15,"kind":"raro","verdict":"problema","reason":"x"}]\n```', ['15']);
  assert.deepEqual(parsed, [{ messageId: '15', kind: 'spam', verdict: 'dudoso', reason: 'Repite mensajes' }]);
  assert.throws(() => parseFindings('no es json', ['15']), /bad_json|no_json/);
  assert.throws(() => parseFindings('{"id":1}', ['1']), /no_json/);
  for (const k of PROBLEM_KINDS) assert.ok(kindLabel(k));
  assert.equal(kindLabel('insulto_acoso'), 'Insulto o molestia');
  assert.equal(kindLabel('otro'), 'Otro');
  assert.equal(kindLabel('no_existe'), 'Otro');
});

test('S3 problems: texto del aviso a Luca (resumen y sin problemas)', () => {
  const none = lucaNoticeText({ day: '2027-01-01', findings: [] });
  assert.match(none, /ninguno/);
  const txt = lucaNoticeText({
    day: '2027-01-01',
    findings: [
      { conversation_id: VERIFIED, kind: 'publicidad', verdict: 'problema', sender_name: 'Alguien', message_text: 'Compra mi curso' },
      { conversation_id: OPEN, kind: 'spam', verdict: 'dudoso', sender_name: 'Persona', message_text: 'Repetido' },
    ],
  });
  assert.match(txt, /Verificados: Publicidad/);
  assert.match(txt, /Sauvage Club: Spam \(para revisar\)/);
});

test('S3: filterEligible deduplica por grupo + telegram_message_id y prefiere la cuenta professional', () => {
  const base = { message_type: 'TEXT', is_deleted: false, topic_id: null, sender_wa_id: 'tg_10', wa_message_id: 'w', wa_timestamp: new Date('2027-01-01T10:00:00Z'), content: 'hola' };
  const rows = [
    { ...base, id: 1, conversation_id: 'tg_-1003672565710', telegram_message_id: '55' },
    { ...base, id: 2, conversation_id: 'professional:tg_-1003672565710', telegram_message_id: '55', sender_wa_id: 'professional:tg_10' },
    { ...base, id: 3, conversation_id: 'tg_-1003672565710', telegram_message_id: '56' },
    { ...base, id: 4, conversation_id: 'tg_-1003365295248', telegram_message_id: '55' },
  ];
  const out = filterEligible(rows);
  assert.equal(out.length, 3);
  assert.equal(out.find(x => x.telegramMessageId === '55' && x.chatId === '-1003672565710').conversationId, 'professional:tg_-1003672565710');
});
