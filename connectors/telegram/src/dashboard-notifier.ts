// Posts ephemeral events (typing, inbound reactions) to the messaging service
// (dgx-messages, DASHBOARD_URL env — DGX-291). The HMAC scheme is the one the
// service verifies with CONNECTOR_SHARED_SECRET from vault; there is no dev
// fallback — an unset secret signs empty and the service answers 401.

import { postDashboardEvent } from '@mcp-socialmedia/shared';

const SECRET = process.env.CONNECTOR_SHARED_SECRET ?? '';

function validatedBaseUrl(rawValue: string, envName: string): string {
  let url: URL;
  try {
    url = new URL(rawValue);
  } catch {
    throw new Error(`${envName} must be an absolute HTTP(S) URL`);
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${envName} must use HTTP(S) without credentials, query or fragment`);
  }
  return url.toString().replace(/\/$/, '');
}

export function dashboardUrl(): string | undefined {
  const value = process.env.DASHBOARD_URL?.trim();
  return value ? validatedBaseUrl(value, 'DASHBOARD_URL') : undefined;
}

// DGX-2187: the reaction snapshot may go to its own listener (dgx-messages'
// private port 8001, dgx-messages#201). Unset = the general DASHBOARD_URL,
// byte-identical to before; no other callback reads this variable.
export function reactionSnapshotUrl(): string | undefined {
  const value = process.env.DASHBOARD_REACTION_URL?.trim();
  return value ? validatedBaseUrl(value, 'DASHBOARD_REACTION_URL') : undefined;
}

export async function notifyDashboard(
  path: string,
  payload: Record<string, unknown>
): Promise<void> {
  return postDashboardEvent(dashboardUrl(), SECRET, path, payload);
}

export async function notifyReactionSnapshot(payload: Record<string, unknown>): Promise<void> {
  return postDashboardEvent(
    reactionSnapshotUrl() ?? dashboardUrl(),
    SECRET,
    '/_connector/reaction-snapshot',
    payload
  );
}
