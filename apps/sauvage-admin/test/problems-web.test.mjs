import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createWebHandler } from '../lib/app.mjs';
import { FakeStore } from './fake-store.mjs';
import { DANI_TELEGRAM_ID, LUCA_TELEGRAM_ID, verifyInitData } from '../lib/verify-telegram.mjs';
import { BOT_TOKEN, DANI, signInitData, makeWebCfg as makeCfg } from './web-helpers.mjs';

const NOW = () => new Date('2027-01-02T09:00:00Z'); // ayer en Madrid: 2027-01-01

function fakeWorker() {
  return {
    async verifyLogin(payload) {
      const v = verifyInitData(payload.initData, BOT_TOKEN);
      if (!v.ok) return { ok: false, reason: v.reason };
      const id = v.user.id;
      const allowed = [DANI_TELEGRAM_ID, LUCA_TELEGRAM_ID].includes(id);
      return { ok: true, user: { id, username: v.user.username, name: v.user.name }, allowed, reason: allowed ? null : 'not_allowed' };
    },
    async checkAdmin() { return { ok: true, allowed: true }; },
    async getPhoto() { return { status: 404, body: null, contentType: null }; },
    async deduceBanned() { return { deduction: null, reason: null }; },
    async decide() { return { status: 200, json: { ok: true, outcome: 'ok', id: 1 } }; },
    async getInviteLink() { return { ok: true, link: 'https://t.me/+enlace' }; },
  };
}

function seed(store) {
  store.members = new Map([['10', { user_id: '10', display_name: 'Persona Unica', username: null, is_bot: false, is_admin: false }]]);
  store.verdicts = new Map([['10', { verdict: 'sin_cara', audited_at: '2027-01-01T07:00:00Z' }]]);
  store.presenters = new Set(['10']);
  store.exemptions = [];
  store.bannedSnapshots = [];
  store.decisions = [];
}

