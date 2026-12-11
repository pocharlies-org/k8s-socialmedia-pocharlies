import { createHmac } from 'crypto';
import { requireConnectorSecret } from '../crypto/connector-secret';

function sign(body: string, secret: string): { ts: string; sig: string } {
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = createHmac('sha256', secret).update(`${ts}:${body}`).digest('hex');
  return { ts, sig: `sha256=${sig}` };
}

export async function postDashboardEvent(
  baseUrl: string | undefined,
  secret: string,
  path: string,
  payload: Record<string, unknown>
): Promise<void> {
  if (!baseUrl) return;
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
    }
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn(`[dashboard-notifier] ${path} failed: ${(e as Error).message}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Connection state a connector announces — the same classification
 *  dgx-messages' `accounts/connections` derives from the connector's /health. */
export type ConnectorConnectionState = 'connected' | 'qr' | 'disconnected' | 'unknown';

// channel → last announced state. One process runs one connector, so this is
// per-process by construction; it lets the announce fire once at startup and on
// each change without re-sending an unchanged state.
const lastAccountState = new Map<string, ConnectorConnectionState>();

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
 */
export async function notifyAccountState(
  channel: 'whatsapp' | 'telegram',
  state: ConnectorConnectionState
): Promise<void> {
  const baseUrl = process.env.DASHBOARD_ACCOUNT_STATE_URL?.trim().replace(/\/$/, '');
  if (!baseUrl) return;
  if (lastAccountState.get(channel) === state) return;
  lastAccountState.set(channel, state);
  const account = `${channel}:${process.env.CONNECTOR_ACCOUNT?.trim() || 'personal'}`;
  try {
    const secret = requireConnectorSecret();
    await postDashboardEvent(baseUrl, secret, '/_connector/account-state', {
      account,
      channel,
      state,
    });
  } catch (error) {
    // Best effort: a down listener must never break the connector loop.
    console.warn(`[dashboard-notifier] account-state failed: ${(error as Error).message}`);
  }
}
