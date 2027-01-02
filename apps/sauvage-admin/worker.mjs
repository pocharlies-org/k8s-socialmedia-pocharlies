// Arranque del proceso interno de Sauvage (INFRA-2497).
import { createServer } from 'node:http';
import { parseEnv } from './lib/config.mjs';
import { makePool, Store } from './lib/store.mjs';
import { createWorkerHandler } from './lib/worker-app.mjs';

const cfg = parseEnv(process.env);
for (const [name, v] of [
  ['DATABASE_URL', cfg.databaseUrl],
  ['SAUVAGE_INTERNAL_TOKEN', cfg.internalToken],
  ['TELEGRAM_BOT_TOKEN', cfg.telegramBotToken],
  ['CONNECTOR_SHARED_SECRET', cfg.connectorSecret],
]) {
  if (!v) {
    console.error(`${name} vacío`);
    process.exit(1);
  }
}
if (cfg.internalToken.length < 32) {
  console.error('SAUVAGE_INTERNAL_TOKEN demasiado corto (mínimo 32 caracteres)');
  process.exit(1);
}
const pool = makePool(cfg.databaseUrl);
const store = new Store(pool);
const handler = createWorkerHandler({ cfg, store });

const server = createServer((req, res) => {
  handler(req, res).catch(e => {
    console.error(`error no controlado: ${e.message}`);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'internal' }));
  });
});
server.listen(cfg.port, '0.0.0.0', () => {
  console.log(`sauvage-admin worker escuchando en :${cfg.port}`);
});

// Refresco periódico de miembros del verificado (nombre y admin para la web).
async function refresh() {
  try {
    const r = await fetch(`http://127.0.0.1:${cfg.port}/internal/members/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.internalToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!r.ok) console.error(`members refresh respondió ${r.status}`);
  } catch (e) {
    console.error(`members refresh: ${e.message}`);
  }
}
// Instantánea diaria de baneados de los dos grupos (INFRA-2500 S2).
async function refreshBanned() {
  try {
    const r = await fetch(`http://127.0.0.1:${cfg.port}/internal/banned/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.internalToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!r.ok) console.error(`banned refresh respondió ${r.status}`);
  } catch (e) {
    console.error(`banned refresh: ${e.message}`);
  }
}
let bannedTimer = null;
if (cfg.bannedRefreshHours > 0) {
  bannedTimer = setInterval(refreshBanned, cfg.bannedRefreshHours * 60 * 60 * 1000);
  bannedTimer.unref();
  setTimeout(refreshBanned, 8000).unref();
}
// Repaso diario de problemas de los temas generales (INFRA-2501 S3). El
// handler decide si toca (hora de Madrid y si ayer ya tiene repaso).
async function refreshProblems() {
  try {
    const r = await fetch(`http://127.0.0.1:${cfg.port}/internal/problems/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.internalToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ auto: true }),
    });
    if (!r.ok) console.error(`problems refresh respondió ${r.status}`);
  } catch (e) {
    console.error(`problems refresh: ${e.message}`);
  }
}
let problemsTimer = null;
if (cfg.problemsEnabled) {
  problemsTimer = setInterval(refreshProblems, 15 * 60 * 1000);
  problemsTimer.unref();
  setTimeout(refreshProblems, 15000).unref();
}
// Retención y borrado de lo antiguo (INFRA-2504 S6): el handler decide si hoy
// ya purgó. Se intenta cada 6 h; la purga de baneados espera a la instantánea
// fresca del día (también se intenta justo después del refresco de baneados).
async function refreshRetention() {
  try {
    const r = await fetch(`http://127.0.0.1:${cfg.port}/internal/retention/purge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.internalToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!r.ok) console.error(`retention refresh respondió ${r.status}`);
  } catch (e) {
    console.error(`retention refresh: ${e.message}`);
  }
}
let retentionTimer = null;
if (cfg.retentionEnabled) {
  retentionTimer = setInterval(refreshRetention, 6 * 60 * 60 * 1000);
  retentionTimer.unref();
  setTimeout(refreshRetention, 60000).unref();
}

const every = Math.max(5, cfg.membersRefreshMinutes) * 60 * 1000;
const timer = setInterval(refresh, every);
timer.unref();
setTimeout(refresh, 1500).unref();

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    clearInterval(timer);
    if (bannedTimer) clearInterval(bannedTimer);
    if (problemsTimer) clearInterval(problemsTimer);
    if (retentionTimer) clearInterval(retentionTimer);
    server.close(() => pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
