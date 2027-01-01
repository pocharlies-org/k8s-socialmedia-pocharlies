/**
 * Baileys parks an app-state collection when a mutation is encrypted with a sync key it
 * does not have, and then waits for the phone to push APP_STATE_SYNC_KEY_SHARE — but it
 * never ASKS for the key. WA Web does ask (AppStateSyncKeyRequest to the primary device),
 * and without that ask a linked device that missed one key share loses every later
 * archive / pin / mute of those collections (dgx-messages showed chats pinned forever:
 * the unpin mutation rode on a collection blocked since v58).
 *
 * The connector fills the gap: when an app-state key the page needs is absent from the
 * keystore, ask the primary device for it once per socket. Baileys resumes the parked
 * collection on its own when the key arrives (creds.update myAppStateKeyId → resync of
 * blockedCollections).
 *
 * SKIRM-867: the ask used to hang off Baileys' park log line, which in rc13 named the
 * missing key (`failed to find key "AAAAAAvU" to decode mutation`). 7.1.0 (SC-7338)
 * rewrote the decode path: applyAppStatePage resolves all referenced ids with one
 * keys.get('app-state-sync-key', ids) and throws `app-state sync key is missing` without
 * ids — the log parse silently stopped asking. The keystore read is now the seam: it is
 * the only place the missing ids are known.
 *
 * INFRA-2508: the 7.1.0 request never got an answer from the phone. Baileys 7.1.0 wrapped
 * category=peer sends to our own devices in deviceSentMessage (upstream 6d0b4a923b, Dec 17:
 * "do not wrap category=peer sends in deviceSentMessage"); the patched 7.1.0 no longer does.
 * The shape of the ask also now matches WA Web/whatsmeow and the later upstream
 * requestAppStateKeys (3e60fe1b84): ONE protocol message with every missing key id, sent
 * with push_priority=high and the <meta appdata="default"/> node.
 */
import {
  generateMessageIDV2,
  proto,
  type SignalKeyStore,
} from '@whiskeysockets/baileys';

/** Wraps the keys store handed to Baileys as authState.keys so every
 * `get('app-state-sync-key', ids)` that cannot serve an id hands that id to
 * onMissing. Reads of other types and their results pass through untouched. */
export function withAppStateKeyRequests(
  keys: SignalKeyStore,
  onMissing: (ids: string[]) => void
): SignalKeyStore {
  const origGet = keys.get.bind(keys);
  return {
    ...keys,
    get: async (type, ids) => {
      const res = await origGet(type, ids);
      if (type === 'app-state-sync-key') {
        const missing = ids.filter(id => !res[id]);
        if (missing.length) onMissing(missing);
      }
      return res;
    },
  };
}

/** Raw content never reaches the wire through `sendMessage` in Baileys (no `message`
 * branch in generateWAMessageContent — it falls to prepareWAMessageMedia and throws
 * "Invalid media type"). Relay it the way the connector relays votes and responses. */
export interface AppStateKeyRequestSocket {
  user?: { id?: string } | null;
  relayMessage(
    jid: string,
    content: proto.IMessage,
    options: {
      messageId: string;
      additionalAttributes?: Record<string, string>;
      additionalNodes?: unknown[];
    }
  ): Promise<unknown>;
}

/**
 * Ask the primary device for `keyIds` in ONE APP_STATE_SYNC_KEY_REQUEST, skipping those
 * already `requested` (the park repeats every retry cycle; a fresh socket —a reconnect—
 * asks again, the phone may have been offline). A failed request is forgotten so the next
 * park retries it.
 */
export async function requestMissingAppStateKeys(
  sock: AppStateKeyRequestSocket,
  primaryJid: string,
  keyIds: string[],
  requested: Set<string>,
  log: (line: string) => void = console.warn
): Promise<void> {
  const missing = [...new Set(keyIds)].filter(id => !requested.has(id));
  if (!missing.length) return;
  for (const id of missing) requested.add(id);
  const label = missing.join(',');
  try {
    const messageId = generateMessageIDV2(sock.user?.id);
    log(`app-state key ${label}: relaying request to the primary device`);
    // category=peer skips relayMessage's device enumeration (fetchDevices on our own PN
    // never answers here) and, with the patched relayMessage, sends the protocol message
    // unwrapped to the primary phone. push_priority=high + <meta appdata="default"/> are
    // what WA Web uses so the phone wakes up and answers the key request. The timeout is a
    // guard: a stalled ask must never outlive the park cycle.
    await Promise.race([
      sock.relayMessage(
        primaryJid,
        {
          protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,
            appStateSyncKeyRequest: {
              keyIds: missing.map(id => ({ keyId: Buffer.from(id, 'base64') })),
            },
          },
        } as proto.IMessage,
        {
          messageId,
          additionalAttributes: { category: 'peer', push_priority: 'high' },
          additionalNodes: [{ tag: 'meta', attrs: { appdata: 'default' } }],
        }
      ),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('relay timeout after 30s')), 30_000).unref()
      ),
    ]);
    log(`app-state key ${label} requested from the primary device`);
  } catch (e) {
    for (const id of missing) requested.delete(id);
    log(
      `app-state key request for ${label} failed: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}
