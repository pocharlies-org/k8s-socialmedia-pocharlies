/**
 * DGX-2008 — the Instagram webhook sends `timestamp` in milliseconds; multiplying it
 * by 1000 again put every DM in the year ~58883, above everything in /messages.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webhookTimestampToIso } from './webhook';

const MS = 1_764_492_000_000; // 2025-11-30T16:00:00Z

test('milisegundos (Instagram) no se vuelven a multiplicar', () => {
  assert.equal(webhookTimestampToIso(MS), new Date(MS).toISOString());
  assert.equal(webhookTimestampToIso(String(MS)), new Date(MS).toISOString());
});

test('segundos (Messenger) se convierten a ms', () => {
  assert.equal(webhookTimestampToIso(MS / 1000), new Date(MS).toISOString());
});

test('sin timestamp o inválido cae a ahora, nunca a 1970', () => {
  for (const bad of [undefined, 0, 'abc', NaN]) {
    const iso = webhookTimestampToIso(bad as number | string | undefined);
    assert.ok(Math.abs(Date.now() - Date.parse(iso)) < 60_000, String(bad));
  }
});