async function withWeb({ store = new FakeStore(), worker = fakeWorker() } = {}, fn) {
  const cfg = makeCfg();
  const handler = createWebHandler({ cfg, store, worker, now: NOW, log: { error() {}, log() {} } });
  const server = createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(`${base}/auth/miniapp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: signInitData({ id: DANI_TELEGRAM_ID, first_name: 'Dani', username: 'dani' }) }) });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  try {
    await fn({ base, cookie });
  } finally {
    await new Promise(r => server.close(r));
  }
}

const finding = (extra = {}) => ({
  id: 1, day: '2027-01-01', conversationId: 'professional:tg_-1003365295248', messageId: '8',
  waMessageId: 'wa-8', telegramMessageId: '1008', topicId: null, senderWaId: 'professional:tg_10', senderName: 'Alguien Ejemplo',
  messageText: 'Texto sintético de prueba', messageAt: '2027-01-01T10:00:00Z',
  kind: 'insulto_acoso', verdict: 'problema', reason: 'Motivo sintético', model: 'modelo-prueba', promptVersion: 'v1', ...extra,
});

test('S3 web: Hoy enseña problemas de ayer con prueba, tipo y enlace; los dudosos como Para revisar', async () => {
  const store = new FakeStore();
  seed(store);
  store.problemRuns.set('2027-01-01', { day: '2027-01-01', status: 'ok', finishedAt: '2027-01-02T00:30:00Z', model: 'modelo-prueba', promptVersion: 'v1', totalMessages: 10, classifiedMessages: 10, findings: 2 });
  store.problemFindings.set('2027-01-01', [
    finding(),
    finding({ id: 2, conversationId: 'professional:tg_-1003672565710', messageId: '10', telegramMessageId: '1010', senderName: 'Otra Persona', kind: 'publicidad', verdict: 'dudoso', reason: 'Puede ser publicidad', messageText: 'Otro texto sintético' }),
  ]);
  await withWeb({ store }, async ({ base, cookie }) => {
    const html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(html, /Problemas de ayer/);
    assert.match(html, /Lo revisa una IA y se le puede escapar alguno\./);
    assert.match(html, /La IA lo revisó el .* a las 01:30/);
    assert.match(html, /href="#problemas-ayer"/);
    assert.match(html, /id="problemas-ayer"/);
    assert.match(html, /Ayer hubo 1 problema en Verificados\./);
    assert.match(html, /1 de enero a las 11:00/);
    assert.match(html, /Insulto o molestia/);
    assert.match(html, /Puede ser publicidad/);
    assert.match(html, /Para revisar/);
    assert.match(html, /Alguien Ejemplo/);
    assert.match(html, /Texto sintético de prueba/);
    assert.match(html, /https:\/\/t\.me\/c\/3365295248\/1008/);
    assert.match(html, /https:\/\/t\.me\/c\/3672565710\/1010/);
    assert.match(html, /Verificados/);
    assert.match(html, /Sauvage Club/);
  });
});

test('S3 web: Hoy dice cuándo no hay problemas, cuando falló y cuando no se hizo', async () => {
  const store = new FakeStore();
  seed(store);
  store.problemRuns.set('2027-01-01', { day: '2027-01-01', status: 'ok', finishedAt: '2027-01-02T00:30:00Z', findings: 0 });
  await withWeb({ store }, async ({ base, cookie }) => {
    let html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(html, /no se detectaron problemas/);
  });
  store.problemRuns.set('2027-01-01', { day: '2027-01-01', status: 'error', finishedAt: '2027-01-02T00:30:00Z', error: 'problems_model_failed' });
  await withWeb({ store }, async ({ base, cookie }) => {
    const html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(html, /El repaso de problemas de ayer falló/);
  });
  store.problemRuns.clear();
  await withWeb({ store }, async ({ base, cookie }) => {
    const html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(html, /El repaso de problemas de ayer todavía no se ha hecho/);
  });
});

test('S3 web (UX): el título cuenta los problemas, la cita larga no se corta y un fallo de carga no se disfraza de «no se ha hecho»', async () => {
  const store = new FakeStore();
  seed(store);
  store.problemRuns.set('2027-01-01', { day: '2027-01-01', status: 'ok', finishedAt: '2027-01-02T00:30:00Z', findings: 1 });
  store.problemFindings.set('2027-01-01', [
    finding({ messageText: 'https://ejemplo.invalid/' + 'a'.repeat(80) }),
  ]);
  await withWeb({ store }, async ({ base, cookie }) => {
    const html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(html, /Hay una persona y problemas que revisar/);
    assert.doesNotMatch(html, /Hoy no hay nada que revisar/);
    assert.match(html, /class="tarjeta problema"/);
    assert.match(html, /class="problema-cita"/);
  });
  const broken = new FakeStore();
  seed(broken);
  broken.getProblemDay = async () => { throw new Error('sin tabla'); };
  await withWeb({ store: broken }, async ({ base, cookie }) => {
    const html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(html, /No se han podido cargar los problemas de ayer/);
    assert.doesNotMatch(html, /todavía no se ha hecho/);
  });
});

test('S3 web: el texto del mensaje y el motivo se escapan (sin XSS)', async () => {
  const store = new FakeStore();
  seed(store);
  store.problemRuns.set('2027-01-01', { day: '2027-01-01', status: 'ok', finishedAt: '2027-01-02T00:30:00Z', findings: 1 });
  store.problemFindings.set('2027-01-01', [
    finding({ messageText: '<script>alert(1)</script>', reason: '<img src=x onerror=alert(2)>', senderName: '<b>Autor</b>' }),
  ]);
  await withWeb({ store }, async ({ base, cookie }) => {
    const html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.doesNotMatch(html, /<img src=x onerror=/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });
});

test('S3 web: solo dudosos → «Ayer no hubo problemas claros», título sin problemas y dudosos plegados en una línea', async () => {
  const store = new FakeStore();
  seed(store);
  store.verdicts = new Map();
  store.problemRuns.set('2027-01-01', { day: '2027-01-01', status: 'ok', finishedAt: '2027-01-02T00:30:00Z', findings: 1 });
  store.problemFindings.set('2027-01-01', [
    finding({ kind: 'publicidad', verdict: 'dudoso', reason: 'Puede ser publicidad' }),
  ]);
  await withWeb({ store }, async ({ base, cookie }) => {
    const html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(html, /Ayer no hubo problemas claros/);
    assert.match(html, /1 mensaje dudoso\./);
    assert.match(html, /ver-cerrado">Ver</);
    assert.match(html, /<details class="problema-dudosos">/);
    assert.match(html, /Hoy no hay nada que revisar/);
    const antes = html.slice(0, html.indexOf('<details class="problema-dudosos">'));
    assert.doesNotMatch(antes, /Para revisar/);
  });
});

test('S3 web: los problemas claros mandan; los dudosos no cambian el título y van plegados al final', async () => {
  const store = new FakeStore();
  seed(store);
  store.problemRuns.set('2027-01-01', { day: '2027-01-01', status: 'ok', finishedAt: '2027-01-02T00:30:00Z', findings: 2 });
  store.problemFindings.set('2027-01-01', [
    finding(),
    finding({ id: 2, conversationId: 'professional:tg_-1003672565710', messageId: '10', telegramMessageId: '1010', kind: 'competencia', verdict: 'dudoso', reason: 'Puede ser otro local' }),
  ]);
  await withWeb({ store }, async ({ base, cookie }) => {
    const html = await (await fetch(`${base}/hoy`, { headers: { cookie } })).text();
    assert.match(html, /Insulto o molestia/);
    assert.match(html, /1 mensaje dudoso\./);
    const iClaro = html.indexOf('Insulto o molestia');
    const iDudoso = html.indexOf('<details class="problema-dudosos">');
    assert.ok(iClaro > -1 && iDudoso > iClaro, 'dudosos después de los claros');
    const antes = html.slice(0, iDudoso);
    assert.doesNotMatch(antes, /Puede ser otro local/);
    assert.match(html.slice(iDudoso), /Puede ser otro local/);
  });
});
