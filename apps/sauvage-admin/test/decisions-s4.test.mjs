import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultAvisoText,
  isDeletedMember,
  decisionCoversKinds,
  decisionLockedBy,
  warningState,
  latestDecisionByAction,
  exemptionActorLabel,
  actorFromAction,
  okChatsOf,
  decisionStillCoversBan,
  pendingBanChats,
  kickedAfter,
  ECHAR_MOTIVES,
} from '../lib/decisions.mjs';
import { DANI_TELEGRAM_ID, LUCA_TELEGRAM_ID } from '../lib/verify-telegram.mjs';

const OTHER_ADMIN = 1797068633;
const at = iso => new Date(iso);

test('Avisar: textos por defecto con nombre de pila y motivo', () => {
  assert.equal(
    defaultAvisoText({ name: 'Nerea García', kinds: ['foto'] }),
    'Hola, Nerea. En el grupo de verificados hace falta una foto de perfil en la que se te vea la cara. ¿Puedes poner una? Si necesitas ayuda, contesta aquí. Gracias.'
  );
  assert.equal(
    defaultAvisoText({ name: 'Iván', kinds: ['presentacion'] }),
    'Hola, Iván. En el grupo de verificados cada persona se presenta al entrar. ¿Puedes escribir dos líneas sobre ti? Gracias.'
  );
  assert.equal(
    defaultAvisoText({ name: 'Rubén', kinds: ['foto', 'presentacion'] }),
    'Hola, Rubén. En el grupo de verificados hace falta una foto de perfil en la que se te vea la cara, y que cada persona se presente al entrar. ¿Puedes poner la foto y escribir dos líneas sobre ti? Gracias.'
  );
  assert.equal(
    defaultAvisoText({ name: 'Ana', kinds: ['problema'], reason: 'publicidad de otro local', group: 'Sauvage Club' }),
    'Hola, Ana. En Sauvage Club hay una norma: publicidad de otro local. ¿Puedes tenerlo en cuenta? Gracias.'
  );
  assert.ok(ECHAR_MOTIVES.includes('Sin foto o no se le ve la cara'));
  assert.ok(ECHAR_MOTIVES.includes('Otro motivo'));
});

test('Bloqueo: una decisión de Luca o Dani solo la cambian ellos', () => {
  const row = (actorId, actorName, action = 'se_queda', kinds = ['foto']) => ({ id: 1, at: '2027-01-01T09:00:00Z', actor_id: actorId, actor_name: actorName, action, kinds, outcome: 'ok' });
  // Otro admin no puede pisar una decisión de Luca, pero Luca y Dani sí.
  assert.equal(decisionLockedBy({ decisions: [row(LUCA_TELEGRAM_ID, 'Luca')], kinds: ['foto'], actorId: OTHER_ADMIN }), 'Luca');
  assert.equal(decisionLockedBy({ decisions: [row(LUCA_TELEGRAM_ID, 'Luca')], kinds: ['foto'], actorId: DANI_TELEGRAM_ID }), null);
  assert.equal(decisionLockedBy({ decisions: [row(LUCA_TELEGRAM_ID, 'Luca')], kinds: ['foto'], actorId: LUCA_TELEGRAM_ID }), null);
  // Una decisión de otro admin se puede cambiar por cualquiera.
  assert.equal(decisionLockedBy({ decisions: [row(OTHER_ADMIN, 'Marta', 'se_queda', ['foto'])], kinds: ['foto'], actorId: DANI_TELEGRAM_ID }), null);
  assert.equal(decisionLockedBy({ decisions: [row(OTHER_ADMIN, 'Marta', 'se_queda', ['foto'])], kinds: ['foto'], actorId: OTHER_ADMIN }), null);
  // Motivos distintos no se pisan: una decisión de baneo no bloquea una de foto.
  assert.equal(decisionLockedBy({ decisions: [row(LUCA_TELEGRAM_ID, 'Luca', 'que_siga_fuera', ['baneo'])], kinds: ['foto'], actorId: OTHER_ADMIN }), null);
  // La última decisión manda: si luego decide otro admin, no queda bloqueado.
  assert.equal(decisionLockedBy({
    decisions: [row(LUCA_TELEGRAM_ID, 'Luca'), { ...row(OTHER_ADMIN, 'Marta'), id: 2, at: '2027-01-01T10:00:00Z' }],
    kinds: ['foto'], actorId: OTHER_ADMIN,
  }), null);
  // Un intento fallido no bloquea ni cuenta como decisión.
  assert.equal(decisionLockedBy({ decisions: [{ ...row(LUCA_TELEGRAM_ID, 'Luca'), outcome: 'error' }], kinds: ['foto'], actorId: OTHER_ADMIN }), null);
  // Legado de savage_actions sin fila nueva: también bloquea.
  assert.equal(decisionLockedBy({ decisions: [], kinds: ['foto'], legacyActor: 'Dani', actorId: OTHER_ADMIN }), 'Dani');
  assert.equal(decisionLockedBy({ decisions: [], kinds: ['presentacion'], legacyActor: 'Dani', actorId: OTHER_ADMIN }), null);
  // Un admin llamado Lucas no se confunde con Luca en el motivo.
  assert.equal(actorFromAction({ action: 'decision', motivo: 'se_queda:Lucas' }), 'Lucas');
});

