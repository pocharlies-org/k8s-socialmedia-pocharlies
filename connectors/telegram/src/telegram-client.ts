import {
  TelegramClient,
  MemoryStorageDriver,
  MemoryKeyValueRepository,
  MemoryAuthKeysRepository,
  MemoryPeersRepository,
  MemoryRefMessagesRepository,
  InputMedia,
  Message,
  Peer,
  Chat,
  StickerSet,
  MtArgumentError,
  MtUnsupportedError,
  MtTimeoutError,
  getMarkedPeerId,
  tl,
} from '@mtcute/node';
import { Long } from '@mtcute/node';
import type { ITelegramStorageProvider } from '@mtcute/node';
import type { CommonSendParams } from '@mtcute/node/methods.js';
import {
  BoundedMemoryPeersRepository,
  BoundedMemoryRefMessagesRepository,
  BoundedMemoryStorage,
  BoundedMap,
  cacheLimits,
  capDialogs,
} from './bounded-storage';
import { NodeSqliteStorage } from './mtcute-node-sqlite-storage';
import { EventEmitter } from 'events';
import type { TelegramChatAction } from './chat-state';
import { randomBytes } from 'crypto';
import pino from 'pino';
import type { TelegramAttachment } from '@mcp-socialmedia/shared';
import { notifyDashboard as dashboardNotify, notifyReactionSnapshot } from './dashboard-notifier';
import { notifyAccountState } from '@mcp-socialmedia/shared';
import { isSessionInvalidatedError } from './credential-session';
import {
  ADMIN_RIGHT_NAMES,
  ModerationError,
  RESTRICTIONS,
  classifyModerationError,
  requireNumericTarget,
  type Restriction,
} from './moderation';
import {
  EditDeduper,
  EditResult,
  EditSource,
  MessageMutationError,
  TelegramEditApi,
  classifyEditError,
  editOwnTextMessage,
  inboundTextEdit,
  isOwnMessage,
  isPeerNotFound,
} from './message-edit';
import {
  KeyboardEditableMessage,
  RawInlineButton,
  StoredKeyboard,
  inlineKeyboardForStorage,
  isBotAuthored,
  rawInlineButtonsOf,
} from './message-keyboard';

const AVATAR_DEADLINE_MS = 20_000;

// Which Telegram account this connector instance serves (main.ts stamps the
// same value onto the NATS events). Non-personal rows live namespaced in the
// shared tables, so the reaction snapshot must carry the namespace too (DGX-2187).
const CONNECTOR_ACCOUNT = process.env.CONNECTOR_ACCOUNT || 'personal';

function mediaDeadlineMs(): number {
  const seconds = Number(process.env.TELEGRAM_MEDIA_DOWNLOAD_TIMEOUT_SECONDS ?? 120);
  return (Number.isFinite(seconds) && seconds >= 1 && seconds <= 600 ? seconds : 120) * 1000;
}

export function telegramRetryAfter(error: unknown): number | null {
  if (error && tl.RpcError.is(error, 'FLOOD_WAIT_%d')) return Math.max(1, Math.ceil(error.seconds));
  return null;
}

export function telegramDownloadRetryAfter(error: unknown): number | null {
  if (error instanceof MtTimeoutError || (tl.RpcError.is(error) && Math.abs(error.code) >= 500))
    return 60;
  return null;
}

export class TelegramDownloadTimeoutError extends Error {
  constructor(deadlineMs: number) {
    super(`Telegram download exceeded its ${deadlineMs / 1000} second deadline`);
    this.name = 'TelegramDownloadTimeoutError';
  }
}

export function isTelegramDownloadTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TelegramDownloadTimeoutError';
}

/** INFRA-1949: only supergroups and channels keep a removed-users list. */
export class NotSupergroupError extends Error {
  constructor() {
    super('Banned members exist only in supergroups and channels');
    this.name = 'NotSupergroupError';
  }
}

/** Telegram refused a user's profile photos by privacy (403 USER_PRIVACY_RESTRICTED). */
export class TelegramPhotoPrivacyError extends Error {
  constructor(cause: unknown) {
    super(`Profile photos not visible (privacy): ${String(cause)}`);
    this.name = 'TelegramPhotoPrivacyError';
  }
}

export function isTelegramPhotoPrivacyError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TelegramPhotoPrivacyError';
}

function isPhotoPrivacyError(error: unknown): boolean {
  if (tl.RpcError.is(error))
    return /PRIVACY|FORBIDDEN/i.test(String((error as { text?: unknown }).text ?? ''));
  return false;
}

function stickerPackSummary(set: StickerSet) {
  return {
    id: set.shortName,
    title: set.title,
    count: set.count,
    type: set.type,
    installed: set.installedDate !== null,
    archived: set.isArchived,
    official: set.isOfficial,
  };
}

