import assert from 'node:assert/strict';
import pg from 'pg';
import { BaileysClient } from '../baileys-client';

/** Shared scaffolding of the reconnect-backfill tests (no socket, no Postgres). */

export interface QueryCall {
  sql: string;
  params: unknown[];
}

export interface FetchCall {
  count: number;
  key: { remoteJid: string; id: string; fromMe?: boolean };
  oldestTimestamp: number;
}

export type Rows = Record<string, unknown>[];

/** Stub pg.Pool#query: `route` picks the rows by SQL; every call is captured. */
export function stubPool(route: (sql: string, params: unknown[]) => Rows = () => []): {
  calls: QueryCall[];
  restore: () => void;
} {
  const calls: QueryCall[] = [];
  const poolPrototype = pg.Pool.prototype;
  const previousQuery: typeof poolPrototype.query = Reflect.get(poolPrototype, 'query');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (poolPrototype as any).query = function (sql: string, params: unknown[] = []) {
    calls.push({ sql, params });
    return Promise.resolve({ rows: route(sql, params) });
  };
  return {
    calls,
    restore: () => {
      poolPrototype.query = previousQuery;
    },
  };
}

export const isAnchorSelect = (sql: string): boolean => /FROM whatsapp_message_keys/i.test(sql);

/** A fake sock whose ev.on captures the socket-event handlers. */
export function makeSock(fetchCalls: FetchCall[]): {
  sock: any;
  handlers: Record<string, (update: any) => unknown>;
} {
  const handlers: Record<string, (update: any) => unknown> = {};
  const sock = {
    ev: {
      on: (event: string, fn: (update: any) => unknown) => {
        handlers[event] = fn;
      },
    },
    fetchMessageHistory: async (count: number, key: any, oldestTimestamp: number) => {
      fetchCalls.push({ count, key, oldestTimestamp });
      return 'stub';
    },
    end: () => {},
  };
  return { sock, handlers };
}

/** Client already holding a fake sock, with the real handlers bound to it. */
export function makeClientWithSock(fetchCalls: FetchCall[]): {
  client: BaileysClient;
  handlers: Record<string, (update: any) => unknown>;
} {
  const client = new BaileysClient('/tmp/unused-session', 'k'.repeat(16));
  const { sock, handlers } = makeSock(fetchCalls);
  const internals = client as unknown as { sock: unknown; ready: boolean };
  internals.sock = sock;
  internals.ready = true;
  // Register the real handlers (connection.update, messaging-history.set, …)
  // against the fake sock, exactly as the connect() flow does.
  priv(client).bindSocketEvents(async () => {});
  // Tests never wait the real inter-batch pause.
  priv(client).backfillBatchPause = async () => {};
  return { client, handlers };
}

export function priv(client: BaileysClient): any {
  return client as any;
}

/** Set the reconnect-backfill env for one test, restoring it afterwards. */
export function useBackfillEnv(env: Record<string, string | undefined>): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/** Fire connection.update "open" and await the fire-and-forget backfill it starts. */
export async function fireOpenAwaitBackfill(
  client: BaileysClient,
  handlers: Record<string, (update: any) => unknown>
): Promise<void> {
  const orig = priv(client).backfillReconnectWindow.bind(client);
  let started: Promise<unknown> | null = null;
  priv(client).backfillReconnectWindow = () => {
    started = orig();
    return started;
  };
  try {
    await handlers['connection.update']({ connection: 'open' });
    assert.ok(started, 'connection.update open must start the backfill');
    await started;
  } finally {
    delete priv(client).backfillReconnectWindow;
  }
}