test('Aviso: se esconde hasta 7 días y luego vuelve con la frase exacta', () => {
  const dec = [{ id: 1, at: '2026-12-25T09:00:00Z', actor_id: 1, actor_name: 'Dani', action: 'avisar', kinds: ['foto'], outcome: 'ok' }];
  assert.equal(warningState({ decisions: dec, kinds: ['foto'], now: at('2027-01-01T08:59:59Z') }).hidden, true);
  assert.equal(warningState({ decisions: dec, kinds: ['foto'], now: at('2027-01-01T09:00:00Z') }).hidden, false);
  const w = warningState({ decisions: dec, kinds: ['foto'], now: at('2027-01-01T09:00:00Z') });
  assert.equal(w.hidden, false);
  assert.equal(w.warned.days, 7);
  // Un aviso fallido no esconde la tarjeta.
  const failed = [{ ...dec[0], outcome: 'error' }];
  assert.equal(warningState({ decisions: failed, kinds: ['foto'], now: at('2026-12-26T09:00:00Z') }).hidden, false);
  // Un aviso de otro motivo no esconde esta tarjeta.
  assert.equal(warningState({ decisions: dec, kinds: ['presentacion'], now: at('2026-12-26T09:00:00Z') }).hidden, false);
});

test('última decisión de baneo y actor de exención', () => {
  const d = [
    { id: 1, at: '2027-01-01T09:00:00Z', action: 'que_siga_fuera', kinds: ['baneo'], outcome: 'ok', actor_name: 'Ana' },
    { id: 2, at: '2027-01-01T10:00:00Z', action: 'dejar_volver', kinds: ['baneo'], outcome: 'ok', actor_name: 'Luca' },
  ];
  assert.equal(latestDecisionByAction(d, ['dejar_volver', 'que_siga_fuera']).action, 'dejar_volver');
  assert.equal(exemptionActorLabel({ reason: 'se_queda:Marta' }), 'Marta');
  assert.equal(exemptionActorLabel({ reason: 'se quedan los de ahora' }, 'Dani'), 'Dani');
});

test('cuenta eliminada y cobertura de motivos', () => {
  assert.equal(isDeletedMember({ display_name: 'Deleted Account' }), true);
  assert.equal(isDeletedMember({ display_name: 'Persona', is_deleted: true }), true);
  assert.equal(isDeletedMember({ display_name: 'Persona' }), false);
  assert.equal(decisionCoversKinds({ kinds: ['foto', 'presentacion'] }, ['foto', 'presentacion']), true);
  assert.equal(decisionCoversKinds({ kinds: ['foto'] }, ['foto', 'presentacion']), false);
});

test('baneo: cobertura de dejar volver y grupos pendientes', () => {
  const dec = {
    at: '2027-01-01T10:00:00Z', action: 'dejar_volver', outcome: 'partial',
    chat_ids: ['-1003365295248', '-1003672565710'],
    detail: { chats: [{ chatId: '-1003365295248', ok: true }, { chatId: '-1003672565710', ok: false }] },
  };
  const ok = okChatsOf(dec);
  assert.equal(ok.has('-1003365295248'), true);
  assert.equal(ok.has('-1003672565710'), false);
  assert.equal(kickedAfter('2027-01-01T11:00:00Z', dec.at), true);
  assert.equal(kickedAfter('2026-12-20T10:00:00Z', dec.at), false);
  const person = { chats: ['-1003672565710'], entries: [{ chatId: '-1003672565710', kickedAt: '2026-12-20T10:00:00Z' }] };
  assert.deepEqual(pendingBanChats(dec, person), ['-1003672565710']);
  assert.equal(decisionStillCoversBan(dec, person), false);
  // Si se vuelve a expulsar del grupo que ya estaba bien, vuelve a estar pendiente.
  const re = { chats: ['-1003365295248'], entries: [{ chatId: '-1003365295248', kickedAt: '2027-01-01T11:00:00Z' }] };
  assert.deepEqual(pendingBanChats(dec, re), ['-1003365295248']);
  // Una decisión ok cubre a quien ya no está en la instantánea.
  assert.equal(decisionStillCoversBan({ ...dec, outcome: 'ok' }, { chats: [], entries: [] }), true);
});
