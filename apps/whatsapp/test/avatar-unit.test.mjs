// DGX-2011: test de contrato de la copia vendorizada de la unidad de avatar.
// Fuente canónica: dgx-messages `static/shared/avatar-unit.js`. Si ahí cambia
// algo, hay que re-vendorizar y subir este SHA (o la CI falla).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const CANONICAL_SHA256 = 'b2a27a6c6742a3a45df407308a20677c894fb6f250f2bd9e7fc68131b58cb896';

test('avatar-unit.js vendorizada coincide con la canónica (dgx-messages)', async () => {
  const bytes = await readFile(fileURLToPath(new URL('../public/shared/avatar-unit.js', import.meta.url)));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), CANONICAL_SHA256,
    'copia divergente: re-vendoriza desde static/shared/avatar-unit.js de dgx-messages');
});

test('iniciales por graphema (UX #45.2)', async () => {
  await import('../public/shared/avatar-unit.js');
  const U = globalThis.AvatarUnit;
  assert.equal(U.initialsOf('🇪🇸'), '🇪🇸');
  assert.equal(U.initialsOf('🇪🇸 Paquito'), '🇪🇸P');
  assert.equal(U.initialsOf('Rubén García'), 'RG');
  assert.equal(U.initialsOf('', 'S'), 'S');
  assert.equal(U.firstGrapheme('🇪🇸x'), '🇪🇸');
});
