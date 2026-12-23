/**
 * Inline keyboards of bot messages (DGX-2452).
 *
 * The connector already extracts the buttons a Telegram message carries
 * (`inlineButtons`, used by the MCP tool social_click_interaction). This
 * module turns that into the stored/event shape the console renders:
 *
 *   [[{type: 'callback', text, dataB64},
 *     {type: 'url', text, url}],
 *    [{type: 'unsupported', kind, text}]]
 *
 * - Rows keep Telegram's order and grouping.
 * - `type` is a closed set decided by the MTProto button class, never by the
 *   presence of a URL (the login button also carries one): callback, url, or
 *   unsupported.
 * - A callback that asks for the account password (2FA SRP) is unsupported.
 * - Only the exact bytes (`dataB64`) are kept; the decoded text is never
 *   stored (binary payloads can hold NUL bytes, which jsonb rejects).
 * - Callbacks without callback data are unsupported.
 * - URL buttons keep their raw URL; the console only opens http(s) links.
 */
export interface StoredKeyboardButton {
  type: 'callback' | 'url' | 'unsupported';
  text: string;
  dataB64?: string;
  url?: string;
  kind?: string;
}

export type StoredKeyboard = StoredKeyboardButton[][];

/** Structural slice of telegram-client's InlineKeyboardButton (no import cycle). */
export interface RawInlineButton {
  text: string;
  type: string;
  data?: string;
  dataB64?: string;
  url?: string;
  requiresPassword?: boolean;
}

export function inlineKeyboardForStorage(
  rows: RawInlineButton[][] | undefined | null
): StoredKeyboard {
  if (!Array.isArray(rows)) return [];
  const out: StoredKeyboard = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const buttons: StoredKeyboardButton[] = [];
    for (const b of row) {
      if (!b || typeof b.text !== 'string') continue;
      const kind = String(b.type || 'unknown');
      if (kind === 'callback') {
        if (b.requiresPassword) {
          buttons.push({ type: 'unsupported', kind: 'callback_password', text: b.text });
        } else if (typeof b.dataB64 === 'string' && b.dataB64.length > 0) {
          buttons.push({ type: 'callback', text: b.text, dataB64: b.dataB64 });
        } else {
          buttons.push({ type: 'unsupported', kind: 'callback_no_data', text: b.text });
        }
      } else if (kind === 'url' && typeof b.url === 'string' && b.url.length > 0) {
        buttons.push({ type: 'url', text: b.text, url: b.url });
      } else {
        buttons.push({ type: 'unsupported', kind, text: b.text });
      }
    }
    if (buttons.length > 0) out.push(buttons);
  }
  return out;
}

/** The slice of an mtcute Message an inbound keyboard edit needs (structural). */
export interface KeyboardEditableMessage {
  id: number;
  chat: { id: number | string };
  editDate: Date | null;
  /** Raw reply markup (mtcute InlineKeyboardMarkup when the message has buttons). */
  markup?: unknown;
  sender?: { type?: string; isBot?: boolean } | null;
  viaBot?: unknown;
  isOutgoing?: boolean;
  forward?: unknown;
}

/** A bot (or a message sent via a bot) may change or remove its inline keyboard. */
export function isBotAuthored(
  message: Pick<KeyboardEditableMessage, 'sender' | 'viaBot'>
): boolean {
  if (message.viaBot) return true;
  const sender = message.sender;
  return !!(sender && sender.type === 'user' && sender.isBot);
}

/** Extract inline keyboard rows from a message's reply markup (structural slice). */
export function rawInlineButtonsOf(markup: unknown): RawInlineButton[][] | undefined {
  const rows = markup as { type?: string; buttons?: unknown[][] } | null;
  if (!rows || rows.type !== 'inline' || !Array.isArray(rows.buttons)) return undefined;
  const out: RawInlineButton[][] = [];
  for (const row of rows.buttons) {
    if (!Array.isArray(row)) continue;
    const buttons: RawInlineButton[] = [];
    for (const raw of row) {
      const btn = raw as {
        _?: string;
        text?: string;
        data?: Uint8Array;
        url?: string;
        web_app?: { url?: string };
        requiresPassword?: boolean;
      };
      if (!btn || typeof btn.text !== 'string') continue;
      const button: RawInlineButton = {
        text: btn.text,
        type: (btn._ || '').replace(/^keyboardButton/, '').toLowerCase() || 'unknown',
      };
      if (btn.data && btn.data.length > 0) {
        const bytes = Buffer.from(btn.data);
        button.dataB64 = bytes.toString('base64');
        const asText = bytes.toString('utf8');
        if (Buffer.from(asText, 'utf8').equals(bytes)) button.data = asText;
      }
      if (btn.requiresPassword === true) button.requiresPassword = true;
      const url = btn.url || btn.web_app?.url;
      if (typeof url === 'string') button.url = url;
      buttons.push(button);
    }
    if (buttons.length > 0) out.push(buttons);
  }
  return out.length > 0 ? out : undefined;
}
