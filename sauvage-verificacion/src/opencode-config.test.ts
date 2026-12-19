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
 * SKIRM-886: opencode 2 rechaza `--pure` (sale con error sin hacer la pasada)
 * y sin `--standalone` arranca un servicio compartido en segundo plano.
 */
test('el CronJob lanza opencode 2 con --standalone y sin --pure', () => {
  const cronjob = readFileSync(join(k8s, 'sauvage-verificacion.yaml'), 'utf8');
  assert.match(cronjob, /^\s+opencode run --standalone --auto --print-logs \\$/m);
});
