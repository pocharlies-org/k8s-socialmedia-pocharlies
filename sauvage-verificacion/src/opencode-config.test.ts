import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * SKIRM-885: el agente de la pasada mira con `read` las fotos de los dudosos
 * (prompt-pasada.md, paso 2). opencode solo pasa una imagen al modelo si el
 * modelo declara `modalities.input` con "image"; si no, la cambia por
 * «ERROR: Cannot read image (this model does not support image input)».
 * La clave `vision` no existe en su esquema y se ignora (INFRA-745 la usaba).
 */
test('el modelo del agente declara entrada de imagen con modalities', () => {
  const cfg = JSON.parse(
    readFileSync(join(__dirname, '..', '..', 'k8s', 'base', 'sauvage-verificacion', 'opencode.json'), 'utf8')
  );
  const [proveedor, modelo] = String(cfg.model).split('/');
  const m = cfg.provider?.[proveedor]?.models?.[modelo];
  assert.ok(m, `el modelo ${cfg.model} no esta definido en provider.${proveedor}.models`);
  assert.ok(m.modalities?.input?.includes('image'), 'sin modalities.input "image" opencode no le pasa las fotos');
  assert.equal(m.vision, undefined, '`vision` no es una clave de opencode: no activa nada');
});

/**
 * SKIRM-885: opencode instala en segundo plano @opencode-ai/plugin en su carpeta
 * de config con Arborist, dentro del proceso; con los indices de npm de miles de
 * versiones su memoria crece sin tope y el CronJob muere OOMKilled. Con npm sin
 * red esa instalacion falla al momento y opencode se queda en ~600 MiB.
 */
test('el CronJob deja a npm sin red para que opencode no instale nada', () => {
  const cronjob = readFileSync(join(__dirname, '..', '..', 'k8s', 'base', 'sauvage-verificacion.yaml'), 'utf8');
  assert.match(cronjob, /\{ name: npm_config_offline, value: "true" \}/, 'sin npm_config_offline vuelve la OOM de opencode');
});
