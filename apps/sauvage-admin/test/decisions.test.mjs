import test from 'node:test';
import assert from 'node:assert/strict';
import {
  estadoCandidato,
  anulacionManual,
  photoDecision,
  telegramIdFromSender,
  missingPresentation,
  sameDayMadrid,
  photoStatus,
  decisionsAfterLastReturn,
  decisionLockedBy,
} from '../lib/decisions.mjs';

const a = (action, at, extra = {}) => ({ action, at: `2027-01-0${at}T08:00:00.000Z`, confirmed: false, motivo: null, ...extra });

test('sender_wa_id a id de Telegram (personal y professional)', () => {
  assert.equal(telegramIdFromSender('tg_33285833'), '33285833');
  assert.equal(telegramIdFromSender('professional:tg_670221471'), '670221471');
  assert.equal(telegramIdFromSender('34600111222@s.whatsapp.net'), null);
  assert.equal(telegramIdFromSender(null), null);
});

test('estadoCandidato: candidato abierto, rechazado y confirmado', () => {
  assert.equal(estadoCandidato([a('candidato', 1)]), 'pendiente');
  assert.equal(estadoCandidato([a('candidato', 1), a('decision', 2, { confirmed: false, motivo: 'se_queda:Luca' })]), 'rechazada');
  assert.equal(estadoCandidato([a('candidato', 1), a('decision', 2, { confirmed: true, motivo: 'dani' })]), 'confirmada');
  assert.equal(estadoCandidato([a('candidato', 1), a('decision', 2, { confirmed: true }), a('pendiente', 3, { motivo: 'cumplido' })]), 'sin');
  assert.equal(estadoCandidato([a('decision', 1, { confirmed: false })]), 'sin');
});

test('anulacionManual: cancelación del dueño o readmisión a mano', () => {
  assert.equal(anulacionManual([a('cancelacion', 1, { motivo: 'dueno: tiene fotos' })]), true);
  assert.equal(anulacionManual([a('omitido', 1, { motivo: 'anulacion_manual' })]), true);
  assert.equal(anulacionManual([a('ban', 1), a('unban', 2)]), false);
  assert.equal(anulacionManual([a('ban', 1)]), true);
  assert.equal(anulacionManual([]), false);
});

test('photoDecision: se queda, expulsado, pendiente y sin', () => {
  const stay = photoDecision([a('candidato', 1), a('decision', 2, { confirmed: false, motivo: 'se_queda:Luca' })]);
  assert.equal(stay.state, 'se_queda');
  assert.equal(stay.actor, 'Luca');
  assert.equal(photoDecision([a('candidato', 1), a('decision', 2, { confirmed: true, motivo: 'dani' })]).state, 'expulsado');
  assert.equal(photoDecision([a('ban', 1)]).state, 'expulsado');
  assert.equal(photoDecision([a('candidato', 1)]).state, 'pendiente');
  assert.equal(photoDecision([]).state, 'sin');
  assert.equal(photoDecision([a('cancelacion', 1, { motivo: 'dueno: ok' })]).actor, 'Dani');
});

test('sameDayMadrid: UTC de noche puede ser otro día en Madrid', () => {
  assert.equal(sameDayMadrid(new Date('2027-01-01T22:30:00Z'), new Date('2027-01-01T22:59:00Z')), true);
  assert.equal(sameDayMadrid(new Date('2027-01-01T23:30:00Z'), new Date('2027-01-01T22:59:00Z')), false);
  assert.equal(sameDayMadrid(new Date('2026-12-31T23:30:00Z'), new Date('2027-01-01T00:10:00Z')), true);
});

test('missingPresentation: quien no está en ninguno de los temas', () => {
  const members = new Map([
    ['1', { user_id: '1', is_bot: false }],
    ['2', { user_id: '2', is_bot: false }],
    ['3', { user_id: '3', is_bot: true }],
    ['4', { user_id: '4', is_bot: false }],
  ]);
  const r = missingPresentation({
    members,
    presenters: new Set(['1']),
    exemptions: [{ user_id: '4', kind: 'presentacion' }],
  });
  assert.deepEqual(r.map(x => [x.userId, x.exempt]), [['2', false], ['4', true]]);
});

test('photoStatus: sin_cara en el grupo sin decisión; se queda y expulsado fuera', () => {
  const members = new Map([
    ['10', { user_id: '10', is_bot: false, is_admin: false }],
    ['11', { user_id: '11', is_bot: false, is_admin: false }],
    ['12', { user_id: '12', is_bot: false, is_admin: true }],
    ['13', { user_id: '13', is_bot: false, is_admin: false }],
    ['14', { user_id: '14', is_bot: true, is_admin: false }],
    ['15', { user_id: '15', is_bot: false, is_admin: false }],
  ]);
  const latestVerdicts = new Map([
    ['10', { verdict: 'sin_cara', audited_at: '2027-01-01T07:00:00Z' }],
    ['11', { verdict: 'sin_cara', audited_at: '2027-01-01T07:00:00Z' }],
    ['12', { verdict: 'sin_cara', audited_at: '2027-01-01T07:00:00Z' }],
    ['13', { verdict: 'cara', audited_at: '2027-01-01T07:00:00Z' }],
    ['14', { verdict: 'sin_cara', audited_at: '2027-01-01T07:00:00Z' }],
    ['15', { verdict: 'sin_cara', audited_at: '2027-01-01T07:00:00Z' }],
  ]);
  const actionsByUser = new Map([
    ['11', [a('candidato', 1), a('decision', 2, { confirmed: false, motivo: 'se_queda:Dani' })]],
    ['15', [a('candidato', 1), a('decision', 2, { confirmed: true, motivo: 'dani' })]],
  ]);
  const { cases, stays } = photoStatus({ members, latestVerdicts, actionsByUser });
  assert.deepEqual(cases.map(c => c.userId), ['10']);
  assert.equal(stays.get('11').actor, 'Dani');
});

test('S3: decisionsAfterLastReturn corta tras el último dejar_volver ok', () => {
  const ds = [
    { id: 1, at: '2027-01-01T09:00:00Z', action: 'echar', outcome: 'ok', kinds: ['foto'] },
    { id: 2, at: '2027-01-01T10:00:00Z', action: 'dejar_volver', outcome: 'ok', kinds: ['baneo'] },
    { id: 3, at: '2027-01-01T11:00:00Z', action: 'avisar', outcome: 'ok', kinds: ['foto'] },
  ];
  assert.deepEqual(decisionsAfterLastReturn(ds).map(d => d.id), [3]);
  assert.equal(decisionsAfterLastReturn([ds[0]]).map(d => d.id).join(), '1');
});

test('S3: un «se queda» heredado de savage_actions no bloquea tras un dejar_volver', () => {
  const ds = [{ id: 1, at: '2027-01-01T10:00:00Z', action: 'dejar_volver', outcome: 'ok', kinds: ['baneo'] }];
  assert.equal(decisionLockedBy({ decisions: ds, kinds: ['foto'], legacyActor: 'Dani', actorId: 123 }), null);
  assert.equal(decisionLockedBy({ decisions: [], kinds: ['foto'], legacyActor: 'Dani', actorId: 123 }), 'Dani');
});
