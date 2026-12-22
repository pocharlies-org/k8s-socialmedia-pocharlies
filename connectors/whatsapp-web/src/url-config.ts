import https from 'node:https';
import { createUiPath } from './ui-path';

export function validateUrl(value: string, name: string, protocols = ['http:', 'https:']): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  if (!protocols.includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(
      `${name} must use ${protocols.join('/')} without credentials, query or fragment`
    );
  }
  return url.toString().replace(/\/$/, '');
}

export function qrPageUrl(env = process.env): string {
  return validateUrl(
    env.QR_PAGE_URL?.trim() ||
      env.WA_QR_PUBLIC_URL?.trim() ||
      `http://localhost:${env.PORT || '3001'}${createUiPath(env.UI_BASE_PATH || '')('/qr/page')}`,
    'QR_PAGE_URL'
  );
}

export function dashboardUrl(env = process.env): string | undefined {
  const value = env.DASHBOARD_URL?.trim();
  return value ? validateUrl(value, 'DASHBOARD_URL') : undefined;
}

/*
 * Baileys caps an unanswered IQ at this socket option (Socket/socket.js
 * waitForMessage); without it the wait runs to Baileys' own 60 s and callers
 * read the swallowed timeout as an empty answer. 10 s: above the slowest query
 * that does answer (~4 s profile picture over the same socket) and below the
 * 20 s the messages console waits, so the caller gets a named timeout from the
 * connector instead of giving up with an invented 502.
 */
export const BAILEYS_DEFAULT_QUERY_TIMEOUT_MS = 10_000;

/*
 * INFRA-1746: WhatsApp flags datacenter IPs, so a connector running outside home
 * leaves through the home egress proxy (casa-egress). Three paths reach WhatsApp:
 * the WebSocket (ws ignores the global agent, it needs an explicit one), media
 * uploads (fetchAgent) and every fetch() (media downloads, version lookup), which
 * only Node's own NODE_USE_ENV_PROXY covers. Setting one without the other would
 * leak the datacenter IP on the uncovered path, so a partial setup does not start.
 * There is no direct fallback: with the proxy down the socket fails and retries.
 */
export function whatsappProxyAgent(env = process.env): https.Agent | undefined {
  if (!env.WHATSAPP_PROXY_URL?.trim()) return undefined;
  const proxy = validateUrl(env.WHATSAPP_PROXY_URL.trim(), 'WHATSAPP_PROXY_URL', ['http:']);
  const envProxy = env.HTTPS_PROXY?.trim().replace(/\/$/, '');
  if (env.NODE_USE_ENV_PROXY !== '1' || envProxy !== proxy) {
    throw new Error(
      'WHATSAPP_PROXY_URL needs NODE_USE_ENV_PROXY=1 and the same HTTPS_PROXY; otherwise fetch() would bypass the proxy'
    );
  }
  // proxyEnv: Node >= 22.21, not in the installed @types/node.
  return new https.Agent({
    keepAlive: true,
    proxyEnv: { HTTPS_PROXY: proxy },
  } as https.AgentOptions);
}

export function whatsappSocketOptions(env = process.env): {
  waWebSocketUrl?: string;
  defaultQueryTimeoutMs: number;
  agent?: https.Agent;
  fetchAgent?: https.Agent;
} {
  if (env.WHATSAPP_ORIGIN?.trim()) {
    const origin = validateUrl(env.WHATSAPP_ORIGIN.trim(), 'WHATSAPP_ORIGIN');
    if (origin !== 'https://web.whatsapp.com') {
      throw new Error(
        'Installed Baileys fixes WHATSAPP_ORIGIN to https://web.whatsapp.com; custom origins are unsupported'
      );
    }
  }
  const proxyAgent = whatsappProxyAgent(env);
  return {
    ...(proxyAgent ? { agent: proxyAgent, fetchAgent: proxyAgent } : {}),
    ...(env.WHATSAPP_WEBSOCKET_URL?.trim()
      ? {
          waWebSocketUrl: validateUrl(env.WHATSAPP_WEBSOCKET_URL.trim(), 'WHATSAPP_WEBSOCKET_URL', [
            'ws:',
            'wss:',
          ]),
        }
      : {}),
    defaultQueryTimeoutMs: BAILEYS_DEFAULT_QUERY_TIMEOUT_MS,
  };
}