async function withDownloadDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  deadlineMs = AVATAR_DEADLINE_MS
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new TelegramDownloadTimeoutError(deadlineMs);
      // Cancels mtcute's RPC retries and download workers, even after HTTP clients leave.
      controller.abort(error);
      reject(error);
    }, deadlineMs);
  });
  try {
    return await Promise.race([operation(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function telegramReadClient<T extends object>(client: T, signal: AbortSignal): T {
  const wrapped = new WeakMap<object, object>();
  const wrap = (target: any): any => {
    if (wrapped.has(target)) return wrapped.get(target);
    const proxy = new Proxy(target, {
      get(object, property, receiver) {
        if (property === 'call') {
          // Download workers override client defaults with infinite retries.
          // Let the durable queue schedule server outages instead of spinning.
          return (request: unknown, options: object = {}) =>
            object.call(request, {
              ...options,
              abortSignal: signal,
              floodSleepThreshold: 0,
              maxRetryCount: 2,
              throw503: true,
            });
        }
        const value = Reflect.get(object, property, receiver);
        return value && typeof value === 'object' && 'storage' in value && 'call' in value
          ? wrap(value)
          : value;
      },
    });
    wrapped.set(target, proxy);
    return proxy;
  };
  return wrap(client);
}

/**
 * SC-1145: in-memory storage driver with a save() hook.
 *
 * mtcute persists session state by calling StorageManager.save(), which
 * delegates to `driver.save?.()` — on session import (start()), on every
 * per-DC auth-key creation, and on update-state sync. The plain
 * MemoryStorageDriver has no save() (nothing to write); this subclass adds
 * one, using the extension point mtcute exports (IStorageDriver.save is
 * optional), so the connector gets the exact counterpart of the baileys
 * `saveCreds` trigger: every library persist schedules the credential-store
 * write-back.
 */
export class HookedMemoryStorageDriver extends MemoryStorageDriver {
  constructor(private readonly onPersist: () => void) {
    super();
  }

  save(): void {
    this.onPersist();
  }
}

/**
 * SC-1145: the storage provider for a per-sub connector — the same four
 * memory repositories MemoryStorage builds, all wired to the hooked driver.
 * SKIRM-443: peers and ref-messages are the bounded variants, so a per-sub
 * pool is capped the same way the house connector is.
 */
export class PersistHookedStorage implements ITelegramStorageProvider {
  readonly driver: HookedMemoryStorageDriver;
  readonly kv: MemoryKeyValueRepository;
  readonly authKeys: MemoryAuthKeysRepository;
  readonly peers: MemoryPeersRepository;
  readonly refMessages: MemoryRefMessagesRepository;

  constructor(onPersist: () => void) {
    this.driver = new HookedMemoryStorageDriver(onPersist);
    this.kv = new MemoryKeyValueRepository(this.driver);
    this.authKeys = new MemoryAuthKeysRepository(this.driver);
    this.peers = new BoundedMemoryPeersRepository(this.driver, cacheLimits.peersMax());
    this.refMessages = new BoundedMemoryRefMessagesRepository(
      this.driver,
      cacheLimits.refMessagesMax()
    );
  }
}

/**
 * Storage selection. A per-sub connector (credentialSessionKey set) gets the
 * persist hook; the house accounts (no key, flags OFF) get a plain driver, or
 * the SQLite file when a storage path is set (DGX-2202).
 * SKIRM-443: both memory variants are bounded — the unbounded peers/ref-messages
 * Maps are what grew the pod to OOM, so the cap applies to every memory-backed
 * connector, not just the per-sub ones.
 */
export function createTelegramStorage(
  credentialSessionKey: string | null | undefined,
  onPersist: () => void,
  storagePath?: string | null
): ITelegramStorageProvider {
  if (credentialSessionKey) return new PersistHookedStorage(onPersist);
  // DGX-2202: a house account with a persistent path keeps its mtcute state
  // (update pts/qts/date, auth keys, peers) in SQLite across restarts, which is
  // what makes `updates: { catchUp: true }` recover what arrived while down.
  // Peers live in the file, not in RAM, so SKIRM-443's cap is moot here.
  if (storagePath) return new NodeSqliteStorage(storagePath);
  return new BoundedMemoryStorage(cacheLimits.peersMax(), cacheLimits.refMessagesMax());
}

/**
 * DGX-2202: `catchUp` re-fetches the updates Telegram held while the client was
 * offline, but ONLY from stored state — enabling it without persistence is a
 * green that lies (mtcute docs, updates guide). So it rides on the persistent
 * storage being in use.
 */
export function telegramUpdatesOptions(persistent: boolean): {
  disableNoDispatch: true;
  catchUp?: true;
} {
  return persistent ? { disableNoDispatch: true, catchUp: true } : { disableNoDispatch: true };
}

export interface SharedContact {
  displayName: string;
  contacts: Array<{ displayName: string; phones: string[]; waids: string[] }>;
}

function sharedContact(first?: string, last?: string, phone?: string): SharedContact {
  const displayName = [first, last].filter(Boolean).join(' ').trim() || 'Contacto';
  const digits = (phone || '').replace(/^\+/, '');
  return {
    displayName,
    contacts: [{ displayName, phones: digits ? [`+${digits}`] : [], waids: [] }],
  };
}

export interface TelegramMessage {
  conversationId: string;
  telegramMessageId: string;
  telegramTimestamp: Date;
  senderTelegramId: string;
  senderUsername?: string;
  senderFirstName?: string;
  content: string | null;
  messageType:
    | 'TEXT'
    | 'POLL'
    | 'PHOTO'
    | 'VIDEO'
    | 'AUDIO'
    | 'DOCUMENT'
    | 'STICKER'
    | 'VOICE'
    | 'VIDEO_NOTE'
    | 'LOCATION'
    | 'CONTACT';
  attachments?: TelegramAttachment[];
  isForwarded: boolean;
  replyToMessageId?: string;
  topicId?: string;
  isOutbound: boolean;
  chatType: 'private' | 'group' | 'supergroup' | 'channel';
  chatTitle?: string;
  /**
   * Inline keyboard rows, when the message carries one.
   *
   * Needed to drive third-party bots (BotFather, etc.) over the API: their
   * callback_data is an opaque token, so a caller cannot guess it — it has to
   * read the button and then press it. `data` is the UTF-8 decoding and is
   * only present when it round-trips byte-for-byte; `dataB64` is always the
   * exact bytes and is what a click should send back.
   */
  inlineButtons?: InlineKeyboardButton[][];
  /**
   * Storage/event shape of the same keyboard (DGX-2452): closed-set button
   * types (callback | url | unsupported), rows in Telegram order, only the
   * exact bytes (dataB64). Absent when the message carries no inline keyboard;
   * left untouched otherwise so `inlineButtons` keeps its shape for the MCP.
   */
  inlineKeyboard?: StoredKeyboard;
  /**
   * Poll definition, when messageType is 'POLL'. Telegram stores a poll in
   * `message.media`, not in `message.text`, so without this the question and
   * its options would be lost on ingest (the row arrived empty and dgx-messages
   * showed the generic "Mensaje"). `multiple` is Telegram's multiple-answer
   * flag; the unified row maps it to `metadata.poll.selectableCount`
   * (0 = any number, 1 = single) the way the WhatsApp connector does.
   *
   * DGX-2081: the snapshot Telegram sent with the message (counts, totals, our
   * own choices) is kept too — before this the counts were dropped on ingest
   * and messages+ showed every option at 0. `results`/`totalVoters` are absent
   * when Telegram hides them (anonymous poll not yet voted); `pollId` is the
   * poll hash `messages.getPollResults` needs for a live re-read.
   */
  /** Card of a CONTACT message, same shape the WhatsApp connector stores. */
  contact?: SharedContact;
  poll?: {
    question: string;
    options: string[];
    multiple: boolean;
    pollId?: string;
    totalVoters?: number;
    results?: { option: string; voters: number; chosen: boolean }[];
    closed?: boolean;
  };
}

export interface InlineKeyboardButton {
  /** Button label as shown to the user. */
  text: string;
  /** mtcute button kind: callback | url | game | web_app | ... */
  type: string;
  /** UTF-8 payload, only when it re-encodes to the original bytes. */
  data?: string;
  /** Exact callback bytes, base64. Use this to click losslessly. */
  dataB64?: string;
  /** Target for url / web_app buttons. */
  url?: string;
  /** Callback that requires the account password (2FA SRP): not clickable here. */
  requiresPassword?: boolean;
}

/** An inline keyboard change Telegram dispatched for a bot message (DGX-2452). */
export interface TelegramKeyboardChange {
  conversationId: string;
  telegramMessageId: string;
  inlineKeyboard: StoredKeyboard;
  editDate: Date;
  isOutbound: boolean;
}

/**
 * A text edit of a message, ours or someone else's: what `telegram.MessageEdited`
 * carries. Emitted as 'messageEdited' for the edits Telegram tells us about;
 * the HTTP route builds the same shape for its own edits.
 */
export interface TelegramMessageEdit {
  conversationId: string;
  telegramMessageId: string;
  content: string;
  editedAt: Date;
  isOutbound: boolean;
  source: EditSource;
  actor?: string;
}

export interface TelegramClientConfig {
  apiId: number;
  apiHash: string;
  sessionString?: string;
  /** SC-1145: set only on a per-sub connector; unset = house account, legacy path. */
  credentialSessionKey?: string | null;
  /** DGX-2202: house-account mtcute state file (persistent volume). Unset = memory, legacy. */
  storagePath?: string | null;
}

/** The mtcute `edit_message` update that carries a reaction snapshot (minimal shape). */
export interface ReactionSnapshotMessage {
  chat?: { id?: number | string };
  id?: number;
  reactions?: { reactions?: Array<{ emoji?: unknown; count?: number; order?: unknown }> };
}

/**
 * Payload of POST /_connector/reaction-snapshot (DGX-2187). `wa_message_id`
 * carries the account namespace — the same rule as `account_key` in
 * connectors/telegram-sync/sync/db.py, which stores a non-personal row as
 * `<account>:tg_<chat>_<msg>` — because the console finds the row by
 * (conversation external_id, wa_message_id) (dgx-messages#197). Personal
 * stays bare, byte-identical to before. `conversation_id` stays in its
 * external form (`tg_<chat>`): that is the `conversations.external_id` the
 * console resolves, shared by both accounts.
 */
export function reactionSnapshotPayload(
  msg: ReactionSnapshotMessage,
  account: string
): {
  conversation_id: string;
  wa_message_id: string;
  snapshot: Record<string, { count: number; mine: boolean }>;
} {
  const rawWaMessageId = `tg_${msg.chat?.id}_${msg.id}`;
  const waMessageId = account === 'personal' ? rawWaMessageId : `${account}:${rawWaMessageId}`;
  const snapshot: Record<string, { count: number; mine: boolean }> = {};
  for (const rc of msg.reactions?.reactions ?? []) {
    const emoji = typeof rc.emoji === 'string' ? rc.emoji : String(rc.emoji);
    snapshot[emoji] = { count: rc.count ?? 0, mine: rc.order != null };
  }
  return { conversation_id: `tg_${msg.chat?.id}`, wa_message_id: waMessageId, snapshot };
}

/**
 * Coerce a chatId received as string (HTTP path param) to the right type for mtcute.
 * mtcute resolves strings as usernames, so numeric IDs must be passed as `number`.
 * Negative supergroup IDs (e.g. `-1003749364241`) fit safely in JS Number.
 */
function toMtcutePeer(chatId: string | number): string | number {
  if (chatId === 'me' || chatId === 'self') return chatId;
  if (typeof chatId === 'number') return chatId;
  if (/^-?\d+$/.test(chatId)) return Number(chatId);
  return chatId;
}

/** MSG-34: end of a dialog's live mute (ISO), null when it is not muted. */
function muteUntilOf(dialog: unknown): string | null {
  const until = (dialog as { raw?: { notifySettings?: { muteUntil?: number } } } | undefined)?.raw
    ?.notifySettings?.muteUntil;
  return until && until * 1000 > Date.now() ? new Date(until * 1000).toISOString() : null;
}

/** INFRA-2322: who removed a banned participant, and the record's date. */
function kickAuthorOf(raw: tl.RawChannelParticipantBanned, peers: unknown) {
  // The admin's user comes along in the response; `.get` throws if it did not.
  const index = peers as { has?: (p: tl.TypePeer) => boolean; get: (p: tl.TypePeer) => unknown };
  const peer: tl.TypePeer = { _: 'peerUser', userId: raw.kickedBy };
  const admin =
    raw.kickedBy && index?.has?.(peer)
      ? (index.get(peer) as { firstName?: string; lastName?: string; username?: string })
      : null;
  return {
    kickedBy: raw.kickedBy ? raw.kickedBy.toString() : null,
    kickedByName: [admin?.firstName, admin?.lastName].filter(Boolean).join(' ') || null,
    kickedByUsername: admin?.username ?? null,
    date: raw.date ? new Date(raw.date * 1000).toISOString() : null,
  };
}

function mapChatType(peer: Peer | undefined | null): TelegramMessage['chatType'] {
  if (!peer) return 'private';
  if (peer.type === 'user') return 'private';
  // Chat with chatType: 'group' | 'supergroup' | 'channel' | 'gigagroup' | 'monoforum'
  const ct = peer.chatType;
  if (ct === 'group') return 'group';
  if (ct === 'channel') return 'channel';
  // supergroup, gigagroup, monoforum, forum all map to 'supergroup'
  return 'supergroup';
}

/**
 * Extract inline keyboard rows from a message's reply markup.
 *
 * Returns undefined when the message has no inline keyboard. Button `data` is
 * kept only when its UTF-8 decoding re-encodes to the original bytes, so a
 * caller can never click a lossy string by accident; `dataB64` always carries
 * the exact bytes.
 */
function inlineButtonsOf(markup: unknown): InlineKeyboardButton[][] | undefined {
  return rawInlineButtonsOf(markup) as InlineKeyboardButton[][] | undefined;
}

/** Last path segment of a URL or local path — fallback file name for documents. */
function fileNameFromPath(filePath: string): string | undefined {
  let path = filePath;
  try {
    path = new URL(filePath).pathname;
  } catch {
    // not an absolute URL: use the raw path
  }
  return path.split(/[\\/]/).filter(Boolean).pop() || undefined;
}

function chatTitleOf(peer: Peer | undefined | null): string | undefined {
  if (!peer) return undefined;
  if (peer.type === 'chat') return peer.title || undefined;
  const u = peer;
  return u.displayName || u.firstName || u.username || undefined;
}

/**
 * MSG-63: the reasons Telegram accepts to report a person (TL InputReportReason*).
 * The catalog is fixed by Telegram's schema; the console shows these labels and
 * sends back the id.
 */
export const PEER_REPORT_REASONS = [
  { id: 'spam', label: 'Spam' },
  { id: 'violence', label: 'Violencia' },
  { id: 'child_abuse', label: 'Abuso a menores' },
  { id: 'pornography', label: 'Pornografía' },
  { id: 'fake', label: 'Cuenta falsa' },
  { id: 'illegal_drugs', label: 'Drogas ilegales' },
  { id: 'personal_details', label: 'Datos personales' },
  { id: 'copyright', label: 'Derechos de autor' },
  { id: 'other', label: 'Otro' },
] as const;

export type PeerReportReason = (typeof PEER_REPORT_REASONS)[number]['id'];

const PEER_REPORT_REASON_TL: Record<PeerReportReason, tl.TypeReportReason> = {
  spam: { _: 'inputReportReasonSpam' },
  violence: { _: 'inputReportReasonViolence' },
  child_abuse: { _: 'inputReportReasonChildAbuse' },
  pornography: { _: 'inputReportReasonPornography' },
  fake: { _: 'inputReportReasonFake' },
  illegal_drugs: { _: 'inputReportReasonIllegalDrugs' },
  personal_details: { _: 'inputReportReasonPersonalDetails' },
  copyright: { _: 'inputReportReasonCopyright' },
  other: { _: 'inputReportReasonOther' },
};

/** MSG-63: Telegram disallowed a person action; keep the canonical failureClass. */
function peerActionError(e: unknown, what: string): MessageMutationError {
  if (e instanceof MessageMutationError) return e;
  const classified = classifyEditError(e);
  return new MessageMutationError(
    `${what} failed: ${classified.message}`,
    classified.status,
    classified.failureClass,
    classified.code,
    classified.retryAfterSeconds
  );
}

export class TelegramClientWrapper extends EventEmitter {
  private client: TelegramClient;
  private sessionString: string;
  // DGX-2202: house account on the SQLite volume (catchUp on).
  private readonly persistentStorage: boolean;
  private logger: pino.Logger;
  private connected: boolean = false;
  private selfId?: string;
  private selfIsBot = true;
  private unreadChatsCache: { expiresAtMs: number; value: any[] } | null = null;
  private unreadChatsInflight: Promise<any[]> | null = null;
  // SC-1145 credential-store hooks (see setSessionPersistHook /
  // setSessionInvalidatedHook). Unset = legacy behaviour, byte for byte.
  private sessionPersistHook: (() => void) | null = null;
  private sessionInvalidatedHook: (() => Promise<void> | void) | null = null;
  // Last known text per message: one telegram.MessageEdited per real edit.
  private readonly edits = new EditDeduper();
  // DGX-2035: peers whose cache we already rebuilt from the dialog list, so a
  // peer that is not a dialog does not re-enumerate 1000 dialogs on every click.
  private readonly peersReindexed = new Set<string>();

  constructor(config: TelegramClientConfig) {
    super();
    this.sessionString = config.sessionString || '';
    this.logger = pino({
      transport: { target: 'pino-pretty', options: { colorize: true } },
    });

    // DGX-2202: catchUp only with the persistent (SQLite) storage in use; the
    // per-sub pool keeps its memory storage and the legacy options.
    const persistent = !config.credentialSessionKey && !!config.storagePath;
    this.persistentStorage = persistent;
    this.client = new TelegramClient({
      apiId: config.apiId,
      apiHash: config.apiHash,
      // Per-sub connector → hooked driver whose save() fires the persist hook;
      // house account with a storage path → SQLite on the volume; else plain
      // MemoryStorage, exactly as before.
      storage: createTelegramStorage(
        config.credentialSessionKey,
        () => this.sessionPersistHook?.(),
        config.storagePath
      ),
      // Dispatch outgoing messages we send to the event handler too. mtcute
      // defaults to no-dispatch on self-sent messages; we want them on NATS
      // for parity with the previous gramjs behavior (incoming + outgoing).
      updates: telegramUpdatesOptions(persistent),
    });
  }

  async connect(): Promise<void> {
    if (!this.sessionString) {
      throw new Error('TELEGRAM_SESSION_STRING required — run pnpm generate-session');
    }

    // start() consumes the session string and signs in
    try {
      // DGX-2202: with the SQLite volume, force the import so the Secret stays the
      // source of truth for the auth key (a re-paired session string wins over the
      // file); importSession only rewrites dcs/self/auth keys, the update state in
      // the kv survives and catchUp resumes from it.
      await this.client.start({
        session: this.sessionString,
        ...(this.persistentStorage ? { sessionForce: true } : {}),
      });
    } catch (e) {
      // SC-1145: a session the server rejects (revoked from the user's app,
      // deactivated) must take its stored row with it — otherwise every pod
      // restart re-applies the dead credential and loops. The connector still
      // fails the start (the pairing gesture is the operator's to redo); we
      // only guarantee the store does not resurrect it.
      if (isSessionInvalidatedError(e) && this.sessionInvalidatedHook) {
        this.logger.warn('Telegram session was revoked/expired — invalidating stored credential');
        await Promise.resolve(this.sessionInvalidatedHook()).catch((err: any) =>
          this.logger.warn(`session-invalidated hook failed: ${err?.message || err}`)
        );
      }
      throw e;
    }

    const me = await this.client.getMe();
    this.selfId = me.id.toString();
    this.selfIsBot = me.isBot;
    this.connected = true;
    this.logger.info(`Connected to Telegram as ${me.username || me.firstName} (id=${this.selfId})`);
    this.emit('connected');
    // DGX-2192 P2: announce the connection (also serves as the startup announce).
    void notifyAccountState('telegram', 'connected');

    // Register the message event handler — fires for incoming + outgoing
    this.client.onNewMessage.add(async (message: Message) => {
      try {
        const parsed = await this.parseMessage(message);
        if (parsed) this.emit('message', parsed);
      } catch (e) {
        this.logger.error(`Error processing message: ${e}`);
      }
    });
    this.logger.info('NewMessage event handler registered (incoming + outgoing)');

    // Telegram only sends ids. channelId is null for private chats and basic
    // groups, whose message ids are unique per account.
    this.client.onDeleteMessage.add(upd => {
      this.emit('messagesDeleted', { channelId: upd.channelId, messageIds: upd.messageIds });
    });

    // Inbound reactions snapshot — when someone reacts (or un-reacts) to a
    // message, Telegram dispatches an edit_message event whose `reactions`
    // field now contains the updated counts. We forward this snapshot to the
    // dashboard so the chat UI updates in realtime.
    this.client.onUpdate.add(async (upd: any) => {
      if (upd?.name !== 'edit_message') return;
      const msg: any = upd.data;
      if (!msg || !msg.reactions) return;
      try {
        await notifyReactionSnapshot(reactionSnapshotPayload(msg, CONNECTOR_ACCOUNT));
      } catch (e) {
        this.logger.warn(`reaction snapshot forward failed: ${(e as Error).message}`);
      }
    });
    this.logger.info('Update (edit_message → reactions snapshot) handler registered');

    // Poll votes/changes (DGX-2081): Telegram dispatches updateMessagePoll when
    // somebody votes (public polls always; anonymous ones once results become
    // viewable). Forward it so the console re-reads the poll live instead of
    // showing a stale recuento until the chat is re-opened.
    this.client.onUpdate.add(async (upd: any) => {
      if (upd?.name !== 'poll') return;
      const raw = upd.data?.raw;
      const peerId = raw?.peerId;
      const bare =
        peerId?._ === 'peerChannel'
          ? String(peerId.channelId)
          : peerId?._ === 'peerChat'
            ? String(peerId.chatId)
            : peerId?._ === 'peerUser'
              ? String(peerId.userId)
              : null;
      if (!bare || !raw?.messageId) return;
      try {
        await dashboardNotify('/_connector/poll-update', {
          conversation_id: `tg_${bare}`,
          wa_message_id: `tg_${bare}_${raw.messageId}`,
        });
      } catch (e) {
        this.logger.warn(`poll update forward failed: ${(e as Error).message}`);
      }
    });
    this.logger.info('Update (poll → poll-update) handler registered');

    // Text edits (a contact's, our phone's) → 'messageEdited' → NATS
    // telegram.MessageEdited → telegram-sync records them on the row. Only
    // text messages with an edit date: reaction changes also arrive as edits
    // (same text, skipped by the deduper), media captions are not recorded
    // (a voice/audio row's content is its transcription).
    this.client.onEditMessage.add((message: Message) => {
      try {
        const edit = this.inboundEdit(message);
        if (edit) this.emit('messageEdited', edit);
        const keyboard = this.inboundKeyboardEdit(message);
        if (keyboard) this.emit('messageKeyboardChanged', keyboard);
      } catch (e) {
        this.logger.error(`Error processing edited message: ${e}`);
      }
    });
    this.logger.info('EditMessage (text edits → messageEdited) handler registered');

    // Typing indicator — forward to the dashboard so the chat header shows
    // "<user> is typing…". mtcute fires UserTypingUpdate every ~5s while the
    // user keeps typing; the dashboard treats each notify as a TTL refresh.
    this.client.onUserTyping.add(async (upd: any) => {
      try {
        const status = upd?.status;
        // We only forward "active" statuses so the dashboard can ignore
        // "paused" noise — the TTL on the dashboard side handles auto-clear.
        const tlStatus = typeof status === 'object' ? status.constructor.name : String(status);
        if (!tlStatus || /Cancel|Empty|Pause/i.test(tlStatus)) return;
        const chatId = `tg_${upd.chatId}`;
        const senderId = `tg_${upd.userId}`;
        const senderName = await this.lookupUserName(upd.userId).catch(() => null);
        await dashboardNotify('/_connector/typing', {
          conversation_id: chatId,
          sender_id: senderId,
          sender_name: senderName,
          status: 'composing',
          ttl_ms: 6000,
        });
      } catch (e) {
        this.logger.warn(`typing forward failed: ${(e as Error).message}`);
      }
    });
    this.logger.info('UserTyping event handler registered');
  }

  // SKIRM-443: bounded (FIFO) so a long-lived connector can't grow this unbounded.
  private userNameCache = new BoundedMap<number, string>(cacheLimits.userNameMax());
  private async lookupUserName(userId: number): Promise<string | null> {
    const cached = this.userNameCache.get(userId);
    if (cached !== undefined) return cached;
    try {
      const peer: any = await this.client.getPeer(userId);
      const name = peer.firstName || peer.username || peer.title || String(userId);
      this.userNameCache.set(userId, name);
      return name;
    } catch {
      return null;
    }
  }

  private async parseMessage(message: Message): Promise<TelegramMessage | null> {
    try {
      const chat = message.chat;
      const sender = message.sender;
      const media = message.media;

      let messageType: TelegramMessage['messageType'] = 'TEXT';
      let contact: SharedContact | undefined;
      const attachments: TelegramMessage['attachments'] = [];
      let poll: TelegramMessage['poll'] | undefined;

      if (media) {
        switch (media.type) {
          case 'photo':
            messageType = 'PHOTO';
            attachments.push({ type: 'photo', fileId: media.fileId });
            break;
          case 'video':
            // Round (video note) vs regular video
            if ((media as any).isRound) {
              messageType = 'VIDEO_NOTE';
            } else {
              messageType = 'VIDEO';
            }
            attachments.push({
              type: 'video',
              fileId: media.fileId,
              mimeType: media.mimeType || undefined,
              size: media.fileSize ? Number(media.fileSize) : undefined,
            });
            break;
          case 'voice':
            messageType = 'VOICE';
            attachments.push({
              type: 'voice',
              fileId: media.fileId,
              mimeType: media.mimeType || undefined,
              durationSeconds: Number.isFinite(media.duration) ? Math.round(media.duration) : undefined,
            });
            break;
          case 'audio':
            messageType = 'AUDIO';
            attachments.push({
              type: 'audio',
              fileId: media.fileId,
              mimeType: media.mimeType || undefined,
              durationSeconds: Number.isFinite(media.duration) ? Math.round(media.duration) : undefined,
            });
            break;
          case 'document':
            messageType = 'DOCUMENT';
            attachments.push({
              type: 'document',
              fileId: media.fileId,
              fileName: media.fileName || undefined,
              mimeType: media.mimeType || undefined,
              size: media.fileSize ? Number(media.fileSize) : undefined,
            });
            break;
          case 'sticker':
            messageType = 'STICKER';
            attachments.push({ type: 'sticker', fileId: media.fileId });
            break;
          case 'location':
          case 'live_location':
            messageType = 'LOCATION';
            break;
          case 'contact': {
            messageType = 'CONTACT';
            const c = media as unknown as {
              phoneNumber?: string;
              firstName?: string;
              lastName?: string;
            };
            contact = sharedContact(c.firstName, c.lastName, c.phoneNumber);
            break;
          }
          case 'poll': {
            // A poll lives in message.media, not message.text: without this the
            // question and its options are lost and the row ingests empty.
            messageType = 'POLL';
            const p = media as unknown as {
              id?: { toString(): string };
              question: string;
              answers: ReadonlyArray<{ text: string; voters: number; chosen: boolean }>;
              isMultiple: boolean;
              isClosed: boolean;
              results?: unknown;
              voters?: number;
            };
            poll = {
              question: p.question || '',
              options: (p.answers || []).map(a => a.text).filter(t => typeof t === 'string'),
              multiple: !!p.isMultiple,
              pollId: p.id ? String(p.id) : undefined,
              closed: !!p.isClosed,
              // Telegram only ships counts when they are viewable (public poll, or
              // an anonymous one once voted/closed); keep them when present so the
              // console shows the real recuento instead of zeros (DGX-2081).
              ...(p.results
                ? {
                    totalVoters: p.voters ?? 0,
                    results: (p.answers || []).map(a => ({
                      option: a.text,
                      voters: a.voters || 0,
                      chosen: !!a.chosen,
                    })),
                  }
                : {}),
            };
            break;
          }
        }
      }

      const senderId = sender ? sender.id.toString() : '';
      const isOutbound = isOwnMessage(message, this.selfId);
      const senderUser = sender && sender.type === 'user' ? sender : undefined;

      return {
        conversationId: chat.id.toString(),
        telegramMessageId: message.id.toString(),
        telegramTimestamp: message.date,
        senderTelegramId: senderId,
        senderUsername: senderUser?.username || undefined,
        senderFirstName: senderUser?.firstName || undefined,
        content: poll ? poll.question : message.text || contact?.displayName || null,
        messageType,
        attachments: attachments.length > 0 ? attachments : undefined,
        ...(poll ? { poll } : {}),
        ...(contact ? { contact } : {}),
        isForwarded: !!message.forward,
        replyToMessageId: message.replyToMessage?.id?.toString(),
        topicId: message.replyToMessage?.threadId?.toString(),
        isOutbound,
        chatType: mapChatType(chat),
        chatTitle: chatTitleOf(chat),
        inlineButtons: inlineButtonsOf(message.markup),
        ...(() => {
          const stored = inlineKeyboardForStorage(inlineButtonsOf(message.markup));
          return stored.length > 0 ? { inlineKeyboard: stored } : {};
        })(),
      };
    } catch (e) {
      this.logger.error(`Error parsing message: ${e}`);
      return null;
    }
  }

  /**
   * Send a text message. For forum supergroups, pass topicId to thread into that topic.
   */
  async sendMessage(
    chatId: string,
    text: string,
    topicId?: number,
    replyTo?: number,
    randomId?: Long
  ): Promise<string | null> {
    if (!this.connected) throw new Error('Not connected to Telegram');
    try {
      // mtcute: replyTo is the id of the message we quote. For forum topics
      // the topic root id IS a reply-to too (replyTo = topicId). When both
      // are present we prefer replyTo (explicit quote) and pass topicId via
      // topMsgId so the message still lands in the right forum thread.
      const opts: any = {};
      if (replyTo) {
        opts.replyTo = replyTo;
        if (topicId) opts.topMsgId = topicId;
      } else if (topicId) {
        opts.replyTo = topicId;
      }
      // DGX-1235 B2: a keyed send fixes its random_id (send-idempotency.ts).
      if (randomId) opts.randomId = randomId;
      const sent = await this.client.sendText(
        toMtcutePeer(chatId),
        text,
        Object.keys(opts).length ? opts : undefined
      );
      this.logger.info(
        `Message sent to ${chatId}${topicId ? ` (topic ${topicId})` : ''}${replyTo ? ` (reply to ${replyTo})` : ''}`
      );
      await this.echoOwnSend(sent, replyTo);
      return sent && (sent as any).id ? String((sent as any).id) : null;
    } catch (e) {
      this.logger.error(`Failed to send message: ${e}`);
      throw e;
    }
  }

  /**
   * INFRA-1920: Telegram dispatches no update for what this session sends, so
   * the send emits its own 'message' (→ NATS → telegram-sync) instead of
   * leaving the row to the 30-minute backfill. mtcute's `shouldDispatch` does
   * not cover it: for private chats sendText gets updateShortSentMessage and
   * returns without dispatching. That answer carries no reply header, hence
   * `replyTo`. Never throws (parseMessage catches): the message is already out.
   */
  private async echoOwnSend(sent: Message, replyTo?: number): Promise<void> {
    const parsed = await this.parseMessage(sent);
    if (!parsed) return;
    if (replyTo) parsed.replyToMessageId ??= String(replyTo);
    this.emit('message', parsed);
  }

  /**
   * Click a real inline callback button on a Telegram message.
   */
  async clickCallbackButton(
    chatId: string,
    messageId: number,
    data: string,
    options?: { timeoutMs?: number; fireAndForget?: boolean; dataB64?: string }
  ): Promise<{
    alert: boolean;
    hasUrl: boolean;
    nativeUi: boolean;
    message: string | null;
    url: string | null;
    cacheTime: number;
  }> {
    if (!this.connected) throw new Error('Not connected to Telegram');
    // Prefer the exact bytes when the caller echoes back a button's dataB64:
    // third-party bots (BotFather) use binary callback_data that does not
    // survive a UTF-8 round-trip, and a lossy payload gets DATA_INVALID.
    const payload: string | Uint8Array = options?.dataB64
      ? Buffer.from(options.dataB64, 'base64')
      : data;
    const answer = await this.client.getCallbackAnswer({
      chatId: toMtcutePeer(chatId),
      message: messageId,
      data: payload,
      ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}),
      ...(options?.fireAndForget ? { fireAndForget: true } : {}),
    });
    return {
      alert: !!answer.alert,
      hasUrl: !!answer.hasUrl,
      nativeUi: !!answer.nativeUi,
      message: answer.message || null,
      url: answer.url || null,
      cacheTime: answer.cacheTime ?? 0,
    };
  }

  /**
   * Get all dialogs (chats)
   */
  async getDialogs(): Promise<
    Array<{
      id: string;
      name: string;
      type: 'private' | 'group' | 'supergroup' | 'channel';
      unreadCount: number;
      unreadMark: boolean;
      pinned: boolean;
      muteUntil: string | null;
    }>
  > {
    if (!this.connected) throw new Error('Not connected to Telegram');
    const result: Array<{
      id: string;
      name: string;
      type: TelegramMessage['chatType'];
      unreadCount: number;
      unreadMark: boolean;
      pinned: boolean;
      muteUntil: string | null;
    }> = [];
    // SC-1500: one unresolvable peer (PEER_ID_INVALID / missing from the input
    // cache) must not abort the enumeration — telegram-sync's backfill cycle
    // then imports ZERO chats (get_dialogs 500s) and the conversation autopilot
    // starves. Skip + log the bad dialog; on a mid-enumeration API error return
    // what was read so the cycle still processes the good chats (nothing read
    // at all keeps failing, so the caller retries).
    try {
      for await (const dialog of this.client.iterDialogs({})) {
        try {
          const peer = dialog.peer;
          result.push({
            id: peer.id.toString(),
            name: chatTitleOf(peer) || 'Unknown',
            type: mapChatType(peer),
            unreadCount: dialog.unreadCount,
            unreadMark: !!dialog.isManuallyUnread,
            pinned: !!dialog.isPinned,
            muteUntil: muteUntilOf(dialog),
          });
        } catch (e) {
          this.logger.warn(`getDialogs: skipping unresolvable peer: ${String(e)}`);
        }
      }
    } catch (e) {
      if (result.length === 0) throw e;
      this.logger.warn(
        `getDialogs: enumeration stopped early (${String(e)}); returning ${result.length} dialogs`
      );
    }
    return result;
  }

  /**
   * Get message history for a chat.
   *
   * `offsetId` pages backwards (messages with id < offsetId, newest first);
   * `afterId` pages forwards (id > afterId, oldest first) and wins when both
   * are set. `iterHistory` chunks `messages.getHistory` at 100 per API call
   * and follows its pagination cursor, so `limit` above 100 returns more than
   * 100 (INFRA-1008). The boundary id itself is dropped on both sides so the
   * caller can feed any returned id back as the next cursor without overlap.
   */
  async getMessages(
    chatId: string,
    limit: number = 100,
    offsetId?: number,
    afterId?: number
  ): Promise<TelegramMessage[]> {
    if (!this.connected) throw new Error('Not connected to Telegram');
    const forward = afterId !== undefined && afterId > 0;
    const params: {
      limit: number;
      offset?: { id: number; date: number };
      reverse?: boolean;
    } = { limit };
    if (forward) {
      params.offset = { id: afterId, date: 0 };
      params.reverse = true;
    } else if (offsetId) {
      params.offset = { id: offsetId, date: 0 };
    }

    const out: TelegramMessage[] = [];
    const readHistory = async (signal: AbortSignal): Promise<void> => {
      const client = telegramReadClient(this.client.withParams({ abortSignal: signal }), signal);
      for await (const m of client.iterHistory(toMtcutePeer(chatId), params)) {
        if (forward && m.id <= (afterId ?? 0)) continue;
        if (!forward && offsetId && m.id >= offsetId) continue;
        const p = await this.parseMessage(m);
        if (p) out.push(p);
      }
    };
    try {
      await withDownloadDeadline(readHistory, mediaDeadlineMs());
    } catch (e) {
      // SC-1500: peer missing from mtcute's input cache (MtPeerNotFoundError,
      // "Peer <id> is not found in local cache") — resolve it through the API
      // (getPeer reindexes the cache) and retry once. A peer Telegram itself
      // rejects (PEER_ID_INVALID) still propagates: the caller skips that chat
      // and logs it, which is correct.
      if (!String(e).includes('is not found in local cache')) throw e;
      this.logger.warn(`getMessages: reindexing input cache for peer ${chatId} via API`);
      await this.client.getPeer(toMtcutePeer(chatId));
      out.length = 0;
      await withDownloadDeadline(readHistory, mediaDeadlineMs());
    }
    return out;
  }

  async getMessage(chatId: string, messageId: number): Promise<TelegramMessage | null> {
    if (!this.connected) throw new Error('Not connected to Telegram');
    return withDownloadDeadline(async signal => {
      const client = telegramReadClient(this.client.withParams({ abortSignal: signal }), signal);
      const messages = await client.getMessages(toMtcutePeer(chatId), [messageId]);
      signal.throwIfAborted();
      if (!messages[0]) return null;
      const parsed = await this.parseMessage(messages[0]);
      if (!parsed) throw new Error('Failed to parse existing Telegram message');
      return parsed;
    }, mediaDeadlineMs());
  }

  /**
   * Live results of a poll (DGX-2081). Telegram only ships counts with the
   * message when they are viewable, so this re-reads them with
   * `messages.getPollResults` (the call the official client makes to refresh a
   * poll) and falls back to the snapshot the message itself carries. `voters`
   * is null when neither source has counts (anonymous poll not yet voted).
   */
  async pollResults(
    chatId: string,
    messageId: number
  ): Promise<{
    question: string;
    options: { text: string; voters: number | null; chosen: boolean }[];
    totalVoters: number | null;
    multiple: boolean;
    closed: boolean;
  }> {
    if (!this.connected) throw new Error('Not connected to Telegram');
    const peer = await this.client.resolvePeer(toMtcutePeer(chatId));
    const message = await this.actionMessage(this.client, toMtcutePeer(chatId), messageId);
    const poll =
      (message.media as { type?: string } | undefined)?.type === 'poll'
        ? (message.media as unknown as {
            id?: { toString(): string };
            question: string;
            answers: ReadonlyArray<{
              text: string;
              data: Uint8Array;
              voters: number;
              chosen: boolean;
            }>;
            isMultiple: boolean;
            isClosed: boolean;
            results?: unknown;
            voters?: number;
          })
        : null;
    if (!poll) throw new MessageMutationError('Message is not a poll', 422, 'not_a_poll');
    let live: Map<string, { voters?: number; chosen: boolean }> | null = null;
    let totalVoters: number | null = poll.results ? (poll.voters ?? 0) : null;
    try {
      const res = (await this.client.call({
        _: 'messages.getPollResults',
        peer,
        msgId: messageId,
        pollHash: (poll.id as unknown as Long) ?? 0,
      })) as unknown as {
        results?: { option: Uint8Array; voters?: number; flags: number }[];
        totalVoters?: number;
      }[];
      const results = (Array.isArray(res) ? res[0] : res)?.results;
      if (results) {
        live = new Map(
          results.map(r => [
            Buffer.from(r.option).toString('base64'),
            { voters: r.voters, chosen: !!(r.flags & 1) },
          ])
        );
        if (res[0]?.totalVoters !== undefined) totalVoters = res[0].totalVoters;
      }
    } catch (e) {
      // A poll Telegram refuses to re-read (closed, old) still has its snapshot.
      this.logger.warn(
        `getPollResults failed for ${chatId}/${messageId}: ${String(e).slice(0, 200)}`
      );
    }
    const options = (poll.answers || []).map(a => {
      const hit = live?.get(Buffer.from(a.data).toString('base64'));
      return {
        text: a.text,
        voters: hit?.voters ?? (poll.results ? a.voters || 0 : null),
        chosen: hit?.chosen ?? !!a.chosen,
      };
    });
    return {
      question: poll.question,
      options,
      totalVoters,
      multiple: !!poll.isMultiple,
      closed: !!poll.isClosed,
    };
  }

  /**
   * Vote in a poll (DGX-2081). `options` are the 0-based indices of the chosen
   * answers (the complete selection; [] retracts the vote). Sends the real
   * `messages.votePoll`; it returns no counts, the caller re-reads the new
   * recuento with `pollResults`.
   */
  async votePoll(
    chatId: string,
    messageId: number,
    options: number[]
  ): Promise<{ voted: boolean; retracted: boolean }> {
    if (!this.connected) throw new Error('Not connected to Telegram');
    const peer = await this.client.resolvePeer(toMtcutePeer(chatId));
    await this.actionMessage(this.client, toMtcutePeer(chatId), messageId);
    // Raw call: messages.votePoll is added to mtcute by patches/@mtcute__core@0.29.7.patch,
    // so it is not in the generated RpcMethod union yet — hence the cast.
    await this.client.call({
      _: 'messages.votePoll',
      peer,
      msgId: messageId,
      options,
    } as any);
    return { voted: true, retracted: options.length === 0 };
  }

  /**
   * Send a poll (DGX-2081). Options are sent in order with option bytes equal to
   * their index, which is what `votePoll`/`pollResults` map back to the option
   * text. `multiple` = Telegram's multiple-answer flag.
   */
  /** A contact card to a chat. */
  async sendContact(
    chatId: string,
    displayName: string,
    phone: string,
    topicId?: number
  ): Promise<string | null> {
    if (!this.connected) throw new Error('Not connected to Telegram');
    const sent = await this.client.sendMedia(
      toMtcutePeer(chatId),
      InputMedia.contact({ phone, firstName: displayName }),
      topicId ? { replyTo: topicId } : undefined
    );
    await this.echoOwnSend(sent);
    return sent?.id ? String(sent.id) : null;
  }

  async sendPoll(
    chatId: string,
    question: string,
    options: string[],
    multiple: boolean,
    topicId?: number
  ): Promise<string | null> {
    if (!this.connected) throw new Error('Not connected to Telegram');
    // Warm mtcute's input cache the way getMessages does (SC-1500): resolvePeer on a
    // cold cache throws "not found in local cache" or PEER_ID_INVALID (no access_hash);
    // getPeer reindexes it from the API and resolvePeer then succeeds. sendPoll had no
    // such warm-up (DGX-2081): a group not already in the cache failed to send (502).
    // Unlike getMessages, retry PEER_ID_INVALID too — this is an explicit send to a
    // known chat, not the ingest loop where a bad peer is correctly skipped.
    let peer: any;
    try {
      peer = await this.client.resolvePeer(toMtcutePeer(chatId));
    } catch (e) {
      const s = String(e);
      if (!s.includes('is not found in local cache') && !s.includes('PEER_ID_INVALID')) throw e;
      this.logger.warn(`sendPoll: reindexing input cache for peer ${chatId} via API`);
      await this.client.getPeer(toMtcutePeer(chatId));
      peer = await this.client.resolvePeer(toMtcutePeer(chatId));
    }
    const randomLong = () => BigInt.asIntN(64, BigInt('0x' + randomBytes(8).toString('hex')));
    // Raw call: the poll is sent as inputMediaPoll with the bare TL shape
    // (bigint ids, TextWithEntities question/answer), which the generated
    // Long types would reject — hence the cast.
    const text = (s: string) => ({ _: 'textWithEntities', text: s, entities: [] });
    const sent = await this.client.call({
      _: 'messages.sendMedia',
      peer,
      ...(topicId ? { replyTo: { _: 'inputReplyToMessage', replyToMsgId: topicId } } : {}),
      media: {
        _: 'inputMediaPoll',
        poll: {
          _: 'poll',
          id: randomLong(),
          hash: randomLong(),
          question: text(question),
          answers: options.map((t, i) => ({
            _: 'pollAnswer',
            text: text(t),
            option: Uint8Array.from([i]),
          })),
          ...(multiple ? { multipleChoice: true } : {}),
        },
      },
      message: '',
      randomId: randomLong(),
    } as any);
    const id = (sent as { messages?: { id?: number }[] })?.messages?.[0]?.id;
    return id ? String(id) : null;
  }

  private async actionMessage(
    client: TelegramClient,
    chat: string | number,
    id: number
  ): Promise<Message> {
    const [message] = await client.getMessages(chat, [id]);
    if (
      !message ||
      message.isService ||
      message.id !== id ||
      String(message.chat.id) !== String(chat)
    ) {
      throw new MessageMutationError('Message unavailable', 404, 'message_unavailable');
    }
    return message;
  }

  async messageActions(chatId: string, messageId: number) {
    if (!this.connected)
      throw new MessageMutationError('Not connected to Telegram', 503, 'disconnected');
    return withDownloadDeadline(async signal => {
      const client = telegramReadClient(this.client.withParams({ abortSignal: signal }), signal);
      const message = await this.actionMessage(client, toMtcutePeer(chatId), messageId);
      const chat = message.chat;
      const pinnable =
        chat.type === 'user' ||
        chat.isCreator ||
        (chat.chatType === 'channel'
          ? chat.adminRights?.editMessages === true
          : chat.adminRights?.pinMessages === true ||
            (chat.permissions?.canPinMessages ?? chat.defaultPermissions?.canPinMessages ?? false));
      return {
        pinned: Boolean(message.isPinned),
        pinnable,
        reportable: !this.selfIsBot && !isOwnMessage(message, this.selfId),
        ...(chat.type === 'chat' && (chat.chatType === 'supergroup' || chat.chatType === 'channel')
          ? { link: message.link }
          : {}),
      };
    });
  }

  async messagePin(chatId: string, messageId: number, wanted: boolean): Promise<boolean> {
    if (!this.connected)
      throw new MessageMutationError('Not connected to Telegram', 503, 'disconnected');
    return withDownloadDeadline(async signal => {
      const client = this.client.withParams({ abortSignal: signal });
      const chat = toMtcutePeer(chatId);
      const read = async () =>
        Boolean((await this.actionMessage(client, chat, messageId)).isPinned);
      if ((await read()) === wanted) return wanted;
      const target = { chatId: chat, message: messageId };
      try {
        if (wanted) await client.pinMessage({ ...target, bothSides: true });
        else await client.unpinMessage(target);
      } catch (e) {
        if (tl.RpcError.is(e) && (e.code === 403 || e.text === 'CHAT_ADMIN_REQUIRED')) {
          throw new MessageMutationError(
            'Telegram did not allow changing this pin',
            403,
            'action_forbidden',
            e.text
          );
        }
        throw e;
      }
      return read();
    });
  }

  async reportMessage(chatId: string, messageId: number, option: Uint8Array, comment: string) {
    if (!this.connected)
      throw new MessageMutationError('Not connected to Telegram', 503, 'disconnected');
    if (this.selfIsBot)
      throw new MessageMutationError('Bots cannot report messages', 403, 'action_forbidden');
    return withDownloadDeadline(async signal => {
      const client = this.client.withParams({
        abortSignal: signal,
        maxRetryCount: 0,
        floodSleepThreshold: 0,
        throw503: true,
      });
      const chat = toMtcutePeer(chatId);
      const message = await this.actionMessage(client, chat, messageId);
      if (isOwnMessage(message, this.selfId))
        throw new MessageMutationError('Cannot report your own message', 403, 'action_forbidden');
      const result = await client.call({
        _: 'messages.report',
        peer: await client.resolvePeer(chat),
        id: [messageId],
        option,
        message: comment,
      });
      if (result._ === 'reportResultReported') return { step: 'reported' } as const;
      if (result._ === 'reportResultAddComment')
        return {
          step: 'comment',
          optional: Boolean(result.optional),
          option: Buffer.from(result.option).toString('base64url'),
        } as const;
      return {
        step: 'reason',
        title: result.title,
        options: result.options.map(o => ({
          text: o.text,
          option: Buffer.from(o.option).toString('base64url'),
        })),
      } as const;
    });
  }

  /**
   * MSG-63: full info of a peer (user or chat) with the peer-missing-cache
   * warm-up of sendPoll/SC-1500. A direct chat is a user; a group or channel
   * is a chat. Reads blocked state, TTL, phone and contact name from there.
   */
  private async peerFull(
    client: any,
    chatId: string
  ): Promise<
    | {
        kind: 'user';
        blocked: boolean;
        ttlPeriod: number;
        phone: string | null;
        firstName: string;
        lastName: string;
      }
    | { kind: 'chat'; ttlPeriod: number }
  > {
    const peer = toMtcutePeer(chatId);
    const load = async () => {
      const input = await client.resolvePeer(peer);
      if (input?._ === 'inputPeerUser') {
        const full = await client.getFullUser(peer);
        return {
          kind: 'user' as const,
          blocked: full?.isBlocked === true || full?.full?.blocked === true,
          ttlPeriod: Number(full?.ttlPeriod ?? full?.full?.ttlPeriod ?? 0),
          phone: full?.phoneNumber ?? full?.raw?.phone ?? null,
          firstName: String(full?.firstName ?? full?.raw?.firstName ?? ''),
          lastName: String(full?.lastName ?? full?.raw?.lastName ?? ''),
        };
      }
      const full = await client.getFullChat(peer);
      return {
        kind: 'chat' as const,
        ttlPeriod: Number(full?.ttlPeriod ?? full?.full?.ttlPeriod ?? 0),
      };
    };
    try {
      return await load();
    } catch (e) {
      const s = String(e);
      if (s.includes('is not found in local cache') || s.includes('PEER_ID_INVALID')) {
        await client.getPeer(peer).catch(() => undefined);
        try {
          return await load();
        } catch (retryError) {
          throw isPeerNotFound(retryError)
            ? new MessageMutationError('Telegram peer not found', 404, 'peer_unavailable')
            : peerActionError(retryError, 'telegram peer info');
        }
      }
      if (isPeerNotFound(e)) {
        throw new MessageMutationError('Telegram peer not found', 404, 'peer_unavailable');
      }
      throw peerActionError(e, 'telegram peer info');
    }
  }

  /** MSG-63: the account's outgoing client for person actions (no blind retries). */
  private actionClient(signal: AbortSignal): any {
    return this.client.withParams({
      abortSignal: signal,
      maxRetryCount: 0,
      floodSleepThreshold: 0,
      throw503: true,
    });
  }

  /** MSG-63: whether this account has blocked a person (userFull.blocked). */
  async peerBlockState(
    chatId: string
  ): Promise<{ chatId: string; blocked: boolean; known: boolean }> {
    if (!this.connected)
      throw new MessageMutationError('Not connected to Telegram', 503, 'disconnected');
    return withDownloadDeadline(async signal => {
      const info = await this.peerFull(this.actionClient(signal), chatId);
      if (info.kind !== 'user')
        throw new MessageMutationError('Only a person can be blocked', 400, 'not_a_person');
      return { chatId, blocked: info.blocked, known: true };
    });
  }

  /**
   * MSG-63: block or unblock a person (contacts.block / contacts.unblock).
   * Reads the state first (changed=false when already there) and after the
   * call to confirm what Telegram accepted.
   */
  async setPeerBlock(
    chatId: string,
    action: 'block' | 'unblock'
  ): Promise<{
    chatId: string;
    action: 'block' | 'unblock';
    blocked: boolean;
    changed: boolean;
    confirmed: boolean;
  }> {
    if (!this.connected)
      throw new MessageMutationError('Not connected to Telegram', 503, 'disconnected');
    if (this.selfIsBot)
      throw new MessageMutationError('Bots cannot block users', 403, 'action_forbidden');
    return withDownloadDeadline(async signal => {
      const client = this.actionClient(signal);
      const before = await this.peerFull(client, chatId);
      if (before.kind !== 'user')
        throw new MessageMutationError('Only a person can be blocked', 400, 'not_a_person');
      const target = action === 'block';
      const changed = before.blocked !== target;
      if (changed) {
        try {
          const peer = toMtcutePeer(chatId);
          if (target) await client.blockUser(peer);
          else await client.unblockUser(peer);
        } catch (e) {
          throw peerActionError(e, `telegram ${action}`);
        }
      }
      const after = await this.peerFull(client, chatId);
      const blocked = after.kind === 'user' && after.blocked;
      return { chatId, action, blocked, changed, confirmed: blocked === target };
    });
  }

  /** MSG-63: report a person with one of Telegram's reasons (account.reportPeer). */
  async reportPeer(
    chatId: string,
    reason: string,
    comment: string
  ): Promise<{ chatId: string; reason: string; reported: boolean }> {
    const tlReason = PEER_REPORT_REASON_TL[reason as PeerReportReason];
    if (!tlReason)
      throw new MessageMutationError(
        `Unknown report reason: ${reason}`,
        400,
        'invalid_request'
      );
    if (!this.connected)
      throw new MessageMutationError('Not connected to Telegram', 503, 'disconnected');
    if (this.selfIsBot)
      throw new MessageMutationError('Bots cannot report users', 403, 'action_forbidden');
    return withDownloadDeadline(async signal => {
      const client = this.actionClient(signal);
      const info = await this.peerFull(client, chatId);
      if (info.kind !== 'user')
        throw new MessageMutationError('Only a person can be reported', 400, 'not_a_person');
      let ok: unknown;
      try {
        ok = await client.call({
          _: 'account.reportPeer',
          peer: await client.resolvePeer(toMtcutePeer(chatId)),
          reason: tlReason,
          ...(comment ? { message: comment } : {}),
        });
      } catch (e) {
        throw peerActionError(e, 'telegram report');
      }
      if (ok !== true)
        throw new MessageMutationError('Telegram did not confirm the report', 502, 'not_confirmed');
      return { chatId, reason, reported: true };
    });
  }

  /**
   * MSG-63: edit the contact name of a person (contacts.addContact with the
   * user id; Telegram updates the name in our contacts). The phone is sent
   * only when Telegram already gives it (the contact's own number).
   */
  async editPeerContact(
    chatId: string,
    firstName: string,
    lastName: string
  ): Promise<{ chatId: string; firstName: string; lastName: string; name: string; changed: boolean }> {
    if (!this.connected)
      throw new MessageMutationError('Not connected to Telegram', 503, 'disconnected');
    if (this.selfIsBot)
      throw new MessageMutationError('Bots cannot edit contacts', 403, 'action_forbidden');
    return withDownloadDeadline(async signal => {
      const client = this.actionClient(signal);
      const before = await this.peerFull(client, chatId);
      if (before.kind !== 'user')
        throw new MessageMutationError('Only a person has a contact name', 400, 'not_a_person');
      const name = [firstName, lastName].filter(Boolean).join(' ').trim();
      const beforeName = [before.firstName, before.lastName].filter(Boolean).join(' ').trim();
      try {
        await client.addContact({
          userId: toMtcutePeer(chatId),
          firstName,
          lastName,
          phone: before.phone || '',
        });
      } catch (e) {
        throw peerActionError(e, 'telegram contact');
      }
      return { chatId, firstName, lastName, name, changed: beforeName !== name };
    });
  }

  /** MSG-63: the chat's disappearing-messages timer in seconds (0 = off). */
  async getPeerTtl(chatId: string): Promise<{ chatId: string; ttlPeriod: number }> {
    if (!this.connected)
      throw new MessageMutationError('Not connected to Telegram', 503, 'disconnected');
    return withDownloadDeadline(async signal => {
      const info = await this.peerFull(this.actionClient(signal), chatId);
      return { chatId, ttlPeriod: info.ttlPeriod };
    });
  }

  /**
   * MSG-63: set the chat's disappearing-messages timer (setHistoryTTL), then
   * re-read it to confirm Telegram applied it.
   */
  async setPeerTtl(
    chatId: string,
    period: number
  ): Promise<{
    chatId: string;
    ttlPeriod: number;
    previous: number;
    changed: boolean;
    confirmed: boolean;
  }> {
    if (!this.connected)
      throw new MessageMutationError('Not connected to Telegram', 503, 'disconnected');
    if (this.selfIsBot)
      throw new MessageMutationError('Bots cannot set disappearing messages', 403, 'action_forbidden');
    return withDownloadDeadline(async signal => {
      const client = this.actionClient(signal);
      const before = await this.peerFull(client, chatId);
      const changed = before.ttlPeriod !== period;
      if (changed) {
        try {
          await client.setChatTtl(toMtcutePeer(chatId), period);
        } catch (e) {
          throw peerActionError(e, 'telegram disappearing');
        }
      }
      const after = await this.peerFull(client, chatId);
      return {
        chatId,
        ttlPeriod: after.ttlPeriod,
        previous: before.ttlPeriod,
        changed,
        confirmed: after.ttlPeriod === period,
      };
    });
  }

  /** Which of these message ids no longer exist in the chat. */
  async findDeletedMessages(chatId: string, messageIds: number[]): Promise<number[]> {
    if (!this.connected) throw new Error('Not connected to Telegram');
    const peer = toMtcutePeer(chatId);
    const read = () => this.client.getMessages(peer, messageIds);
    const found = await read().catch(async e => {
      // SC-1500, as in getMessages: peer missing from mtcute's input cache.
      if (!String(e).includes('is not found in local cache')) throw e;
      await this.client.getPeer(peer);
      return read();
    });
    return messageIds.filter((_, i) => !found[i]);
  }

  /**
   * Get session string for persistence
   */
  getSessionString(): string {
    return this.sessionString;
  }

  /**
   * SC-1145: export the CURRENT session string (mtcute folds per-DC auth keys
   * created at runtime into it). Also refreshes the cached string so
   * GET /session reflects what the credential store is being given.
   */
  async exportSessionString(): Promise<string> {
    const exported = await this.client.exportSession();
    this.sessionString = exported;
    return exported;
  }

  /**
   * SC-1145: called on every mtcute storage persist (session import, auth-key
   * creation, update-state sync). The per-sub connector sets this to the
   * credential-store write-back; the house connectors leave it unset and
   * behave exactly as before.
   */
  setSessionPersistHook(hook: () => void): void {
    this.sessionPersistHook = hook;
  }

  /**
   * SC-1145: called when the server rejects the session at connect (revoked
   * from the user's app, deactivated, expired). The per-sub connector uses it
   * to delete its credential-store row so a restart cannot keep re-applying a
   * dead session.
   */
  setSessionInvalidatedHook(hook: () => Promise<void> | void): void {
    this.sessionInvalidatedHook = hook;
  }

  /**
   * Disconnect from Telegram
   */
  async disconnect(): Promise<void> {
    if (this.connected) {
      await this.client.destroy();
      this.connected = false;
      this.logger.info('Disconnected from Telegram');
      // DGX-2192 P2: announce the drop.
      void notifyAccountState('telegram', 'disconnected');
    }
  }

  isClientConnected(): boolean {
    return this.connected;
  }

  /**
   * Current user info
   */
  async getMe(): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    const me = await this.client.getMe();
    return {
      id: me.id.toString(),
      username: me.username || null,
      firstName: me.firstName,
      lastName: me.lastName || null,
      phone: me.phoneNumber || null,
    };
  }

  /**
   * Chat info by ID
   */
  async getChatInfo(chatId: string): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    const peer = await this.client.getPeer(toMtcutePeer(chatId));
    if (peer.type === 'user') {
      const u = peer;
      return {
        id: u.id.toString(),
        type: 'private',
        firstName: u.firstName,
        lastName: u.lastName || null,
        username: u.username || null,
        phone: u.phoneNumber || null,
      };
    }
    const c = peer;
    return {
      id: c.id.toString(),
      type: mapChatType(c),
      title: c.title,
      username: c.username || null,
      participantsCount: c.membersCount || null,
    };
  }

  /**
   * MSG-60: this account's Telegram address book, filtered by name, @username or
   * number (accents ignored). null when Telegram is not connected.
   */
  async listContacts(
    query: string,
    limit: number
  ): Promise<{ id: string; name: string; username: string | null; phone: string | null }[] | null> {
    if (!this.connected) return null;
    const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    const q = plain(query.trim());
    const digits = /^[\d+\s()-]+$/.test(q) ? q.replace(/\D/g, '') : '';
    return (await this.client.getContacts())
      .map(u => ({
        id: u.id.toString(),
        name: [u.firstName, u.lastName].filter(Boolean).join(' '),
        username: u.username || null,
        phone: u.phoneNumber ? `+${u.phoneNumber}` : null,
      }))
      .filter(
        c =>
          !q ||
          plain(`${c.name} ${c.username || ''}`).includes(q.replace(/^@/, '')) ||
          (digits.length >= 3 && (c.phone || '').includes(digits))
      )
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, limit);
  }

  /** MSG-60: the groups shared with a user (Telegram answers at most 100). */
  async getCommonChats(
    userId: string
  ): Promise<{ id: string; title: string; type: string; membersCount: number | null }[] | null> {
    if (!this.connected) throw new Error('Not connected to Telegram');
    if (userId === this.selfId) return null;
    const peer = toMtcutePeer(userId);
    // Warms mtcute's peer cache before resolveUser (SC-1500).
    await this.client.getPeer(peer);
    const chats = await this.client.getCommonChats(peer);
    return chats.map(c => ({
      id: c.id.toString(),
      title: c.title,
      type: mapChatType(c),
      membersCount: c.membersCount ?? null,
    }));
  }

  /**
   * DGX-2150: is the chat muted ON TELEGRAM (the phone's own mute)? Read live
   * from the dialog's notify settings — no cache, no poll — so a mute or an
   * unmute done in the app is seen by the next read. No dialog, or the
   * account default (`isMuted === null`), is not muted.
   */
  async getChatMuted(chatId: string): Promise<boolean> {
    if (!this.connected) throw new Error('Not connected to Telegram');
    const [dialog] = await this.client.getPeerDialogs(toMtcutePeer(chatId));
    return dialog?.isMuted === true || !!muteUntilOf(dialog);
  }

  /**
   * MSG-34: chat-list actions, on Telegram. `delete` is what the app does: a private chat loses its history
   * (only for this account); a group or channel is left.
   */
  async modifyChat(
    chatId: string,
    action: TelegramChatAction,
    muteUntil: Date | null
  ): Promise<void> {
    if (!this.connected) throw new Error('Not connected to Telegram');
    const peer = await this.client.resolvePeer(toMtcutePeer(chatId));
    const dialogPeer = { _: 'inputDialogPeer', peer } as const;
    switch (action) {
      case 'archive':
        return this.client.archiveChats(peer);
      case 'unarchive':
        return this.client.unarchiveChats(peer);
      case 'pin':
      case 'unpin':
        await this.client.call({
          _: 'messages.toggleDialogPin',
          peer: dialogPeer,
          pinned: action === 'pin',
        });
        return;
      case 'mute':
      case 'unmute':
        await this.client.call({
          _: 'account.updateNotifySettings',
          peer: { _: 'inputNotifyPeer', peer },
          settings: {
            _: 'inputPeerNotifySettings',
            // 2^31-1 is Telegram's «for ever».
            muteUntil:
              action === 'unmute'
                ? 0
                : muteUntil
                  ? Math.floor(muteUntil.getTime() / 1000)
                  : 2147483647,
          },
        });
        return;
      case 'markRead':
        return this.markAsRead(chatId);
      case 'markUnread':
        return this.client.markChatUnread(peer);
      case 'delete':
        if (peer._.startsWith('inputPeerChannel')) return this.client.leaveChat(peer);
        if (peer._ === 'inputPeerChat') return this.client.leaveChat(peer, { clear: true });
        return this.client.deleteHistory(peer, { mode: 'delete' });
    }
  }

  /**
   * MSG-64: «Vaciar chat» — borra el historial del chat para esta cuenta y el
   * chat sigue en la lista. mtcute 0.29.7 `deleteHistory(peer, {mode: 'clear'})`
   * llama a `messages.deleteHistory` con `justClear: true` (sirve para persona,
   * grupo y canal). No es «Eliminar chat» (`modifyChat` con `delete`). `actor`
   * (quién lo pidió) se registra en el log, como en el conector de WhatsApp.
   */
  async clearChat(
    chatId: string,
    actor?: string
  ): Promise<{ chatId: string; cleared: boolean; confirmed: boolean }> {
    if (!this.connected)
      throw new MessageMutationError('Not connected to Telegram', 503, 'disconnected');
    const result = await withDownloadDeadline(async signal => {
      const client = this.actionClient(signal);
      try {
        // SC-1500/DGX-2081 como sendPoll: resolvePeer con la caché de inputs fría lanza
        // "is not found in local cache" o PEER_ID_INVALID; getPeer la reindexa desde la API
        // y el reintento de resolvePeer ya la encuentra (QA en vivo: un grupo fallaba con
        // PEER_ID_INVALID). Cualquier otro error sale como peerActionError, igual que antes.
        let peer: any;
        try {
          peer = await client.resolvePeer(toMtcutePeer(chatId));
        } catch (e) {
          const s = String(e);
          if (!s.includes('is not found in local cache') && !s.includes('PEER_ID_INVALID')) throw e;
          this.logger.warn(`clearChat: reindexing input cache for peer ${chatId} via API`);
          await client.getPeer(toMtcutePeer(chatId));
          peer = await client.resolvePeer(toMtcutePeer(chatId));
        }
        if (String(peer?._ || '').startsWith('inputPeerChannel')) {
          // mtcute 0.29.7 deleteHistory siempre llama a messages.deleteHistory («for private chats
          // and legacy groups»): en un supergrupo/canal Telegram la rechaza con PEER_ID_INVALID
          // (QA en vivo). Se usa la RPC channels.deleteHistory sin forEveryone (borra solo para
          // esta cuenta y el chat sigue en la lista) y se aplica su Updates como mtcute.
          const res = await client.call({
            _: 'channels.deleteHistory',
            channel: { _: 'inputChannel', channelId: peer.channelId, accessHash: peer.accessHash },
            maxId: 0,
          });
          const r = res as unknown as { pts?: number; ptsCount?: number };
          client.handleClientUpdate({
            _: 'updates',
            seq: 0,
            date: 0,
            chats: [],
            users: [],
            updates: [{ _: 'mtcute.dummyUpdate', channelId: peer.channelId, pts: r.pts ?? 0, ptsCount: r.ptsCount ?? 0 }],
          } as unknown as tl.TypeUpdates);
        } else {
          await client.deleteHistory(peer, { mode: 'clear' });
        }
      } catch (e) {
        throw peerActionError(e, 'telegram clear chat');
      }
      return { chatId, cleared: true, confirmed: true };
    });
    this.logger.info(`Chat clear ${chatId}${actor ? ` by ${actor}` : ''}`);
    return result;
  }

  /**
   * Chat participants: ONE MTProto page.
   *
   * `channels.getParticipants` returns at most 200 members per call, so a
   * caller that wants a whole big group pages with `offset` (the bot
   * sauvage-verificacion does — INFRA-745, qa found the sweep capped at the
   * first 200). Filter `all` (channelParticipantsSearch with empty q):
   * mtcute's default `recent` caps at the first 200 regardless of offset,
   * only the search filter paginates past 200. `total` is the real member
   * count Telegram reports (`res.count`), never the page length.
   */
  async getParticipants(
    chatId: string,
    limit: number = 100,
    offset: number = 0
  ): Promise<{ participants: any[]; total: number }> {
    if (!this.connected) throw new Error('Not connected');
    const members = await this.client.getChatMembers(toMtcutePeer(chatId), {
      limit: Math.min(Math.max(limit, 1), 200),
      offset: Math.max(offset, 0),
      type: 'all',
    });
    const participants = members.map(m => {
      const u = m.user;
      return {
        id: u.id.toString(),
        firstName: u.firstName,
        lastName: u.lastName || null,
        username: u.username || null,
        isBot: u.isBot,
        isAdmin: m.status === 'creator' || m.status === 'admin',
      };
    });
    const total = (members as unknown as { total?: unknown }).total;
    return { participants, total: typeof total === 'number' ? total : participants.length };
  }

  /**
   * INFRA-1949: ONE page (max 200) of the users removed from a supergroup or
   * channel ("Removed users": channelParticipantsKicked). Current state only —
   * Telegram gives no reason. `kickedBy` and `date` are the record's kicked_by and
   * date as sent (null when absent); the exact ban time is only in the admin log.
   * `count` is Telegram's total.
   * A banned channel (not a user) is listed with its title as `firstName`, so
   * the pages add up to `count`. Basic groups are refused: mtcute ignores the
   * filter there and would hand back the members as if they were banned.
   */
  async getBannedMembers(
    chatId: string,
    limit: number = 200,
    offset: number = 0
  ): Promise<{ participants: any[]; count: number }> {
    if (!this.connected) throw new Error('Not connected');
    const chat = toMtcutePeer(chatId);
    const peer = await this.client.resolvePeer(chat);
    if (peer._ !== 'inputPeerChannel' && peer._ !== 'inputPeerChannelFromMessage') {
      throw new NotSupergroupError();
    }
    const members = await this.client.getChatMembers(chat, {
      limit: Math.min(Math.max(limit, 1), 200),
      offset: Math.max(offset, 0),
      type: 'banned',
    });
    const participants = members.map(m => {
      const raw = m.raw as tl.RawChannelParticipantBanned;
      const banned = raw.peer;
      const author = kickAuthorOf(raw, m._peers);
      if (banned._ !== 'peerUser') {
        const channel = m._peers.get(banned) as { title?: string; username?: string };
        return {
          id: getMarkedPeerId(banned).toString(),
          firstName: channel.title ?? '',
          lastName: null,
          username: channel.username ?? null,
          isBot: false,
          deleted: false,
          ...author,
        };
      }
      const u = m.user;
      return {
        id: u.id.toString(),
        firstName: u.firstName,
        lastName: u.lastName || null,
        username: u.username || null,
        isBot: u.isBot,
        deleted: u.isDeleted,
        ...author,
      };
    });
    const total = (members as unknown as { total?: unknown }).total;
    return { participants, count: typeof total === 'number' ? total : participants.length };
  }

  /**
   * DGX-1921: los comandos que los bots de este chat muestran al cliente.
   * En un grupo, `channels.chatFull.bots` (los bots del grupo con sus comandos);
   * en un privado con un bot, `users.getFullUser → botInfo.commands`. Lista
   * vacía si no hay bots. shortcut: los grupos básicos (no supergrupo) no
   * traen `bots` en el full — si algún día hace falta, getFullUser por bot.
   */
  async getBotCommands(
    chatId: string
  ): Promise<{ command: string; description: string; bot: string }[]> {
    if (!this.connected) throw new Error('Not connected');
    const chat = toMtcutePeer(chatId);
    const peer = await this.client.getPeer(chat);
    if (peer.type === 'user') {
      // mtcute trae los campos del raw en camelCase (`botInfo`, medido 27-11:
      // con `bot_info` devolvía [] hasta para BotFather). Sin persona no hay
      // botInfo, así que un humano sale [] sin necesidad de mirar isBot.
      const full = await this.client.getFullUser(peer);
      const bot = peer.username ?? String(peer.id);
      const commands =
        (full.full as { botInfo?: { commands?: tl.TypeBotCommand[] } }).botInfo?.commands ?? [];
      return commands.map(c => ({ command: c.command, description: c.description, bot }));
    }
    const [full, members] = await Promise.all([
      this.client.getFullChat(chat),
      this.client.getChatMembers(chat, { limit: 200, type: 'all' }),
    ]);
    const names = new Map<number, string>();
    for (const m of members) {
      if (m.user.isBot) names.set(m.user.id, m.user.username ?? m.user.firstName);
    }
    return full.botInfo.flatMap(b =>
      b.commands.map(c => ({
        command: c.command,
        description: c.description,
        bot: names.get(b.id) ?? String(b.id),
      }))
    );
  }

  /**
   * List forum topics for a supergroup.
   */
  async getForumTopics(chatId: string, limit: number = 100, query: string = ''): Promise<any[]> {
    if (!this.connected) throw new Error('Not connected');
    const topics = await this.client.getForumTopics(toMtcutePeer(chatId), { limit, query });
    // El icono de un tópico es un custom emoji (iconEmojiId); no hay carácter
    // plano en el RawForumTopic. Se resuelve el id a su emoji estándar de una
    // vez para todos (getCustomEmojis) para no abrir una petición por tópico.
    // shortcut: se pinta el emoji representativo del custom emoji, no su
    //            gráfico animado; un id sin resolver (borrado/no disponible)
    //            queda null y la consola muestra el marcador genérico.
    const emojiById = new Map<string, string>();
    const ids = topics
      .map(t => t.iconCustomEmoji)
      .filter((x): x is NonNullable<typeof x> => x != null);
    if (ids.length) {
      try {
        const stickers = await this.client.getCustomEmojis(ids);
        stickers.forEach((st, i) => {
          if (st?.emoji) emojiById.set(ids[i].toString(), st.emoji);
        });
      } catch {
        // sin resolución: los tópicos salen igual, solo sin icono
      }
    }
    return topics.map(topic => {
      let lastMessage: any = null;
      try {
        lastMessage = topic.lastMessage
          ? {
              id: topic.lastMessage.id.toString(),
              text: topic.lastMessage.text || '',
              date: topic.lastMessage.date.toISOString(),
              senderId: topic.lastMessage.sender?.id?.toString() || null,
            }
          : null;
      } catch {
        lastMessage = null;
      }

      return {
        id: topic.id.toString(),
        title: topic.title,
        isClosed: topic.isClosed,
        isPinned: topic.isPinned,
        unreadCount: topic.unreadCount,
        unreadMentionsCount: topic.unreadMentionsCount,
        unreadReactionsCount: topic.unreadReactionsCount,
        lastRead: topic.lastRead,
        lastMessage,
        iconEmoji: topic.iconCustomEmoji
          ? (emojiById.get(topic.iconCustomEmoji.toString()) ?? null)
          : null,
      };
    });
  }

  /**
   * Create a forum topic. Requires admin with `manageTopics` in the supergroup.
   *
   * `icon` is an RGB colour int chosen from the palette Telegram allows; the colour
   * cannot be changed afterwards (only a custom-emoji icon can, via editForumTopic).
   */
  async createForumTopic(chatId: string, title: string, icon?: number): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    const msg = await this.client.createForumTopic({
      chatId: toMtcutePeer(chatId),
      title,
      ...(icon !== undefined ? { icon } : {}),
    });
    return { topicId: msg.id.toString(), title, chatId };
  }

  /**
   * Modify a forum topic (title, closed/hidden state, or set/drop its custom-emoji icon).
   * Requires admin with `manageTopics`.
   *
   * `iconEmojiId` is a custom-emoji id (as a decimal string, so no Long crosses the JSON
   * boundary) resolved from `getAvailableCustomEmojis`; it must be an emoji the account can
   * use or Telegram rejects it. `clearIcon` drops the icon (falls back to the static color).
   */
  async editForumTopic(
    chatId: string,
    topicId: number,
    params: {
      title?: string;
      closed?: boolean;
      hidden?: boolean;
      clearIcon?: boolean;
      iconEmojiId?: string;
    }
  ): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    // iconEmojiId and clearIcon are mutually exclusive; the caller (controller) enforces it.
    // clearIcon is Long.ZERO (Telegram's explicit "drop the icon"), NOT a null to omit.
    const serviceMessageId = await this.callEditForumTopic(chatId, topicId, {
      title: params.title,
      closed: params.closed,
      hidden: params.hidden,
      iconEmojiId: params.iconEmojiId
        ? Long.fromString(params.iconEmojiId)
        : params.clearIcon
          ? Long.ZERO
          : undefined,
    });
    return { topicId: topicId.toString(), chatId, serviceMessageId };
  }

  /**
   * Raw `messages.editForumTopic` (DGX-2154). The installed mtcute 0.29.7 (patched)
   * wraps this RPC in `_findMessageInUpdate`, which throws "Type assertion error at
   * _findInUpdate ... but got none" AFTER Telegram already applied the edit — a topic
   * edit returns no message update — and it drops `icon: null`, so clearing the icon
   * never reached Telegram (TOPIC_NOT_MODIFIED). Both `editForumTopic` and
   * `toggleForumTopicClosed` go through here; provider errors still propagate.
   * Returns the id of the service message Telegram included in the updates (closed
   * topics bring one), or null when the applied edit returned none (icon/title
   * edits) — the v1 200 shape keeps its `serviceMessageId` field either way,
   * never an invented id.
   */
  private async callEditForumTopic(
    chatId: string,
    topicId: number,
    fields: { title?: string; closed?: boolean; hidden?: boolean; iconEmojiId?: Long }
  ): Promise<string | null> {
    // DGX-2188: Telegram fija el tópico al aplicar messages.editForumTopic (medido
    // 11-12 en el foro de pruebas: PATCH del icono → isPinned true sin campo de
    // fijado en el RPC, y clearIcon re-fijó tras un unpin verificado). El RPC no
    // sabe de fijados, así que se neutraliza desde aquí: leer el fijado antes, y
    // si la edición lo cambió sin que nadie lo pidiera, restaurarlo. Lecturas o
    // restauraciones que fallan no bloquean la edición (fail-soft, como el resto).
    const pinnedBefore = await this.readTopicPinned(chatId, topicId);
    const res = (await this.client.call({
      _: 'messages.editForumTopic',
      peer: await this.client.resolvePeer(toMtcutePeer(chatId)),
      topicId,
      ...(fields.title !== undefined ? { title: fields.title } : {}),
      ...(fields.closed !== undefined ? { closed: fields.closed } : {}),
      ...(fields.hidden !== undefined ? { hidden: fields.hidden } : {}),
      ...(fields.iconEmojiId !== undefined ? { iconEmojiId: fields.iconEmojiId } : {}),
    } as any)) as {
      _?: string;
      updates?: { _: string; message?: { id?: { toString(): string } } }[];
      update?: { _: string; message?: { id?: { toString(): string } } };
    };
    const list = res?._ === 'updateShort' && res.update ? [res.update] : (res?.updates ?? []);
    const id = list.find(
      u => (u._ === 'updateNewMessage' || u._ === 'updateNewChannelMessage') && u.message?.id
    )?.message?.id;
    if (pinnedBefore !== null) {
      try {
        const pinnedAfter = await this.readTopicPinned(chatId, topicId);
        if (pinnedAfter !== null && pinnedAfter !== pinnedBefore) {
          await this.client.toggleForumTopicPinned({
            chatId: toMtcutePeer(chatId),
            topicId,
            pinned: pinnedBefore,
          });
        }
      } catch (e) {
        this.logger.warn(
          `DGX-2188: no se pudo restaurar el fijado del tópico ${topicId}: ${String(e)}`
        );
      }
    }
    return id ? id.toString() : null;
  }

  /** Estado de fijado de un tópico según Telegram; null si no se puede leer o el tópico no está. */
  private async readTopicPinned(chatId: string, topicId: number): Promise<boolean | null> {
    try {
      const topics = await this.client.getForumTopics(toMtcutePeer(chatId), {
        limit: 100,
        query: '',
      });
      const topic = topics.find(
        (t: { id?: { toString(): string } }) => t.id?.toString() === String(topicId)
      );
      return topic ? Boolean(topic.isPinned) : null;
    } catch {
      return null;
    }
  }

  /**
   * INFRA-2226: the account's installed sticker packs, brief (no stickers: that
   * would be one getStickerSet per pack). The pack id is its short name.
   */
  async listStickerPacks() {
    if (!this.connected) throw new Error('Not connected');
    const sets = await this.client.getInstalledStickers();
    return sets.map(stickerPackSummary);
  }

  /** One pack (installed or not) with its stickers. */
  async getStickerPack(id: string) {
    if (!this.connected) throw new Error('Not connected');
    const set = await this.client.getStickerSet(id);
    return {
      ...stickerPackSummary(set),
      stickers: set.stickers.map(({ sticker, emoji }) => ({
        id: sticker.fileId,
        emoji,
        mimeType: sticker.mimeType,
        width: sticker.width,
        height: sticker.height,
        thumbnailId: sticker.getThumbnail('m')?.fileId ?? null,
      })),
    };
  }

  /** Bytes of a sticker (or of its thumbnail) by the id `getStickerPack` gave. */
  async downloadSticker(fileId: string): Promise<Buffer> {
    if (!this.connected) throw new Error('Not connected');
    return withDownloadDeadline(async signal => {
      const client = telegramReadClient(this.client.withParams({ abortSignal: signal }), signal);
      return Buffer.from(await client.downloadAsBuffer(fileId, { abortSignal: signal }));
    }, mediaDeadlineMs());
  }

  /** Portada of a pack: the thumbnail of its first sticker (the sticker if it has none). */
  async downloadStickerPackIcon(id: string): Promise<Buffer | null> {
    const first = (await this.getStickerPack(id)).stickers[0];
    return first ? this.downloadSticker(first.thumbnailId ?? first.id) : null;
  }

  async setStickerPackInstalled(id: string, installed: boolean): Promise<void> {
    if (!this.connected) throw new Error('Not connected');
    const stickerset = { _: 'inputStickerSetShortName' as const, shortName: id };
    await this.client.call(
      installed
        ? { _: 'messages.installStickerSet', stickerset, archived: false }
        : { _: 'messages.uninstallStickerSet', stickerset }
    );
  }

  /**
   * Custom emojis this account can actually use as forum-topic icons: Telegram's
   * default topic-icon pack plus the account's installed custom-emoji packs
   * (messages.getEmojiStickers). Each entry carries the custom-emoji id (decimal
   * string) accepted by `editForumTopic`'s `iconEmojiId` — the picker is never
   * offered an emoji the account cannot use.
   */
  async getAvailableCustomEmojis(): Promise<{
    emojis: { id: string; emoji: string; pack: string }[];
  }> {
    if (!this.connected) throw new Error('Not connected');
    const inputs: { label: string; input: { system: 'default_topic_icons' } | string }[] = [
      { label: 'Telegram (por defecto)', input: { system: 'default_topic_icons' } },
    ];
    const installed = (await this.client.call({
      _: 'messages.getEmojiStickers',
      hash: Long.fromNumber(0),
    })) as unknown as { sets?: { shortName?: string; title?: string }[] };
    for (const s of installed.sets ?? []) {
      if (s?.shortName) inputs.push({ label: s.title || s.shortName, input: s.shortName });
    }
    const emojis: { id: string; emoji: string; pack: string }[] = [];
    for (const { label, input } of inputs) {
      try {
        const set = await this.client.getStickerSet(input);
        for (const info of set.stickers) {
          const id = info.sticker.customEmojiId;
          if (id) emojis.push({ id: id.toString(), emoji: info.emoji, pack: label });
        }
      } catch {
        // un pack ilegible no vacía el resto del picker
      }
    }
    return { emojis };
  }

  /**
   * Open or close a forum topic. Requires admin with `manageTopics`.
   */
  async toggleForumTopicClosed(chatId: string, topicId: number, closed: boolean): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    // Same RPC as editForumTopic, same mtcute update-assertion defect (see callEditForumTopic).
    const serviceMessageId = await this.callEditForumTopic(chatId, topicId, { closed });
    return { topicId: topicId.toString(), chatId, closed, serviceMessageId };
  }

  /**
   * Pin or unpin a forum topic. Requires admin with `manageTopics`.
   */
  async toggleForumTopicPinned(chatId: string, topicId: number, pinned: boolean): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    await this.client.toggleForumTopicPinned({
      chatId: toMtcutePeer(chatId),
      topicId,
      pinned,
    });
    return { topicId: topicId.toString(), chatId, pinned };
  }

  /**
   * Delete a forum topic AND its entire history. Irreversible.
   */
  async deleteForumTopic(chatId: string, topicId: number): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    await this.client.deleteForumTopicHistory(toMtcutePeer(chatId), topicId);
    return { topicId: topicId.toString(), chatId, deleted: true };
  }

  /**
   * Turn forum mode on/off for a supergroup. Owner only.
   */
  async updateForumSettings(
    chatId: string,
    isForum: boolean,
    threadsMode: 'list' | 'tabs' = 'list'
  ): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    await this.client.updateForumSettings(
      toMtcutePeer(chatId),
      isForum ? { isForum: true, threadsMode } : null
    );
    return { chatId, isForum, ...(isForum ? { threadsMode } : {}) };
  }

  /**
   * Change the chat title. Requires admin with the right permission.
   */
  async setChatTitle(chatId: string, title: string): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    await this.client.setChatTitle(toMtcutePeer(chatId), title);
    return { chatId, title };
  }

  /**
   * Change the chat description ('' clears it). Requires admin.
   */
  async setChatDescription(chatId: string, description: string): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    await this.client.setChatDescription(toMtcutePeer(chatId), description);
    return { chatId, description };
  }

  /**
   * Change the chat photo/video. Accepts a local path or an http(s) URL. Requires admin.
   */
  async setChatPhoto(
    chatId: string,
    filePath: string,
    type: 'photo' | 'video' = 'photo'
  ): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    const { source } = await this.resolveMedia(filePath);
    await this.client.setChatPhoto({ chatId: toMtcutePeer(chatId), type, media: source });
    return { chatId, type };
  }

  /**
   * Create a Telegram group, supergroup/forum, or broadcast channel.
   * Members are added at creation for legacy groups and immediately afterwards
   * for supergroups/channels.
   */
  async createManagedGroup(params: {
    title: string;
    type: 'group' | 'supergroup' | 'channel';
    description?: string;
    forum?: boolean;
    members?: Array<string | number>;
  }): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    // mtcute trata un string numérico como username y falla con «Invalid username»:
    // los ids que da la ruta de participantes entran como número.
    const members = (params.members || []).map(toMtcutePeer);
    let chat: Chat;
    let missing: any[] = [];

    if (params.type === 'group') {
      if (!members.length) {
        throw new Error('A legacy group requires at least one member');
      }
      const created = await this.client.createGroup({
        title: params.title,
        users: members,
      });
      chat = created.chat;
      missing = created.missing || [];
    } else if (params.type === 'channel') {
      chat = await this.client.createChannel({
        title: params.title,
        description: params.description,
      });
      if (members.length) {
        missing = await this.client.addChatMembers(chat.id, members, { forwardCount: 0 });
      }
    } else {
      chat = await this.client.createSupergroup({
        title: params.title,
        description: params.description,
        forum: params.forum === true,
      });
      if (members.length) {
        missing = await this.client.addChatMembers(chat.id, members, { forwardCount: 0 });
      }
    }

    return {
      chat: {
        id: chat.id.toString(),
        title: chat.title,
        type: mapChatType(chat),
      },
      missing,
    };
  }

  /** Add one or more members to an existing Telegram chat. */
  async addManagedChatMembers(
    chatId: string,
    members: Array<string | number>,
    forwardCount: number = 0
  ): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    const missing = await this.client.addChatMembers(
      toMtcutePeer(chatId),
      members.map(toMtcutePeer),
      {
        forwardCount,
      }
    );
    return { chatId, membersRequested: members.length, missing };
  }

  /** Grant, update, or revoke a member's Telegram admin permissions. */
  async setManagedChatAdmin(
    chatId: string,
    userId: string,
    rights: Record<string, boolean>,
    rank?: string
  ): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    await this.client.editAdminRights({
      chatId: toMtcutePeer(chatId),
      userId: toMtcutePeer(userId),
      rights: rights as any,
      ...(rank !== undefined ? { rank } : {}),
    });
    return { chatId, userId, rights, rank: rank || null };
  }

  /**
   * Ban a member from a group, supergroup or channel (INFRA-746, bot Sauvage).
   * mtcute 0.29.7 takes an OBJECT {chatId, participantId} (positional args
   * fail with "Invalid marked peer id: undefined" — measured in the PoC).
   */
  async banManagedChatMember(chatId: string, userId: string): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    await this.client.banChatMember({
      chatId: toMtcutePeer(chatId),
      participantId: toMtcutePeer(userId),
    });
    return { chatId, userId, banned: true };
  }

  /** Lift a ban. Does NOT re-add the member: the add is a separate call. */
  async unbanManagedChatMember(chatId: string, userId: string): Promise<any> {
    if (!this.connected) throw new Error('Not connected');
    await this.client.unbanChatMember({
      chatId: toMtcutePeer(chatId),
      participantId: toMtcutePeer(userId),
    });
    return { chatId, userId, unbanned: true };
  }

  /**
   * Export the primary invite link of a channel/supergroup (fallback when the
   * add is silently refused by the target's privacy: addChatMembers answers
   * with `missing`). mtcute's raw `messages.exportChatInvite` needs the REAL
   * tl peer object (resolvePeer), not a plain serialized one — measured in the
   * PoC. The old primary link is rotated by Telegram on every export.
   */
  async exportManagedChatInvite(chatId: string): Promise<{ chatId: string; link: string }> {
    if (!this.connected) throw new Error('Not connected');
    const peer = await this.client.resolvePeer(toMtcutePeer(chatId));
    if (peer._ !== 'inputPeerChannel') {
      throw new Error(`exportChatInvite requires a channel or supergroup (peer=${peer._})`);
    }
    const invite = await this.client.call({
      _: 'messages.exportChatInvite',
      peer,
    });
    if (invite._ === 'chatInviteExported') return { chatId, link: invite.link };
    throw new Error(`exportChatInvite returned ${invite._} (no usable link)`);
  }

  /**
   * Create a secondary invite link with a usage limit and expiry (S4,
   * INFRA-2502). Unlike exportManagedChatInvite (the rotated primary link),
   * this creates a new link for one person and a short window; the caller
   * decides when to create it (only after an admin confirms).
   */
  async createManagedChatInvite(
    chatId: string,
    opts: { usageLimit?: number; expiresInSeconds?: number } = {}
  ): Promise<{ chatId: string; link: string; usageLimit: number; expiresAt: string }> {
    if (!this.connected) throw new Error('Not connected');
    const peer = await this.client.resolvePeer(toMtcutePeer(chatId));
    if (peer._ !== 'inputPeerChannel') {
      const err = new Error(`exportChatInvite requires a channel or supergroup (peer=${peer._})`) as Error & {
        statusCode?: number;
        failureClass?: string;
      };
      err.statusCode = 400;
      err.failureClass = 'invalid_request';
      throw err;
    }
    const rawUsage = opts.usageLimit;
    const usageLimit =
      typeof rawUsage === 'number' && Number.isInteger(rawUsage) && rawUsage > 0 ? rawUsage : 1;
    const rawExpires = opts.expiresInSeconds;
    const expiresInSeconds =
      typeof rawExpires === 'number' && Number.isInteger(rawExpires) && rawExpires > 0
        ? rawExpires
        : 86400;
    const expireDate = Math.floor(Date.now() / 1000) + expiresInSeconds;
    const invite = await this.client.call({
      _: 'messages.exportChatInvite',
      peer,
      expireDate,
      usageLimit,
    });
    if (invite._ === 'chatInviteExported') {
      return {
        chatId,
        link: invite.link,
        usageLimit,
        expiresAt: new Date(expireDate * 1000).toISOString(),
      };
    }
    throw new Error(`exportChatInvite returned ${invite._} (no usable link)`);
  }

  /**
   * Member moderation (INFRA-218 / INFRA-344). Every call answers a canonical
   * ModerationError on failure (moderation.ts), never a raw mtcute error.
   */
  private async moderate<T>(action: string, run: () => Promise<T>): Promise<T> {
    try {
      if (!this.connected) throw new Error('Not connected');
      return await run();
    } catch (e) {
      throw classifyModerationError(e, action);
    }
  }

  /** Basic group (`inputPeerChat`) or supergroup/channel; anything else is no chat. */
  private async moderationChatKind(chatId: string): Promise<'basic' | 'super'> {
    const peer = await this.client.resolvePeer(toMtcutePeer(chatId));
    if (peer._ === 'inputPeerChannel' || peer._ === 'inputPeerChannelFromMessage') return 'super';
    if (peer._ === 'inputPeerChat') return 'basic';
    throw new ModerationError('unsupported_chat_type', 'chat_id debe ser un grupo o supergrupo');
  }

  private async requireSupergroup(action: string, chatId: string): Promise<void> {
    if ((await this.moderationChatKind(chatId)) !== 'super') {
      throw new ModerationError(
        'unsupported_chat_type',
        `${action} solo existe en supergrupos; este chat es un grupo básico`
      );
    }
  }

  /** Ban a member (until: never when omitted). Supergroups only. */
  async banChatMember(chatId: string, userId: string, until?: Date): Promise<any> {
    const chat = requireNumericTarget('chat_id', chatId);
    const user = requireNumericTarget('user_id', userId);
    return this.moderate('ban', async () => {
      await this.requireSupergroup('ban', chat);
      await this.client.banChatMember({
        chatId: toMtcutePeer(chat),
        participantId: toMtcutePeer(user),
        ...(until ? { untilDate: until } : {}),
      });
      return { chatId: chat, userId: user, action: 'ban', until: until?.toISOString() ?? null };
    });
  }

  /** Lift a ban (also lets the user rejoin). Supergroups only. */
  async unbanChatMember(chatId: string, userId: string): Promise<any> {
    const chat = requireNumericTarget('chat_id', chatId);
    const user = requireNumericTarget('user_id', userId);
    return this.moderate('unban', async () => {
      await this.requireSupergroup('unban', chat);
      await this.client.unbanChatMember({
        chatId: toMtcutePeer(chat),
        participantId: toMtcutePeer(user),
      });
      return { chatId: chat, userId: user, action: 'unban' };
    });
  }

  /**
   * Remove a member without keeping them out. Supergroup: ban then an immediate
   * unban (MTProto has no kick without a ban in channels). Basic group:
   * mtcute's kickChatMember (messages.deleteChatUser).
   */
  async kickChatMember(chatId: string, userId: string): Promise<any> {
    const chat = requireNumericTarget('chat_id', chatId);
    const user = requireNumericTarget('user_id', userId);
    return this.moderate('kick', async () => {
      const kind = await this.moderationChatKind(chat);
      if (kind === 'basic') {
        await this.client.kickChatMember({
          chatId: toMtcutePeer(chat),
          userId: toMtcutePeer(user),
        });
      } else {
        await this.client.banChatMember({
          chatId: toMtcutePeer(chat),
          participantId: toMtcutePeer(user),
        });
        try {
          await this.client.unbanChatMember({
            chatId: toMtcutePeer(chat),
            participantId: toMtcutePeer(user),
          });
        } catch (e) {
          const cause = classifyModerationError(e, 'unban tras el kick');
          throw new ModerationError(
            cause.failureClass,
            `El usuario fue baneado pero el unban posterior falló: sigue baneado (${cause.message})`,
            cause.code,
            cause.retryAfterSeconds,
            cause.missingRight
          );
        }
      }
      return { chatId: chat, userId: user, action: 'kick' };
    });
  }

  /** Restrict a member with one of the closed `restriction` values. Supergroups only. */
  async restrictChatMember(
    chatId: string,
    userId: string,
    restriction: Restriction,
    until?: Date
  ): Promise<any> {
    const chat = requireNumericTarget('chat_id', chatId);
    const user = requireNumericTarget('user_id', userId);
    return this.moderate('restrict', async () => {
      await this.requireSupergroup('restrict', chat);
      await this.client.restrictChatMember({
        chatId: toMtcutePeer(chat),
        userId: toMtcutePeer(user),
        restrictions: RESTRICTIONS[restriction],
        ...(until ? { until } : {}),
      });
      return {
        chatId: chat,
        userId: user,
        action: 'restrict',
        restriction,
        until: until?.toISOString() ?? null,
      };
    });
  }

  /** Clear every restriction of a member. Supergroups only. */
  async unrestrictChatMember(chatId: string, userId: string): Promise<any> {
    const chat = requireNumericTarget('chat_id', chatId);
    const user = requireNumericTarget('user_id', userId);
    return this.moderate('unrestrict', async () => {
      await this.requireSupergroup('unrestrict', chat);
      await this.client.unrestrictChatMember({
        chatId: toMtcutePeer(chat),
        participantId: toMtcutePeer(user),
      });
      return { chatId: chat, userId: user, action: 'unrestrict' };
    });
  }

  /**
   * Chat lifecycle (INFRA-278). Delete a supergroup/channel via mtcute's
   * `channels.deleteChannel` (the path of the 26-09 one-off job), or leave a
   * chat with this account. Same canonical error table as member moderation.
   */
  async deleteManagedChat(chatId: string): Promise<any> {
    const chat = requireNumericTarget('chat_id', chatId);
    return this.moderate('deleteChat', async () => {
      await this.requireSupergroup('deleteChat', chat);
      await this.client.deleteChannel(toMtcutePeer(chat));
      return { chatId: chat, action: 'deleteChat' };
    });
  }

  /** Exit a chat (group, supergroup or channel) with this account. */
  async leaveManagedChat(chatId: string): Promise<any> {
    const chat = requireNumericTarget('chat_id', chatId);
    return this.moderate('leaveChat', async () => {
      await this.client.leaveChat(toMtcutePeer(chat));
      return { chatId: chat, action: 'leaveChat' };
    });
  }

  /** This account's own rights in a chat, read from its real participant record. */
  async getOwnChatAdminRights(chatId: string): Promise<any> {
    const chat = requireNumericTarget('chat_id', chatId);
    return this.moderate('get_admin_rights', async () => {
      const member = await this.client.getChatMember({
        chatId: toMtcutePeer(chat),
        userId: 'me',
      });
      if (!member) {
        throw new ModerationError(
          'user_not_participant',
          'Esta cuenta no es miembro del chat',
          'USER_NOT_PARTICIPANT'
        );
      }
      const raw = (member.permissions ?? {}) as Record<string, unknown>;
      const rights: Record<string, boolean> = {};
      for (const name of ADMIN_RIGHT_NAMES) rights[name] = raw[name] === true;
      return {
        chatId: chat,
        is_admin: member.status === 'admin' || member.status === 'creator',
        is_creator: member.status === 'creator',
        status: member.status,
        rights,
      };
    });
  }

  /**
   * Chats with unread messages
   */
  async getUnreadChats(): Promise<any[]> {
    if (!this.connected) throw new Error('Not connected');
    const now = Date.now();
    if (this.unreadChatsCache && this.unreadChatsCache.expiresAtMs > now) {
      return this.unreadChatsCache.value;
    }
    if (this.unreadChatsInflight) return this.unreadChatsInflight;

    const refresh = (async (): Promise<any[]> => {
      const out: any[] = [];
      for await (const d of this.client.iterDialogs({})) {
        if (d.unreadCount > 0) {
          out.push({
            id: d.peer.id.toString(),
            name: chatTitleOf(d.peer) || 'Unknown',
            type: mapChatType(d.peer),
            unreadCount: d.unreadCount,
          });
        }
      }
      // SKIRM-443: cap the dialogs snapshot the reconnect/backfill walk builds,
      // so a large dialog set can't pin an unbounded array between refreshes.
      const capped = capDialogs(out, cacheLimits.dialogsMax());
      this.unreadChatsCache = { value: capped, expiresAtMs: Date.now() + 30_000 };
      return capped;
    })();

    this.unreadChatsInflight = refresh;
    try {
      return await refresh;
    } catch (e) {
      if (this.unreadChatsCache) {
        this.logger.warn(`getUnreadChats failed; returning cached value: ${e}`);
        return this.unreadChatsCache.value;
      }
      throw e;
    } finally {
      if (this.unreadChatsInflight === refresh) this.unreadChatsInflight = null;
    }
  }

  /**
   * Search messages globally or within a chat
   */
  async searchMessages(
    query: string,
    chatId?: string,
    limit: number = 20,
    threadId?: number,
    offsetId?: number
  ): Promise<any[]> {
    if (!this.connected) throw new Error('Not connected');
    if (!chatId) {
      const result = await this.client.searchGlobal({ query, limit });
      return result.map(m => ({
        id: m.id.toString(),
        chatId: m.chat.id.toString(),
        text: m.text || '',
        date: m.date.toISOString(),
        senderId: m.sender?.id?.toString() || null,
        topicId: m.replyToMessage?.threadId?.toString(),
      }));
    }
    const result = await this.client.searchMessages({
      chatId: toMtcutePeer(chatId),
      query,
      limit,
      ...(threadId ? { threadId } : {}),
      ...(offsetId ? { offset: offsetId } : {}),
    });
    return result.map(m => ({
      id: m.id.toString(),
      chatId,
      text: m.text || '',
      date: m.date.toISOString(),
      senderId: m.sender?.id?.toString() || null,
      topicId: m.replyToMessage?.threadId?.toString(),
    }));
  }

  /**
   * Forward a message between chats
   */
  async forwardMessage(
    fromChatId: string,
    messageId: number,
    toChatId: string,
    toThreadId?: number
  ): Promise<void> {
    if (!this.connected) throw new Error('Not connected');
    await this.client.forwardMessagesById({
      toChatId: toMtcutePeer(toChatId),
      fromChatId: toMtcutePeer(fromChatId),
      messages: [messageId],
      ...(toThreadId !== undefined ? { toThreadId } : {}),
    });
  }

  private inboundEdit(message: Message): TelegramMessageEdit | null {
    const edit = inboundTextEdit(message, this.edits);
    return edit ? { ...edit, source: 'telegram' } : null;
  }

  /**
   * Keyboard changes of bot messages (DGX-2452). Telegram dispatches them as
   * edits; a menu step often keeps the same text and only swaps its buttons,
   * so this is independent of inboundTextEdit's text deduper. Published for
   * any edit of a message that carries a keyboard now or is authored by a bot
   * (or via a bot), which covers removing the keyboard too (empty rows).
   */
  private inboundKeyboardEdit(message: Message): TelegramKeyboardChange | null {
    const view = message as unknown as KeyboardEditableMessage;
    const editDate = view.editDate;
    if (!editDate) return null;
    const inlineKeyboard = inlineKeyboardForStorage(rawInlineButtonsOf(message.markup));
    if (inlineKeyboard.length === 0 && !isBotAuthored(view)) return null;
    const isOutbound =
      !!view.isOutgoing || (!!this.selfId && String(view.chat.id) === this.selfId && !view.forward);
    return {
      conversationId: String(view.chat.id),
      telegramMessageId: String(view.id),
      inlineKeyboard,
      editDate,
      isOutbound,
    };
  }

  private editApi(): TelegramEditApi {
    return {
      selfId: this.selfId,
      getMessages: (chatId, messageIds) => this.client.getMessages(chatId, messageIds),
      editMessage: params => this.client.editMessage(params),
    };
  }

  /**
   * Edit one of our own text messages (POST /messages/edit). The text is
   * remembered before the call so the echo Telegram dispatches back is not
   * published a second time: the route publishes this edit with its actor.
   */
  async editMessage(chatId: string, messageId: number, text: string): Promise<EditResult> {
    if (!this.connected) {
      throw new MessageMutationError('Not connected to Telegram', 503, 'disconnected');
    }
    let remembered: { key: string; previous: string | undefined } | null = null;
    try {
      const result = await editOwnTextMessage(
        this.editApi(),
        toMtcutePeer(chatId),
        messageId,
        text,
        {
          beforeEdit: target => {
            const key = EditDeduper.key(String(target.chat.id), messageId);
            remembered = { key, previous: this.edits.remember(key, text) };
          },
        }
      );
      this.logger.info(
        `Message ${messageId} in ${chatId} ${result.unchanged ? 'already had that text' : 'edited'}`
      );
      return result;
    } catch (e) {
      const undo = remembered as { key: string; previous: string | undefined } | null;
      if (undo) this.edits.restore(undo.key, text, undo.previous);
      throw e;
    }
  }

  /**
   * Delete a message
   */
  async deleteMessage(chatId: string, messageId: number): Promise<void> {
    if (!this.connected) throw new Error('Not connected');
    await this.client.deleteMessagesById(toMtcutePeer(chatId), [messageId], { revoke: true });
  }

  /**
   * Add or clear an emoji reaction on a message. Empty/undefined emoji
   * removes any existing reaction. Returns true if Telegram accepted the call.
   */
  async reactToMessage(chatId: string, messageId: number, emoji?: string | null): Promise<boolean> {
    if (!this.connected) throw new Error('Not connected');
    try {
      await (this.client as any).sendReaction({
        chatId: toMtcutePeer(chatId),
        message: messageId,
        emoji: emoji ? emoji : null,
      });
      return true;
    } catch (e) {
      this.logger.warn(`reactToMessage failed for ${chatId}/${messageId}: ${(e as Error).message}`);
      return false;
    }
  }

  /**
   * Fetch the per-reactor identity for a given message: who reacted with what.
   * Returns null if the message isn't reachable. Used by the dashboard's
   * reaction-badge tooltip to show "Alice, Bob — 👍".
   *
   * Telegram caps `messages.getMessageReactionsList` at 100 reactors per call
   * and hands back a `next` offset plus the REAL `total`. A single call
   * therefore silently truncates any message with more than 100 reactions
   * (a poll or a contest looks like a 100-way tie), so we page until we have
   * `limit` reactors or Telegram runs out, and surface `total` untouched.
   */
  async getReactionUsers(
    chatId: string,
    messageId: number,
    limit = 100
  ): Promise<{
    total: number;
    reactors: Array<{
      emoji: string;
      userId: number;
      displayName: string | null;
      mine: boolean;
    }>;
  } | null> {
    if (!this.connected) throw new Error('Not connected');
    try {
      const peer = toMtcutePeer(chatId);
      const meId = this.selfId ? Number(this.selfId) : null;
      const out: Array<{
        emoji: string;
        userId: number;
        displayName: string | null;
        mine: boolean;
      }> = [];
      let total = 0;
      let offset: string | undefined;
      // Hard stop on the page count as well: a runaway `next` offset must not
      // loop forever against Telegram.
      for (let page = 0; page < 50; page++) {
        const pageSize = Math.min(100, limit - out.length);
        if (pageSize <= 0) break;
        const result: any = await (this.client as any).getReactionUsers({
          chatId: peer,
          message: messageId,
          limit: pageSize,
          ...(offset ? { offset } : {}),
        });
        const raw = Array.isArray(result) ? result : result?.items || [];
        // `total` is the count Telegram reports for the whole message, not for
        // the page — it is already the answer to "how many reactions?".
        if (typeof result?.total === 'number') total = result.total;
        for (const pr of raw) {
          const emoji = typeof pr.emoji === 'string' ? pr.emoji : String(pr.emoji);
          const peerObj: any = pr.peer;
          const userId: number | undefined = peerObj?.id ?? peerObj?.userId;
          if (typeof userId !== 'number') continue;
          const displayName: string | null =
            peerObj?.displayName ||
            peerObj?.firstName ||
            peerObj?.username ||
            peerObj?.title ||
            null;
          out.push({ emoji, userId, displayName, mine: meId !== null && userId === meId });
        }
        offset = result?.next;
        if (!offset || raw.length === 0) break;
      }
      if (!total) total = out.length;
      return { total, reactors: out };
    } catch (e) {
      this.logger.warn(
        `getReactionUsers failed for ${chatId}/${messageId}: ${(e as Error).message}`
      );
      return null;
    }
  }

  /**
   * Download media from a message
   */
  async downloadMedia(chatId: string, messageId: number): Promise<Buffer | null> {
    if (!this.connected) throw new Error('Not connected');
    return withDownloadDeadline(async signal => {
      const client = telegramReadClient(this.client.withParams({ abortSignal: signal }), signal);
      const messages = await client.getMessages(toMtcutePeer(chatId), [messageId]);
      signal.throwIfAborted();
      const msg = messages[0];
      if (!msg || !msg.media) return null;
      const media: any = msg.media;
      if (typeof media.fileId !== 'string') return null;
      const u8 = await client.downloadAsBuffer(media.fileId, { abortSignal: signal });
      return Buffer.from(u8);
    }, mediaDeadlineMs());
  }

  /**
   * DGX-2035: `getPeer` for the two photo routes. After a connector restart the
   * mtcute peer cache is empty and Telegram does not resolve a bare user id
   * without its access_hash, so `getPeer` answers "not found in local cache" and
   * the console shows a broken album (and a dead avatar). The dialog list brings
   * every dialog peer complete — mtcute stores the `users`/`chats` of each
   * response — so on that miss the cache is rebuilt from it and the resolve is
   * retried once. A peer Telegram itself rejects still propagates.
   */
  private async peerForPhotos(client: any, peerId: string): Promise<any> {
    try {
      return await client.getPeer(toMtcutePeer(peerId));
    } catch (e) {
      const key = String(peerId);
      if (!isPeerNotFound(e) || this.peersReindexed.has(key)) throw e;
      this.peersReindexed.add(key);
      this.logger.warn(`peers: rebuilding the input cache from the dialog list for ${peerId}`);
      await this.getDialogs();
      return await client.getPeer(toMtcutePeer(peerId));
    }
  }

  /**
   * Current avatar of a resolved peer (the same candidates peers-photo.v1
   * has always tried). All shapes share the operation's deadline.
   */
  private async downloadPeerAvatar(
    client: any,
    peer: any,
    signal: AbortSignal
  ): Promise<Buffer | null> {
    const photo: any = peer.photo;
    if (!photo) return null;
    const candidates: any[] = [photo.big, photo.small, photo, photo.fileId];
    let shapeError: unknown;
    for (const c of candidates) {
      if (!c) continue;
      signal.throwIfAborted();
      try {
        const u8 = await client.downloadAsBuffer(c, { abortSignal: signal });
        if (u8 && u8.length > 0) return Buffer.from(u8);
      } catch (e) {
        signal.throwIfAborted();
        if (isPhotoPrivacyError(e)) throw new TelegramPhotoPrivacyError(e);
        // Unsupported shapes can still fall back to the next candidate.
        if (!(e instanceof MtArgumentError) && !(e instanceof MtUnsupportedError)) throw e;
        shapeError = e;
      }
    }
    if (shapeError) throw shapeError;
    return null;
  }

  /**
   * Download the profile photo (big size) of a peer (user OR chat).
   * Returns null if the peer has no photo. Throws TelegramPhotoPrivacyError
   * when Telegram refuses it by privacy.
   */
  async downloadPeerPhoto(peerId: string): Promise<Buffer | null> {
    if (!this.connected) throw new Error('Not connected');
    return withDownloadDeadline(async signal => {
      const client = telegramReadClient(this.client.withParams({ abortSignal: signal }), signal);
      const peer: any = await this.peerForPhotos(client, peerId);
      signal.throwIfAborted();
      return this.downloadPeerAvatar(client, peer, signal);
    });
  }

  /**
   * Download up to `limit` profile photos of a USER (mtcute
   * `getProfilePhotos`), most recent first: `out[0]` is the current profile
   * photo. Animated avatars are downloaded through their static JPEG size
   * (the Photo location mtcute builds from `sizes`; the MP4 in `videoSizes`
   * is never requested), so they are audited like any other photo.
   * INFRA-1831: when the album gives no downloadable photo (empty album or a
   * photo shape mtcute rejects), fall back to the current avatar exactly as
   * peers-photo.v1 did — the old route served those members. Chats throw
   * (getProfilePhotos is user-only). Privacy refusals surface as
   * TelegramPhotoPrivacyError so the route can answer 403 instead of 404.
   * Shares the operation's deadline with all downloads, like downloadPeerPhoto.
   */
  async downloadPeerPhotos(peerId: string, limit: number): Promise<Buffer[]> {
    if (!this.connected) throw new Error('Not connected');
    return withDownloadDeadline(async signal => {
      const client = telegramReadClient(this.client.withParams({ abortSignal: signal }), signal);
      // getProfilePhotos needs the peer resolvable (it is not fetched by id):
      // peerForPhotos resolves it (rebuilding the cache on a miss), like downloadPeerPhoto.
      const peer: any = await this.peerForPhotos(client, peerId);
      signal.throwIfAborted();
      let photos: readonly any[] = [];
      try {
        photos = await client.getProfilePhotos(peer, { limit });
      } catch (e) {
        signal.throwIfAborted();
        if (isPhotoPrivacyError(e)) throw new TelegramPhotoPrivacyError(e);
        // An album mtcute cannot even parse still has the current avatar below.
        if (!(e instanceof MtArgumentError) && !(e instanceof MtUnsupportedError)) throw e;
      }
      const out: Buffer[] = [];
      for (const photo of photos) {
        signal.throwIfAborted();
        try {
          const u8 = await client.downloadAsBuffer(photo, { abortSignal: signal });
          if (u8 && u8.length > 0) out.push(Buffer.from(u8));
        } catch (e) {
          signal.throwIfAborted();
          if (isPhotoPrivacyError(e)) throw new TelegramPhotoPrivacyError(e);
          // An unsupported photo shape skips this photo, not the whole list.
          if (!(e instanceof MtArgumentError) && !(e instanceof MtUnsupportedError)) throw e;
        }
      }
      if (out.length === 0) {
        const avatar = await this.downloadPeerAvatar(client, peer, signal);
        if (avatar) out.push(avatar);
      }
      return out;
    });
  }

  /**
   * Resolve a media reference to something mtcute can upload.
   *
   * Fetch remote http(s) URLs connector-side and upload the bytes. Passing a URL
   * straight to InputMedia makes Telegram fetch it from the public internet, which
   * fails for cluster-internal URLs (WEBPAGE_MEDIA_EMPTY). Local paths pass through.
   * `contentType` is the Content-Type the URL served — the fallback mime for
   * documents when the caller declared none.
   */
  private async resolveMedia(filePath: string | Buffer): Promise<{
    source: string | Buffer;
    contentType?: string;
  }> {
    if (typeof filePath === 'string' && /^https?:\/\//i.test(filePath)) {
      const resp = await fetch(filePath);
      if (!resp.ok) throw new Error(`fetch media failed: ${resp.status} ${filePath}`);
      const ct = resp.headers.get('content-type');
      return {
        source: Buffer.from(await resp.arrayBuffer()),
        contentType: ct ? ct.split(';')[0].trim() || undefined : undefined,
      };
    }
    return { source: filePath };
  }

  /**
   * Send a file to a chat
   */
  async sendFile(
    chatId: string,
    filePath: string | Buffer,
    options?: {
      caption?: string;
      voiceNote?: boolean;
      videoNote?: boolean;
      video?: boolean;
      sticker?: boolean;
      fileName?: string;
      mimeType?: string;
      replyTo?: number;
      threadId?: number;
    }
  ): Promise<void> {
    if (!this.connected) throw new Error('Not connected');
    const { source, contentType } = await this.resolveMedia(filePath);
    let media;
    if (options?.sticker) {
      // mtcute: stickers go as documents with the sticker MIME so Telegram renders
      // them inline (.webp / .tgs / .webm).
      media = InputMedia.document(source, {
        fileName: 'sticker.webp',
        fileMime: 'image/webp',
      });
    } else if (options?.voiceNote) {
      media = InputMedia.voice(source, {
        fileName: 'voice.ogg',
        ...(options.caption ? { caption: options.caption } : {}),
      });
    } else if (options?.videoNote) {
      media = InputMedia.video(source, {
        isRound: true,
        ...(options.caption ? { caption: options.caption } : {}),
      });
    } else if (options?.video) {
      media = InputMedia.video(source, {
        ...(options.caption ? { caption: options.caption } : {}),
      });
    } else {
      // Without fileName/fileMime mtcute uploads buffers as "unnamed" with a
      // guessed mime (upload-file.js DEFAULT_FILE_NAME): the declared name and
      // mimeType win, then the URL's last segment and its Content-Type.
      const fileName =
        options?.fileName ||
        (typeof filePath === 'string' ? fileNameFromPath(filePath) : undefined);
      const fileMime = options?.mimeType || contentType;
      media = InputMedia.document(source, {
        ...(fileName ? { fileName } : {}),
        ...(fileMime ? { fileMime } : {}),
        ...(options?.caption ? { caption: options.caption } : {}),
      });
    }
    const effectiveReplyTo = options?.replyTo ?? options?.threadId;
    const sendParams: CommonSendParams | undefined =
      effectiveReplyTo !== undefined ? { replyTo: effectiveReplyTo } : undefined;
    await this.client.sendMedia(toMtcutePeer(chatId), media, sendParams);
  }

  /**
   * Send 2-10 images as one native Telegram album. Telegram assigns the same
   * media_group_id to every returned message, which lets receiving bots recover
   * the ordered reference bundle instead of seeing unrelated documents.
   */
  async sendImageGroup(
    chatId: string,
    attachments: Array<{
      filePath: string | Buffer;
      caption?: string;
    }>,
    options?: { replyTo?: number; threadId?: number }
  ): Promise<number[]> {
    if (!this.connected) throw new Error('Not connected');
    if (attachments.length < 2 || attachments.length > 10) {
      throw new Error('A Telegram image album requires between 2 and 10 attachments');
    }
    const medias = await Promise.all(
      attachments.map(async (item, index) => {
        const { source } = await this.resolveMedia(item.filePath);
        return InputMedia.photo(
          source,
          index === 0 && item.caption ? { caption: item.caption } : undefined
        );
      })
    );
    const effectiveReplyTo = options?.replyTo ?? options?.threadId;
    const sendParams: CommonSendParams | undefined =
      effectiveReplyTo !== undefined ? { replyTo: effectiveReplyTo } : undefined;
    const messages = await this.client.sendMediaGroup(toMtcutePeer(chatId), medias, sendParams);
    return messages.map(message => message.id);
  }

  /**
   * Mark a chat as read. With a forum topicId (the topic's top message id),
   * marks only that topic read: messages.readDiscussion up to the topic's
   * last message (General is the channel's main history) and clears that
   * topic's unread mentions, reactions and poll votes.
   */
  async markAsRead(chatId: string, topicId?: number, upTo?: number): Promise<void> {
    if (!this.connected) throw new Error('Not connected');
    const target = toMtcutePeer(chatId);
    if (topicId === undefined) {
      await this.client.readHistory(target, upTo === undefined ? undefined : { maxId: upTo });
      // MSG-34: reading does not drop a hand-set «unread» mark, and telegram-sync would bring the badge back.
      try {
        const peer = await this.client.resolvePeer(target);
        await this.client.call({
          _: 'messages.markDialogUnread',
          peer: { _: 'inputDialogPeer', peer },
          unread: false,
        });
      } catch (e) {
        this.logger.warn(`markAsRead: unread mark of ${chatId} not cleared: ${String(e)}`);
      }
      return;
    }
    const [topic] = await this.client.getForumTopicsById(target, [topicId]);
    if (!topic) throw new Error(`Forum topic ${topicId} not found`);
    const maxId = Math.min(upTo ?? topic.raw.topMessage, topic.raw.topMessage);
    const peer = await this.client.resolvePeer(target);
    if (topicId === 1) {
      await this.client.readHistory(target, { maxId });
    } else {
      await this.client.call({
        _: 'messages.readDiscussion',
        peer,
        msgId: topicId,
        readMaxId: maxId,
      });
    }
    // MSG-42: a partial read leaves mentions, reactions and votes for when the end is reached.
    if (maxId < topic.raw.topMessage) return;
    if (topic.unreadMentionsCount > 0) {
      await this.client.call({ _: 'messages.readMentions', peer, topMsgId: topicId });
    }
    if (topic.unreadReactionsCount > 0) {
      await this.client.call({ _: 'messages.readReactions', peer, topMsgId: topicId });
    }
    if (topic.unreadPollVotesCount > 0) {
      await this.client.call({ _: 'messages.readPollVotes', peer, topMsgId: topicId });
    }
  }
}
