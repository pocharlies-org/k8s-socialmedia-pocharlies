/**
 * MSG-34: what a chat action writes on the conversation row, so the console shows it (the WhatsApp side is
 * connectors/whatsapp-web/src/chat-state.ts; same columns, mcp-server migrations 012 and 060).
 */
import { getPool } from './db-pool';

export interface TelegramChatState {
  archived: boolean;
  unreadCount: number;
  pinnedAt: string | null;
  muted: boolean;
  muteUntil: string | null;
}

export type TelegramChatAction =
  | 'archive'
  | 'unarchive'
  | 'pin'
  | 'unpin'
  | 'mute'
  | 'unmute'
  | 'markRead'
  | 'markUnread'
  | 'delete';

export const TELEGRAM_CHAT_ACTIONS: readonly TelegramChatAction[] = [
  'archive',
  'unarchive',
  'pin',
  'unpin',
  'mute',
  'unmute',
  'markRead',
  'markUnread',
  'delete',
];

const SETS: Record<TelegramChatAction, string> = {
  archive: 'archived = TRUE',
  unarchive: 'archived = FALSE',
  pin: 'pinned_at = now()',
  unpin: 'pinned_at = NULL',
  mute: 'muted = TRUE, mute_until = $3::timestamptz',
  unmute: 'muted = FALSE, mute_until = NULL',
  markRead: 'unread_count = 0, unread_mentions = 0',
  markUnread: 'unread_count = GREATEST(unread_count, 1)',
  delete: 'chat_deleted_at = now(), pinned_at = NULL, unread_count = 0, unread_mentions = 0',
};

const iso = (value: unknown): string | null =>
  value ? new Date(value as string | Date).toISOString() : null;

/** State after the write; undefined when the account has no such conversation. */
export async function writeTelegramChatState(
  chatId: string,
  action: TelegramChatAction,
  muteUntil: Date | null
): Promise<TelegramChatState | undefined> {
  const params: unknown[] = [
    `telegram:${process.env.CONNECTOR_ACCOUNT || 'personal'}`,
    `tg_${chatId}`,
  ];
  if (action === 'mute') params.push(muteUntil);
  const result = await getPool().query(
    `UPDATE conversations SET ${SETS[action]}, updated_at = now()
      WHERE account_id = $1 AND external_id = $2 AND merged_into IS NULL
      RETURNING archived, unread_count, pinned_at, muted, mute_until`,
    params
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    archived: !!row.archived,
    unreadCount: Number(row.unread_count) || 0,
    pinnedAt: iso(row.pinned_at),
    muted: !!row.muted,
    muteUntil: iso(row.mute_until),
  };
}
