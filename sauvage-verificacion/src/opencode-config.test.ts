import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const k8s = join(__dirname, '..', '..', 'k8s', 'base');

/**
 * SKIRM-885/886: el agente de la pasada mira con `read` las fotos de los
 * dudosos (prompt-pasada.md, paso 2). opencode 2 solo pasa una imagen al
 * modelo si el modelo declara `capabilities.input` con "image".
 */
test('el modelo del agente declara entrada de imagen (formato de opencode 2)', () => {
  const cfg = JSON.parse(readFileSync(join(k8s, 'sauvage-verificacion', 'opencode.json'), 'utf8'));
  const [proveedor, modelo] = String(cfg.model).split('/');
  const m = cfg.providers?.[proveedor]?.models?.[modelo];
  assert.ok(m, `el modelo ${cfg.model} no esta definido en providers.${proveedor}.models`);
  assert.ok(m.capabilities?.input?.includes('image'), 'sin capabilities.input "image" opencode no le pasa las fotos');
});

/**
 * SKIRM-889: opencode 2 corta a los 300 s (headerTimeout por defecto; 600 s
 * solo para ids que empiezan por deepseek/gemini) la llamada que aun no ha
 * empezado a contestar, y con el residente saturado la pasada moria sin hacer
 * nada. 10 min: el mismo tope que LiteLLM pone al residente.
 */
test('el agente espera hasta 10 minutos a que el residente empiece a contestar', () => {
  const cfg = JSON.parse(readFileSync(join(k8s, 'sauvage-verificacion', 'opencode.json'), 'utf8'));
  const [proveedor] = String(cfg.model).split('/');
  assert.equal(cfg.providers?.[proveedor]?.settings?.headerTimeout, 600000);
});

/**
 * SKIRM-886: opencode 2 rechaza `--pure` (sale con error sin hacer la pasada)
 * y sin `--standalone` arranca un servicio compartido en segundo plano.
 */
test('el CronJob lanza opencode 2 con --standalone y sin --pure', () => {
  const cronjob = readFileSync(join(k8s, 'sauvage-verificacion.yaml'), 'utf8');
  assert.match(cronjob, /^\s+opencode run --standalone --auto --print-logs \\$/m);
});

/**
 * SKIRM-888: el agente tiene shell, asi que el pod solo lleva las cuatro claves
 * del Secret que usa la pasada; con envFrom recibia las 32 (sesiones de Telegram
 * incluidas). El kubelet solo expande $(DB_USER)/$(DB_PASSWORD) en DATABASE_URL
 * si esas entradas van antes.
 */
test('el CronJob toma del Secret solo las cuatro claves que usa', () => {
  const cronjob = readFileSync(join(k8s, 'sauvage-verificacion.yaml'), 'utf8');
  assert.doesNotMatch(cronjob, /^\s*envFrom:/m);
  const refs = [...cronjob.matchAll(/secretKeyRef:\s*\{\s*name:\s*([\w-]+),\s*key:\s*(\w+)\s*\}/g)];
  assert.equal(cronjob.match(/secretKeyRef/g)?.length, refs.length, 'secretKeyRef en otra forma');
  assert.deepEqual(
    refs.map(([, secreto, clave]) => `${secreto}/${clave}`).sort(),
    ['CONNECTOR_SHARED_SECRET', 'DB_PASSWORD', 'DB_USER', 'OPENAI_API_KEY'].map(c => `whatsapp-mcp-secrets/${c}`),
  );
  const pos = (nombre: string) => cronjob.search(new RegExp(`name: ${nombre},`));
  assert.ok(pos('DB_USER') >= 0 && pos('DB_USER') < pos('DATABASE_URL'), 'DB_USER detras de DATABASE_URL');
  assert.ok(pos('DB_PASSWORD') >= 0 && pos('DB_PASSWORD') < pos('DATABASE_URL'), 'DB_PASSWORD detras de DATABASE_URL');
});

/**
 * INFRA-2496: la IA no recibe CONNECTOR_SHARED_SECRET ni DATABASE_URL/DB_USER/
 * DB_PASSWORD (no puede escribir en Telegram ni en savage_actions). Los scripts
 * con credenciales corren fuera de opencode y su salida se aplica desde el
 * envoltorio: pasada → agente (JSONL) → veredicto --file → informe → moderacion.
 */
test('INFRA-2496: el CronJob quita las credenciales antes de opencode y aplica fuera de el', () => {
  const cronjob = readFileSync(join(k8s, 'sauvage-verificacion.yaml'), 'utf8');
  const comando = cronjob.slice(cronjob.indexOf('- |'));
  const pos = (s: string) => {
    const i = comando.indexOf(s);
    assert.ok(i >= 0, `falta ${s}`);
    return i;
  };
  const pPasada = pos('node --import tsx src/main-pasada.ts');
  const pUnset = pos('unset CONNECTOR_SHARED_SECRET DATABASE_URL DB_USER DB_PASSWORD');
  const pOpencode = pos('opencode run --standalone --auto --print-logs');
  const pVeredicto = pos('node --import tsx src/veredicto.ts --file /tmp/sauvage-veredictos-agente.jsonl');
  const pInforme = pos('node --import tsx src/main-informe.ts');
  const pModeracion = pos('node --import tsx src/main-moderacion.ts');
  assert.ok(pPasada < pUnset && pUnset < pOpencode, 'main-pasada antes; unset dentro del bloque de opencode');
  assert.ok(pOpencode < pVeredicto && pVeredicto < pInforme && pInforme < pModeracion);
  // El unset y opencode viven en el mismo subshell; el script con DB va despues del cierre.
  const cierre = comando.slice(pOpencode).search(/\n\s*\)/);
  const sub = comando.slice(comando.indexOf('(\n', pPasada), pOpencode + cierre + 1);
  assert.ok(sub.includes('unset CONNECTOR_SHARED_SECRET') && sub.includes('opencode run'), 'subshell incompleto');
  assert.doesNotMatch(sub, /main-informe|main-moderacion|veredicto\.ts/);
});
