import test from 'node:test';
import assert from 'node:assert/strict';
import { streamLivenessOk } from './liveness';

const grace = 30 * 60_000;
const now = Date.UTC(2026, 11, 1, 12, 0, 0);
const minutesAgo = (m: number) => new Date(now - m * 60_000);

test('liveness: conectado, QR pendiente, logout o arranque sin conectar siguen vivos', () => {
  assert.equal(
    streamLivenessOk(
      { ready: true, lastState: 'CONNECTED', lastDisconnectedAt: minutesAgo(60) },
      grace,
      now
    ),
    true
  );
  assert.equal(
    streamLivenessOk(
      { ready: false, lastState: 'QR', lastDisconnectedAt: minutesAgo(60) },
      grace,
      now
    ),
    true
  );
  assert.equal(
    streamLivenessOk(
      { ready: false, lastState: 'LOGGED_OUT', lastDisconnectedAt: minutesAgo(60) },
      grace,
      now
    ),
    true
  );
  assert.equal(
    streamLivenessOk(
      { ready: false, lastState: 'INITIALIZING', lastDisconnectedAt: null },
      grace,
      now
    ),
    true
  );
});

test('liveness: caída dentro de la gracia vive; más allá de la gracia, aunque reconectando, muere', () => {
  assert.equal(
    streamLivenessOk(
      { ready: false, lastState: 'CLOSED:503', lastDisconnectedAt: minutesAgo(29) },
      grace,
      now
    ),
    true
  );
  assert.equal(
    streamLivenessOk(
      { ready: false, lastState: 'CONNECTING', lastDisconnectedAt: minutesAgo(29) },
      grace,
      now
    ),
    true
  );
  assert.equal(
    streamLivenessOk(
      { ready: false, lastState: 'CLOSED:503', lastDisconnectedAt: minutesAgo(31) },
      grace,
      now
    ),
    false
  );
  // La tormenta del 01-12: cierra y reconecta en bucle; lastDisconnectedAt no se limpia hasta conectar.
  assert.equal(
    streamLivenessOk(
      { ready: false, lastState: 'CONNECTING', lastDisconnectedAt: minutesAgo(120) },
      grace,
      now
    ),
    false
  );
});
