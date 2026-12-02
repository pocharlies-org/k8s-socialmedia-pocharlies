import assert from 'node:assert/strict';
import type { BaileysClient } from '../baileys-client';

/** Fire connection.update "open" and await the fire-and-forget backfill it starts. */
export async function fireOpenAwaitBackfill(
  client: BaileysClient,
  handlers: Record<string, (update: any) => unknown>
): Promise<void> {
  const orig = (client as any).backfillReconnectWindow.bind(client);
  let started: Promise<unknown> | null = null;
  (client as any).backfillReconnectWindow = () => {
    started = orig();
    return started;
  };
  try {
    await handlers['connection.update']({ connection: 'open' });
    assert.ok(started, 'connection.update open must start the backfill');
    await started;
  } finally {
    delete (client as any).backfillReconnectWindow;
  }
}
