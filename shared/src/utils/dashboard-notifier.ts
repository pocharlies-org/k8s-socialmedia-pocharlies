import { createHmac } from 'crypto';
import { requireConnectorSecret } from '../crypto/connector-secret';

function sign(body: string, secret: string): { ts: string; sig: string } {
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = createHmac('sha256', secret).update(`${ts}:${body}`).digest('hex');
  return { ts, sig: `sha256=${sig}` };
}

/** POSTs a signed dashboard callback. Returns true only on a 2xx so callers
 *  that must retry a failed send (account-state dedup) can tell success apart
 *  from a swallowed error. */
export async function postDashboardEvent(
  baseUrl: string | undefined,
  secret: string,
  path: string,
  payload: Record<string, unknown>
): Promise<boolean> {
  if (!baseUrl) return false;
  const body = JSON.stringify(payload);
  const { ts, sig } = sign(body, secret);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ac = new AbortController();
    // Dashboard's asyncpg pool cold-starts can take 5-8s after a restart;
    // 4s was firing the abort before fetch had a chance. 12s leaves headroom
    // without holding the typing handler for too long.
    timer = setTimeout(() => ac.abort(), 12000);
    const res = await fetch(`${baseUrl}/api/messages${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-connector-signature': sig,
        'x-connector-timestamp': ts,
      },
      body,
      signal: ac.signal,
    });
    if (!res.ok) {
      // eslint-disable-next-line no-console
      console.warn(`[dashboard-notifier] ${path} ${res.status}`);
      return false;
    }
    return true;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn(`[dashboard-notifier] ${path} failed: ${(e as Error).message}`);
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Connection state a connector announces — the same classification
 *  dgx-messages' `accounts/connections` derives from the connector's /health. */
export type ConnectorConnectionState = 'connected' | 'qr' | 'disconnected' | 'unknown';

/** Sync state of the contract's optional `state`: the connector only knows whether
 *  what it received is already persisted (DGX-2237). */
export type ConnectorSyncState = 'al_dia' | 'pendiente';

// channel → last announced connection (+ sync) state (only once the send returned 2xx).
// One process runs one connector, so this is per-process by construction; it
// lets the announce fire once at startup and on each change without re-sending
// an unchanged state, while a failed send leaves it unset so the next cycle retries.
const lastAccountState = new Map<string, string>();

/** Clears the announce dedup (tests only). */
export function resetAccountStateAnnouncementsForTests(): void {
  lastAccountState.clear();
}

/**
 * DGX-2192 P2: a connector announces its connection state — once at startup and
 * on each change — to dgx-messages' private account-state callback
 * (`/api/messages/_connector/account-state`, the 8001 listener), signed with the
 * same HMAC as every other connector callback. Gated behind
 * DASHBOARD_ACCOUNT_STATE_URL with no default and no fallback: unset → nothing
 * is sent (activation is a separate step, P5). The `account` carries the
 * DGX-2187 namespace `<channel>:<CONNECTOR_ACCOUNT>`.
 *
 * Body per the live contract `http.dgx-messages.connector-callbacks.account-state.v1`:
 * the connection state goes in `connector` (connected|qr|disconnected); `state`
 * is the SYNC state (al_dia|pendiente|error), optional: sent only when the caller
 * passes `sync` (DGX-2237: received messages not yet persisted). `unknown` (INITIALIZING/CONNECTING/
 * RECONNECTING) has no valid `connector` value — the dashboard derives it from
 * /health — so there is nothing to announce yet.
 */
export async function notifyAccountState(
  channel: 'whatsapp' | 'telegram',
  state: ConnectorConnectionState,
  sync?: ConnectorSyncState
): Promise<void> {
  const baseUrl = process.env.DASHBOARD_ACCOUNT_STATE_URL?.trim().replace(/\/$/, '');
  if (!baseUrl) return;
  if (state === 'unknown') return;
  const key = sync ? `${state}|${sync}` : state;
  if (lastAccountState.get(channel) === key) return;
  const account = `${channel}:${process.env.CONNECTOR_ACCOUNT?.trim() || 'personal'}`;
  try {
    const secret = requireConnectorSecret();
    const sent = await postDashboardEvent(baseUrl, secret, '/_connector/account-state', {
      account,
      connector: state,
      ...(sync ? { state: sync } : {}),
    });
    // Fix the dedup only after a 2xx: a failed send (the four pods logged
    // `fetch failed` at cold start) must leave the account un-announced so the
    // next cycle retries the same state instead of waiting for a state change.
    if (sent) lastAccountState.set(channel, key);
  } catch (error) {
    // Best effort: a down listener must never break the connector loop.
    console.warn(`[dashboard-notifier] account-state failed: ${(error as Error).message}`);
  }
}
