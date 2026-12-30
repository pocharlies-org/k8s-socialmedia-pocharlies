import { stripAccount } from './account';

/** INFRA-2374: numeric Telegram ids the MCP neither reads nor writes (BotFather). */
export function hiddenTelegramChatIds(): Set<string> {
  const ids = new Set<string>();
  for (const item of (process.env.SOCIAL_HIDDEN_TELEGRAM_CHAT_IDS || '').split(',')) {
    const raw = item.trim();
    if (!/^-?\d+$/.test(raw)) continue;
    ids.add(BigInt(raw).toString());
  }
  return ids;
}

/** Numeric Telegram chat id of a reference ('tg_93372553', 'professional:tg_93372553', '-100123_9068'). */
export function telegramNumericChatId(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  let id = stripAccount(String(value).trim()).id;
  if (id.startsWith('personal:')) id = id.slice('personal:'.length);
  if (id.startsWith('tg_')) id = id.slice(3);
  const match = id.match(/^(-?\d+)(?:_\d+)?$/);
  return match ? BigInt(match[1]).toString() : undefined;
}

/** A Telegram chat reference (numeric, tg_<id>, account-prefixed) is hidden. */
export function isHiddenTelegramRef(
  ref: unknown,
  hidden: Set<string> = hiddenTelegramChatIds()
): boolean {
  if (!hidden.size) return false;
  const numeric = telegramNumericChatId(ref);
  return numeric !== undefined && hidden.has(numeric);
}

/** A stored conversation id (tg_<id> or <account>:tg_<id>) is a hidden Telegram chat. */
export function isHiddenTelegramConversationId(
  conversationId: unknown,
  hidden: Set<string> = hiddenTelegramChatIds()
): boolean {
  if (!hidden.size) return false;
  const id = stripAccount(String(conversationId ?? '')).id;
  if (!id.startsWith('tg_')) return false;
  return isHiddenTelegramRef(id, hidden);
}
