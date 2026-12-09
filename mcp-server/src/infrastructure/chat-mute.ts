/**
 * DGX-2150 (Dani 09-12): el silenciado que trae la red social es la única fuente
 * de verdad del aviso. Un chat silenciado en Telegram o en WhatsApp no produce
 * banner, aunque su política propia (`notification_policies`) diga `instant`.
 *
 * - WhatsApp: `conversations.muted` + `mute_until` (migración 012), que el
 *   conector whatsapp-web mantiene vivas desde el `chats.update` del móvil.
 *   Misma fórmula efectiva que sirve la consola (dgx-messages routes_messages.py).
 * - Telegram: el silenciado no vive en nuestra BD (solo en el servidor de
 *   Telegram), así que se pregunta AL CONECTOR en el momento de decidir — ni
 *   sondeo ni caché: reactivar el chat en el móvil se nota en el siguiente aviso.
 *   CONTRACT: http.telegram-connector.chat-muted.v1 (GET /chats/:id/muted)
 * - Instagram: sin concepto de silenciado de chat, nunca silenciado.
 *
 * Fail-open: un fallo del conector manda el aviso (comportamiento de antes) y se
 * loggea — el silenciado es comodidad, no seguridad; perderlo no puede callar
 * chats que no lo están.
 */
import { Pool } from 'pg';
import { generateHMACSignature } from '@mcp-socialmedia/shared';
import { stripAccount } from '../domain/account';
import { connectorSecretFor, findAccount } from '../domain/account-registry';

export interface SilenciadoDeps {
  fetchImpl?: typeof fetch;
  logger?: { warn: (msg: string) => void };
}

/** ¿Silenciado en la red (Telegram/WhatsApp) para este chatId de la BD? */
export async function chatSilenciadoEnLaRed(
  chatId: string,
  pool: Pool,
  deps: SilenciadoDeps = {}
): Promise<boolean> {
  const { account, id } = stripAccount(chatId);
  if (id.startsWith('tg_')) return telegramSilenciado(account, id.slice(3), deps);
  if (id.includes('@')) return whatsappSilenciado(chatId, pool);
  return false; // instagram: la red no guarda silenciado de chat
}

async function whatsappSilenciado(chatId: string, pool: Pool): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT COALESCE(muted, FALSE) AND (mute_until IS NULL OR mute_until > NOW()) AS silenciado
       FROM conversations WHERE external_id = $1`,
    [chatId]
  );
  return rows[0]?.silenciado === true;
}

async function telegramSilenciado(
  account: string,
  bareId: string,
  deps: SilenciadoDeps
): Promise<boolean> {
  try {
    const entry = findAccount('telegram', account);
    if (!entry?.connectorUrl) return false;
    const secret = connectorSecretFor(entry);
    const ts = Math.floor(Date.now() / 1000);
    const res = await (deps.fetchImpl ?? fetch)(
      `${entry.connectorUrl}/api/v1/chats/${encodeURIComponent(bareId)}/muted`,
      {
        headers: {
          'x-connector-timestamp': String(ts),
          'x-connector-signature': generateHMACSignature({}, ts, secret),
        },
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      deps.logger?.warn(`mute ${account}:${bareId}: conector ${res.status}, se manda el aviso`);
      return false;
    }
    const body = (await res.json()) as { muted?: unknown };
    return body.muted === true;
  } catch (e) {
    deps.logger?.warn(`mute ${account}:${bareId}: ${String(e)}, se manda el aviso`);
    return false;
  }
}
