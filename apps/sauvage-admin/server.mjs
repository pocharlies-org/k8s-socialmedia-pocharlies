// Arranque de la web de Sauvage para admins (INFRA-2497).
import { createServer } from 'node:http';
import { parseEnv } from './lib/config.mjs';
import { makePool, Store } from './lib/store.mjs';
import { WorkerClient } from './lib/worker-client.mjs';
import { createWebHandler } from './lib/app.mjs';

const cfg = parseEnv(process.env);
if (!cfg.databaseUrl) {
  console.error('DATABASE_URL vacío');
  process.exit(1);
}
if (!cfg.internalToken || cfg.internalToken.length < 32) {
  console.error('SAUVAGE_INTERNAL_TOKEN vacío o demasiado corto (mínimo 32 caracteres)');
  process.exit(1);
}
const pool = makePool(cfg.databaseUrl);
const store = new Store(pool);
const worker = new WorkerClient({ baseUrl: cfg.workerUrl, token: cfg.internalToken });
const handler = createWebHandler({ cfg, store, worker });

const server = createServer((req, res) => {
  handler(req, res).catch(e => {
    console.error(`error no controlado: ${e.message}`);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('');
  });
});
server.headersTimeout = 20000;
server.requestTimeout = 30000;
server.listen(cfg.port, '0.0.0.0', () => {
  console.log(`sauvage-admin web escuchando en :${cfg.port}`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close(() => pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
