import { NatsConnection, StringCodec, ConnectionOptions } from 'nats';
import { connectNats as connect } from '@mcp-socialmedia/shared';
import pino from 'pino';
import type { StoredKeyboard } from '../message-keyboard';

export interface TelegramMessageReceivedEvent {
  eventType: 'TelegramMessageReceived';
  // Which Telegram account (connector instance) emitted this event, from
  // CONNECTOR_ACCOUNT ('personal' | 'professional'). Both connectors publish to
  // the SAME subject `telegram.MessageReceived`, so consumers that must attribute
  // an account (e.g. the session-less telegram-sync) filter on this field.
  // Backward-compatible: existing consumers ignore it.
  account: string;
  conversationId: string;
  telegramMessageId: string;
  telegramTimestamp: string;
  senderTelegramId: string;
  senderUsername?: string;
  senderFirstName?: string;
  content: string;
  messageType: string;
  attachments?: Array<{
    type: string;
    fileId: string;
    fileName?: string;
    mimeType?: string;
    size?: number;
  }>;
  isForwarded: boolean;
  replyToMessageId?: string;
  topicId?: string;
  isOutbound: boolean;
  chatType: string;
  chatTitle?: string;
  /** Card of a CONTACT message; see TelegramMessage.contact. */
  contact?: {
    displayName: string;
    contacts: Array<{ displayName: string; phones: string[]; waids: string[] }>;
  };
  /** Poll definition for a POLL message; see TelegramMessage.poll. */
  poll?: { question: string; options: string[]; multiple: boolean };
  /** Inline keyboard in storage shape (DGX-2452); absent when there is none. */
  inlineKeyboard?: StoredKeyboard;
}

/**
 * An inline keyboard changed on a bot message (DGX-2452): Telegram dispatched
 * an edit that added, swapped or removed the buttons, possibly without
 * changing the text (which MessageEdited skips by dedup). Full snapshot:
 * `inlineKeyboard` [] means the keyboard was removed.
 */
// CONTRACT: nats.telegram-connector.message-keyboard-changed.v1
export const TELEGRAM_MESSAGE_KEYBOARD_CHANGED_SUBJECT = 'telegram.MessageKeyboardChanged';

export interface TelegramMessageKeyboardChangedEvent {
  eventType: 'TelegramMessageKeyboardChanged';
  /** CONNECTOR_ACCOUNT of the emitting connector, the same filter as MessageReceived. */
  account: string;
  conversationId: string;
  telegramMessageId: string;
  inlineKeyboard: StoredKeyboard;
  /** ISO-8601; Telegram's edit date. */
  editDate: string;
  isOutbound: boolean;
}

/** A keyboard edit (TelegramKeyboardChange) stamped with the account. */
export function toMessageKeyboardChangedEvent(
  account: string,
  change: {
    conversationId: string;
    telegramMessageId: string;
    inlineKeyboard: StoredKeyboard;
    editDate: Date;
    isOutbound: boolean;
  }
): TelegramMessageKeyboardChangedEvent {
  return {
    eventType: 'TelegramMessageKeyboardChanged',
    account,
    conversationId: change.conversationId,
    telegramMessageId: change.telegramMessageId,
    inlineKeyboard: change.inlineKeyboard,
    editDate: change.editDate.toISOString(),
    isOutbound: change.isOutbound,
  };
}

/**
 * A text edit of a stored message (ours through POST /messages/edit, or one
 * Telegram dispatched: a contact's, our phone's). telegram-sync is the writer:
 * content = new text, is_edited = true, the replaced text appended to
 * metadata.edit_history, metadata.edited_at — the WhatsApp representation.
 */
// CONTRACT: nats.telegram-connector.message-edited.v1
export const TELEGRAM_MESSAGE_EDITED_SUBJECT = 'telegram.MessageEdited';

export interface TelegramMessageEditedEvent {
  eventType: 'TelegramMessageEdited';
  /** CONNECTOR_ACCOUNT of the emitting connector, the same filter as MessageReceived. */
  account: string;
  conversationId: string;
  telegramMessageId: string;
  /** The new text. */
  content: string;
  /** ISO-8601; Telegram's edit date (now for an unchanged-date answer). */
  editedAt: string;
  /** 'connector' = our HTTP edit, 'telegram' = dispatched by Telegram. */
  source: 'connector' | 'telegram';
  /** Who asked for a connector edit (dgx-messages user, MCP caller); never auth. */
  actor?: string;
  isOutbound: boolean;
}

