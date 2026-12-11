import './test-env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BaileysClient } from './baileys-client';

// DGX-2192 P2: the state a WhatsApp connector announces must be the same
// classification dgx-messages' accounts/connections uses (connected | qr |
// disconnected | unknown), derived from the connector's own lastState.

function clientWithState(lastState: string | null): BaileysClient {
  const c = new BaileysClient('/tmp/dgx-2192-test', 'k'.repeat(32), { ingest: false });
  (c as unknown as { lastState: string | null }).lastState = lastState;
  return c;
}

test('deriveConnectionState maps the connector state to the contract class', () => {
  assert.equal(clientWithState('CONNECTED').deriveConnectionState(), 'connected');
  assert.equal(clientWithState('QR').deriveConnectionState(), 'qr');
  assert.equal(clientWithState('DISCONNECTED').deriveConnectionState(), 'disconnected');
  assert.equal(clientWithState('LOGGED_OUT').deriveConnectionState(), 'disconnected');
  assert.equal(clientWithState('CLOSED:401').deriveConnectionState(), 'disconnected');
  // Not yet determinable → unknown (mirrors dgx-messages reading an unready /health).
  assert.equal(clientWithState(null).deriveConnectionState(), 'unknown');
  assert.equal(clientWithState('INITIALIZING').deriveConnectionState(), 'unknown');
  assert.equal(clientWithState('CONNECTING').deriveConnectionState(), 'unknown');
  assert.equal(clientWithState('RECONNECTING').deriveConnectionState(), 'unknown');
});
