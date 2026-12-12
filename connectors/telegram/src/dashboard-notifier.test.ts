import test from 'node:test';
import assert from 'node:assert/strict';
import { dashboardUrl, notifyDashboard, notifyReactionSnapshot } from './dashboard-notifier';

test('dashboard notifications require an explicit HTTP(S) destination', async () => {
  const previous = process.env.DASHBOARD_URL;
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async input => { calls.push(String(input)); return new Response(null, { status: 204 }); };
  try {
    for (const destination of [undefined, ' ', 'https://dashboard.example/prefix/']) {
      if (destination === undefined) delete process.env.DASHBOARD_URL;
      else process.env.DASHBOARD_URL = destination;
      await notifyDashboard('/_connector/typing', {});
      assert.deepEqual(calls, destination?.trim()
        ? ['https://dashboard.example/prefix/api/messages/_connector/typing'] : []);
    }
    for (const value of ['javascript:alert(1)', 'https://user:secret@example.com', 'https://example.com?secret=1']) {
      process.env.DASHBOARD_URL = value;
      assert.throws(dashboardUrl, /DASHBOARD_URL/);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.DASHBOARD_URL; else process.env.DASHBOARD_URL = previous;
  }
});

// DGX-2187: el snapshot de reacción puede tener destino propio (el listener
// privado de dgx-messages, puerto 8001). Sin la variable, el camino de siempre
// byte a byte; los demás callbacks (typing, poll) no se tocan nunca.
test('reaction snapshot: sin DASHBOARD_REACTION_URL va al destino de siempre', async () => {
  const previousDash = process.env.DASHBOARD_URL;
  const previousReaction = process.env.DASHBOARD_REACTION_URL;
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async input => { calls.push(String(input)); return new Response(null, { status: 204 }); };
  try {
    process.env.DASHBOARD_URL = 'http://dgx-messages.messages.svc.cluster.local';
    delete process.env.DASHBOARD_REACTION_URL;
    await notifyReactionSnapshot({ conversation_id: 'tg_-1001234567890', wa_message_id: 'tg_-1001234567890_456', snapshot: {} });
    assert.deepEqual(calls, [
      'http://dgx-messages.messages.svc.cluster.local/api/messages/_connector/reaction-snapshot',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousDash === undefined) delete process.env.DASHBOARD_URL; else process.env.DASHBOARD_URL = previousDash;
    if (previousReaction === undefined) delete process.env.DASHBOARD_REACTION_URL; else process.env.DASHBOARD_REACTION_URL = previousReaction;
  }
});

test('reaction snapshot: con DASHBOARD_REACTION_URL solo se desvía el snapshot', async () => {
  const previousDash = process.env.DASHBOARD_URL;
  const previousReaction = process.env.DASHBOARD_REACTION_URL;
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async input => { calls.push(String(input)); return new Response(null, { status: 204 }); };
  try {
    process.env.DASHBOARD_URL = 'http://dgx-messages.messages.svc.cluster.local';
    process.env.DASHBOARD_REACTION_URL = 'http://dgx-messages.messages.svc.cluster.local:8001/';
    await notifyReactionSnapshot({ conversation_id: 'tg_-1001234567890', wa_message_id: 'professional:tg_-1001234567890_456', snapshot: {} });
    await notifyDashboard('/_connector/typing', {});
    assert.deepEqual(calls, [
      'http://dgx-messages.messages.svc.cluster.local:8001/api/messages/_connector/reaction-snapshot',
      'http://dgx-messages.messages.svc.cluster.local/api/messages/_connector/typing',
    ]);
    for (const value of ['javascript:alert(1)', 'http://user:pass@host', 'http://host?x=1']) {
      process.env.DASHBOARD_REACTION_URL = value;
      await assert.rejects(
        () => notifyReactionSnapshot({ conversation_id: 'tg_x', wa_message_id: 'tg_x_1', snapshot: {} }),
        /DASHBOARD_REACTION_URL/
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (previousDash === undefined) delete process.env.DASHBOARD_URL; else process.env.DASHBOARD_URL = previousDash;
    if (previousReaction === undefined) delete process.env.DASHBOARD_REACTION_URL; else process.env.DASHBOARD_REACTION_URL = previousReaction;
  }
});
