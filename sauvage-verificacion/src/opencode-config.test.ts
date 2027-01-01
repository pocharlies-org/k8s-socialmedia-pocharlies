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

/** Bloque de texto de un contenedor del CronJob (por su `- name:` a 12 espacios). */
function bloqueContenedor(cronjob: string, nombre: string): string {
  const marcas = [...cronjob.matchAll(/^ {12}- name: (\S+)$/gm)];
  const i = marcas.findIndex(m => m[1] === nombre);
  assert.ok(i >= 0, `no existe el contenedor ${nombre}`);
  const desde = marcas[i].index!;
  const hasta = i + 1 < marcas.length ? marcas[i + 1].index! : cronjob.length;
  return cronjob.slice(desde, hasta);
}

/**
 * SKIRM-888 + INFRA-2496: sin envFrom (eran 32 claves, sesiones de Telegram
 * incluidas). La pasada y el contenedor final llevan solo las cuatro claves
 * que usan, con DB_USER/DB_PASSWORD antes de DATABASE_URL (kubelet solo
 * expande $(VAR) de entradas anteriores).
 */
test('el CronJob no usa envFrom y solo la pasada y el contenedor final llevan las cuatro claves', () => {
  const cronjob = readFileSync(join(k8s, 'sauvage-verificacion.yaml'), 'utf8');
  assert.doesNotMatch(cronjob, /^\s*envFrom:/m);
  const refs = [...cronjob.matchAll(/secretKeyRef:\s*\{\s*name:\s*([\w-]+),\s*key:\s*(\w+)\s*\}/g)];
  assert.equal(cronjob.match(/secretKeyRef/g)?.length, refs.length, 'secretKeyRef en otra forma');
  for (const nombre of ['pasada', 'sauvage-verificacion']) {
    const b = bloqueContenedor(cronjob, nombre);
    const del = [...b.matchAll(/secretKeyRef:\s*\{\s*name:\s*([\w-]+),\s*key:\s*(\w+)\s*\}/g)]
      .map(([, secreto, clave]) => `${secreto}/${clave}`)
      .sort();
    assert.deepEqual(
      del,
      ['CONNECTOR_SHARED_SECRET', 'DB_PASSWORD', 'DB_USER', 'OPENAI_API_KEY'].map(c => `whatsapp-mcp-secrets/${c}`),
      `${nombre}: claves del Secret`
    );
    const pos = (v: string) => b.search(new RegExp(`name: ${v},`));
    assert.ok(pos('DB_USER') >= 0 && pos('DB_USER') < pos('DATABASE_URL'), `${nombre}: DB_USER detras de DATABASE_URL`);
    assert.ok(pos('DB_PASSWORD') >= 0 && pos('DB_PASSWORD') < pos('DATABASE_URL'), `${nombre}: DB_PASSWORD detras de DATABASE_URL`);
  }
  // Y solo esas dos instancias (4 + 4) mas la clave de LiteLLM del agente.
  assert.equal(refs.length, 9);
});

/**
 * INFRA-2496: el agente (IA) corre en su propio initContainer, sin
 * CONNECTOR_SHARED_SECRET ni DATABASE_URL/DB_USER/DB_PASSWORD, y sin token de
 * cuenta de servicio. La pasada va antes (con claves) y el contenedor final
 * aplica el JSONL, manda el informe y ejecuta la moderacion (con claves).
 */
test('INFRA-2496: el contenedor de opencode no recibe credenciales de escritura ni token de SA', () => {
  const cronjob = readFileSync(join(k8s, 'sauvage-verificacion.yaml'), 'utf8');
  assert.match(cronjob, /^\s+automountServiceAccountToken: false$/m);
  const agente = bloqueContenedor(cronjob, 'agente');
  assert.match(agente, /^\s+opencode run --standalone --auto --print-logs \\$/m);
  for (const v of ['CONNECTOR_SHARED_SECRET', 'DATABASE_URL', 'DB_USER', 'DB_PASSWORD']) {
    assert.equal(agente.search(new RegExp(`name: ${v},`)), -1, `el agente no debe recibir ${v}`);
  }
  assert.doesNotMatch(agente, /name: whatsapp-mcp-secrets, key: (CONNECTOR_SHARED_SECRET|DB_USER|DB_PASSWORD)/);
  assert.match(agente, /name: whatsapp-mcp-secrets, key: OPENAI_API_KEY/, 'LiteLLM si');
  const pasada = bloqueContenedor(cronjob, 'pasada');
  const final = bloqueContenedor(cronjob, 'sauvage-verificacion');
  assert.match(pasada, /node --import tsx src\/main-pasada\.ts/);
  assert.doesNotMatch(pasada, /opencode run|main-informe|main-moderacion/);
  assert.match(final, /node --import tsx src\/veredicto\.ts --file \/tmp\/sauvage-veredictos-agente\.jsonl --log \/tmp\/sauvage-pasada\.log/);
  assert.match(final, /node --import tsx src\/main-informe\.ts/);
  assert.match(final, /node --import tsx src\/main-moderacion\.ts/);
  assert.doesNotMatch(final, /opencode run/);
  // Los tres comparten el mismo volumen /tmp (pasada -> agente -> final).
  for (const b of [pasada, agente, final]) assert.match(b, /\{ name: tmp, mountPath: \/tmp \}/);
});
