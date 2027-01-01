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
 */
import {
  generateMessageIDV2,
  generateWAMessageFromContent,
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
        // MSG-66: an entry without keyData is not a usable key. The phone answers a
        // request for a key it does not have with an empty entry, and Baileys 7.1.0
        // stores it as `{}`; treating it as present hides the key from the next ask
        // while applyAppStatePage still throws "app-state sync key is missing".
        const missing = ids.filter(
          id => !(res[id] as { keyData?: Uint8Array } | undefined)?.keyData?.length
        );
        if (missing.length) onMissing(missing);
      }
      return res;
    },
  };
}

/** MSG-66: Baileys logs the phone's APP_STATE_SYNC_KEY_SHARE at `info` and the
 * connector runs it at `warn`, so nobody could tell whether the phone answered.
 * Every stored key passes here: say which ids arrived, never their content. */
export function logAppStateKeyShares(
  keys: SignalKeyStore,
  log: (line: string) => void
): SignalKeyStore {
  const origSet = keys.set.bind(keys);
  return {
    ...keys,
    set: async data => {
      const shared = Object.entries(data['app-state-sync-key'] ?? {});
      if (shared.length) {
        log(
          `app-state key share stored: ${shared
            .map(([id, v]) => (v?.keyData?.length ? id : `${id} (empty)`))
            .join(', ')}`
        );
      }
      return origSet(data);
    },
  };
}

/** Raw content never reaches the wire through `sendMessage` in Baileys rc13 (no `message`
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
 * Ask the primary device for `keyIds`, skipping those already `requested` (the park line
 * repeats every retry cycle; a fresh socket —a reconnect— asks again, the phone may have
 * been offline). A failed request is forgotten so the next park retries it.
 *
 * INFRA-2508: one APP_STATE_SYNC_KEY_REQUEST carrying every pending id, with the WA Web
 * shape (`push_priority: 'high'` + `<meta appdata="default">`) — the same request Baileys
 * 7.3 sends itself (upstream #3289). Baileys 7.1.0 wrapped category=peer stanzas in a
 * deviceSentMessage, which the primary phone ignores: the request never reached it
 * (upstream #3177, carried in patches/@whiskeysockets__baileys@7.1.0.patch).
 */
export async function requestMissingAppStateKeys(
  sock: AppStateKeyRequestSocket,
  primaryJid: string,
  keyIds: string[],
  requested: Set<string>,
  log: (line: string) => void = console.warn
): Promise<void> {
  const pending = [...new Set(keyIds.filter(id => !requested.has(id)))];
  if (!pending.length) return;
  for (const id of pending) requested.add(id);
  try {
    const messageId = generateMessageIDV2(sock.user?.id);
    const full = generateWAMessageFromContent(
      primaryJid,
      {
        protocolMessage: {
          type: proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,
          appStateSyncKeyRequest: {
            keyIds: pending.map(id => ({ keyId: Buffer.from(id, 'base64') })),
          },
        },
      } as proto.IMessage,
      { messageId, userJid: sock.user?.id || primaryJid }
    );
    log(`app-state keys (${pending.length}): relaying request to the primary device`);
    // category=peer skips relayMessage's device enumeration (fetchDevices on our own PN
    // never answers here) — the same shape Baileys uses to relay PDO messages to meJid.
    // The timeout is a guard: a stalled ask must never outlive the park cycle.
    await Promise.race([
      sock.relayMessage(primaryJid, full.message as proto.IMessage, {
        messageId,
        additionalAttributes: { category: 'peer', push_priority: 'high' },
        additionalNodes: [{ tag: 'meta', attrs: { appdata: 'default' } }],
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('relay timeout after 30s')), 30_000).unref()
      ),
    ]);
    log(
      `app-state keys (${pending.length}) requested from the primary device: ${pending.join(', ')}`
    );
  } catch (e) {
    for (const id of pending) requested.delete(id);
    log(
      `app-state key request (${pending.length}) failed: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}