/** An edit (TelegramMessageEdit of telegram-client.ts) stamped with the account. */
export function toMessageEditedEvent(
  account: string,
  edit: {
    conversationId: string;
    telegramMessageId: string;
    content: string;
    editedAt: Date;
    isOutbound: boolean;
    source: 'connector' | 'telegram';
    actor?: string;
  }
): TelegramMessageEditedEvent {
  return {
    eventType: 'TelegramMessageEdited',
    account,
    conversationId: edit.conversationId,
    telegramMessageId: edit.telegramMessageId,
    content: edit.content,
    editedAt: edit.editedAt.toISOString(),
    source: edit.source,
    ...(edit.actor ? { actor: edit.actor } : {}),
    isOutbound: edit.isOutbound,
  };
}

export interface TelegramChatUpdatedEvent {
  eventType: 'TelegramChatUpdated';
  telegramChatId: string;
  updateType: 'NAME_CHANGED' | 'MEMBER_JOINED' | 'MEMBER_LEFT';
  metadata: Record<string, unknown>;
}

export interface TelegramMessageDeletedEvent {
  eventType: 'TelegramMessageDeleted';
  account: string;
  /** Marked channel/supergroup id; null = private chat or basic group. */
  channelId: number | null;
  messageIds: number[];
}

export class TelegramEventPublisher {
  private nc: NatsConnection | null = null;
  private natsUrl: string;
  private caCertPath?: string;
  private sc = StringCodec();
  private logger: pino.Logger;
  // INFRA-291 (P4): reconnect loop mirroring the whatsapp-web publisher
  // (connectors/whatsapp-web/src/events/publisher.ts). Before this, a failed
  // initial connect() re-threw and main.ts died with it — a pod starting while
  // NATS was down CrashLooped instead of re-attaching. Now connect() never
  // throws: it logs, marks itself disconnected and retries with backoff.
  private connected = false;
  private connecting = false;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private readonly reconnectBaseMs = parseInt(process.env.NATS_RECONNECT_BASE_MS || '2000', 10);
  private readonly reconnectMaxMs = parseInt(process.env.NATS_RECONNECT_MAX_MS || '30000', 10);

  constructor(natsUrl: string, caCertPath?: string, logger?: pino.Logger) {
    this.natsUrl = natsUrl;
    this.caCertPath = caCertPath;
    this.logger =
      logger ??
      pino({
        transport: {
          target: 'pino-pretty',
          options: { colorize: true },
        },
      });
  }

