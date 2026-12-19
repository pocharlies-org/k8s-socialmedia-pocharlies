import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configDesdeEntorno } from './pasada';
import {
  configBase,
  dbFalsa,
  ejecutarConLogsSilenciados,
  filasPasada,
} from './test-harness';

/**
 * INFRA-745 C1: cada pasada deja UNA FILA en savage_pasadas (migracion 044) con
 * el `ses_` de su sesion de opencode — el log del pod se lo lleva
 * savage-pod-reaper a las 2 h del exito.
 *
 * SKIRM-886: con opencode 2 el `ses_` llega por OPENCODE_SESSION_ID, que su
 * herramienta de shell exporta a cada comando (asi lo dice la descripcion de la
 * herramienta). El log de 1.18.30 (`message=created id=ses_...`) ya no existe.
 */
const SES = 'ses_e12dd84e7ffeacjasU5QRKXUsF';

test('C1: la pasada deja una fila en savage_pasadas con el ses_ de su sesion', async () => {
  const db = dbFalsa();
  await ejecutarConLogsSilenciados(configBase({ sesionOpencode: SES }), db);

  const filas = filasPasada(db);
  assert.equal(filas.length, 1, 'exactamente una fila de pasada por pasada');
  assert.deepEqual(filas[0].params, ['professional', SES]);
});

test('C1: sin ses_ la pasada sigue y deja su fila con sesion NULL', async () => {
  const db = dbFalsa();
  await ejecutarConLogsSilenciados(configBase(), db);

  const filas = filasPasada(db);
  assert.equal(filas.length, 1, 'la pasada ocurrio: su fila existe');
  assert.equal(filas[0].params[1], null, 'sesion_id NULL cuando no hay ses_');
});

test('configDesdeEntorno: el ses_ sale de OPENCODE_SESSION_ID y solo si es un ses_', () => {
  const prompt = join(mkdtempSync(join(tmpdir(), 'sauvage-prompt-')), 'prompt-vision.md');
  writeFileSync(prompt, 'criterio de prueba');
  const env = {
    SAUVAGE_PROMPT_FILE: prompt,
    CONNECTOR_SHARED_SECRET: 's3creto',
    OPENAI_API_KEY: 'k',
    DATABASE_URL: 'postgresql://x@localhost/db',
  };
  assert.equal(configDesdeEntorno({ ...env, OPENCODE_SESSION_ID: SES }).sesionOpencode, SES);
  assert.equal(configDesdeEntorno(env).sesionOpencode, null, 'fuera de opencode');
  assert.equal(configDesdeEntorno({ ...env, OPENCODE_SESSION_ID: '' }).sesionOpencode, null);
  assert.equal(configDesdeEntorno({ ...env, OPENCODE_SESSION_ID: 'ses_x; drop' }).sesionOpencode, null);
});
