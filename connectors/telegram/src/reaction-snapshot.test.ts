import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reactionSnapshotPayload, type ReactionSnapshotMessage } from './telegram-client';

// DGX-2187. Todo sintético (criterio 7): chat y mensaje inventados, ninguna
// cuenta ni grupo real, ningún envío.

const CHAT = '-1001234567890';
const MSG = 456;

function update(
  reactions: Array<{ emoji: string; count: number; order?: number }>
): ReactionSnapshotMessage {
  return { chat: { id: CHAT }, id: MSG, reactions: { reactions } };
}

// Las dos filas que telegram-sync deja en la tabla compartida para UN MISMO
// chat visto por dos cuentas (db.py account_key + el trigger de la migración
// 008): la personal sin prefijo, la professional con él, y external_id sin
// prefijo en las dos. dgx-messages#197 busca la fila por
// (conversations.external_id, messages.wa_message_id).
const ROWS = [
  {
    account: 'personal',
    conversation_id: `tg_${CHAT}`,
    wa_message_id: `tg_${CHAT}_${MSG}`,
    external_id: `tg_${CHAT}`,
  },
  {
    account: 'professional',
    conversation_id: `professional:tg_${CHAT}`,
    wa_message_id: `professional:tg_${CHAT}_${MSG}`,
    external_id: `tg_${CHAT}`,
  },
];

/** La búsqueda de dgx-messages#197 sobre las filas de arriba. */
function findRow(p: { conversation_id: string; wa_message_id: string }) {
  return ROWS.filter(
    (r) => r.external_id === p.conversation_id && r.wa_message_id === p.wa_message_id
  );
}

test('personal: el payload queda byte-idéntico al de siempre (sin prefijo)', () => {
  const p = reactionSnapshotPayload(update([{ emoji: '👍', count: 1 }]), 'personal');
  assert.equal(p.conversation_id, `tg_${CHAT}`);
  assert.equal(p.wa_message_id, `tg_${CHAT}_${MSG}`);
  assert.deepEqual(p.snapshot, { '👍': { count: 1, mine: false } });
  const rows = findRow(p);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].account, 'personal');
});

test('professional: wa_message_id con el namespace de la cuenta y la fila correcta', () => {
  const p = reactionSnapshotPayload(update([{ emoji: '👍', count: 1 }]), 'professional');
  assert.equal(p.wa_message_id, `professional:tg_${CHAT}_${MSG}`);
  // conversation_id sigue en forma externa: es el external_id con el que la
  // consola resuelve la conversación (dgx-messages#197).
  assert.equal(p.conversation_id, `tg_${CHAT}`);
  const rows = findRow(p);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].account, 'professional');
});

test('dos cuentas sobre el mismo chat: alta, cambio y retirada caen solo en su cuenta', () => {
  for (const events of [
    [{ emoji: '👍', count: 1 }], // alta
    [{ emoji: '👍', count: 2, order: 0 }], // cambio (otra persona + la nuestra)
    [{ emoji: '👍', count: 0 }], // retirada
  ]) {
    const personal = reactionSnapshotPayload(update(events), 'personal');
    const professional = reactionSnapshotPayload(update(events), 'professional');
    assert.notEqual(personal.wa_message_id, professional.wa_message_id);
    const pRows = findRow(personal);
    const prRows = findRow(professional);
    assert.equal(pRows.length, 1, `personal encuentra una fila: ${JSON.stringify(events)}`);
    assert.equal(prRows.length, 1, `professional encuentra una fila: ${JSON.stringify(events)}`);
    assert.equal(pRows[0].account, 'personal');
    assert.equal(prRows[0].account, 'professional');
  }
});

test('el snapshot conserva emoji, recuento y mine (cambio y retirada)', () => {
  const changed = reactionSnapshotPayload(
    update([
      { emoji: '👍', count: 3, order: 1 },
      { emoji: '❤️', count: 1 },
    ]),
    'professional'
  );
  assert.deepEqual(changed.snapshot, {
    '👍': { count: 3, mine: true },
    '❤️': { count: 1, mine: false },
  });
  const removed = reactionSnapshotPayload(update([{ emoji: '👍', count: 0 }]), 'professional');
  assert.deepEqual(removed.snapshot, { '👍': { count: 0, mine: false } });
});