  /**
   * Connect to NATS server. Never throws: a failed attempt logs a warning and
   * schedules a backoff retry, so the connector keeps running while NATS is
   * unreachable and attaches as soon as it comes back.
   */
  async connect(): Promise<void> {
    if (this.connecting || this.connected) return;
    this.connecting = true;
    this.stopped = false;
    try {
      const options: ConnectionOptions = {
        servers: this.natsUrl,
        maxReconnectAttempts: -1,
        reconnectTimeWait: this.reconnectBaseMs,
        timeout: 2000,
      };

      if (this.caCertPath && this.natsUrl.startsWith('tls://')) {
        options.tls = {
          caFile: this.caCertPath,
        };
      }

      this.nc = await connect(options);
      this.connected = true;
      this.reconnectAttempts = 0;
      this.logger.info(`Connected to NATS at ${this.natsUrl}`);
      void this.watchClosed(this.nc);
    } catch (error) {
      this.logger.warn(`NATS unavailable, running without event publishing: ${String(error)}`);
      this.connected = false;
      // Clear the in-flight guard BEFORE scheduling: scheduleReconnect()
      // no-ops while `connecting` is true and `finally` runs only after this
      // catch — leaving the guard set here would silently cancel the retry
      // (the exact regression fixed in whatsapp-web on 2026-07-02).
      this.connecting = false;
      this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  /**
   * Real NATS state, for the connector's health/readiness surface
   * (INFRA-291 criterion B).
   */
  isConnected(): boolean {
    return this.connected;
  }

  /**
   * Publish a message received event. No-ops with a warning while NATS is
   * down: dropping the event must be visible in logs but never crash the
   * message handler in main.ts.
   */
  publishMessageReceived(event: TelegramMessageReceivedEvent): void {
    if (!this.nc || !this.connected) {
      this.logger.warn('NATS not connected, skipping message event');
      return;
    }

    try {
      const subject = 'telegram.MessageReceived';
      this.nc.publish(subject, this.sc.encode(JSON.stringify(event)));
      this.logger.debug(`Published event to ${subject}`);
    } catch (error) {
      this.logger.error(`Failed to publish message: ${String(error)}`);
      this.markDisconnected();
    }
  }

  publishMessagesDeleted(event: TelegramMessageDeletedEvent): void {
    if (!this.nc || !this.connected) {
      this.logger.warn(`NATS not connected, lost delete event: ${JSON.stringify(event)}`);
      return;
    }

    try {
      // CONTRACT: nats.telegram.message-deleted.v1
      this.nc.publish('telegram.MessageDeleted', this.sc.encode(JSON.stringify(event)));
    } catch (error) {
      this.logger.error(`Failed to publish delete event: ${String(error)}`);
      this.markDisconnected();
    }
  }

  /**
   * Publish a message edited event (same no-op-while-down contract). Returns
   * whether it was handed to NATS: the edit route reports it as `published`.
   */
  publishMessageEdited(event: TelegramMessageEditedEvent): boolean {
    if (!this.nc || !this.connected) {
      this.logger.warn(
        `NATS not connected, skipping message edited event for ${event.conversationId}/${event.telegramMessageId}`
      );
      return false;
    }

    try {
      this.nc.publish(TELEGRAM_MESSAGE_EDITED_SUBJECT, this.sc.encode(JSON.stringify(event)));
      this.logger.debug(`Published event to ${TELEGRAM_MESSAGE_EDITED_SUBJECT}`);
      return true;
    } catch (error) {
      this.logger.error(`Failed to publish message edited: ${String(error)}`);
      this.markDisconnected();
      return false;
    }
  }

  /**
   * Publish a keyboard changed event (same no-op-while-down contract). Returns
   * whether it was handed to NATS.
   */
  publishMessageKeyboardChanged(event: TelegramMessageKeyboardChangedEvent): boolean {
    if (!this.nc || !this.connected) {
      this.logger.warn(
        `NATS not connected, skipping message keyboard changed event for ${event.conversationId}/${event.telegramMessageId}`
      );
      return false;
    }

    try {
      this.nc.publish(
        TELEGRAM_MESSAGE_KEYBOARD_CHANGED_SUBJECT,
        this.sc.encode(JSON.stringify(event))
      );
      this.logger.debug(`Published event to ${TELEGRAM_MESSAGE_KEYBOARD_CHANGED_SUBJECT}`);
      return true;
    } catch (error) {
      this.logger.error(`Failed to publish message keyboard changed: ${String(error)}`);
      this.markDisconnected();
      return false;
    }
  }

  /**
   * Publish a chat updated event (same no-op-while-down contract as above).
   */
  publishChatUpdated(event: TelegramChatUpdatedEvent): void {
    if (!this.nc || !this.connected) {
      this.logger.warn('NATS not connected, skipping chat update event');
      return;
    }

    try {
      const subject = 'telegram.ChatUpdated';
      this.nc.publish(subject, this.sc.encode(JSON.stringify(event)));
      this.logger.debug(`Published event to ${subject}`);
    } catch (error) {
      this.logger.error(`Failed to publish chat update: ${String(error)}`);
      this.markDisconnected();
    }
  }

  /**
   * Stop reconnecting and close the connection.
   */
  async disconnect(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.nc) {
      await this.nc.close();
      this.nc = null;
      this.logger.info('Disconnected from NATS');
    }
    this.connected = false;
  }

  private markDisconnected(): void {
    if (!this.connected && this.reconnectTimer) return;
    this.connected = false;
    this.nc = null;
    this.scheduleReconnect();
  }

  private async watchClosed(nc: NatsConnection): Promise<void> {
    const err = await nc.closed();
    if (this.nc !== nc) return;
    this.connected = false;
    this.nc = null;
    if (err) {
      this.logger.warn(`NATS connection closed: ${String(err)}`);
    } else {
      this.logger.info('NATS connection closed');
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer || this.connecting) return;
    const delayMs = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * Math.max(1, 2 ** this.reconnectAttempts)
    );
    this.reconnectAttempts += 1;
    this.logger.warn(`Scheduling NATS reconnect in ${delayMs}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
    (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }
}
