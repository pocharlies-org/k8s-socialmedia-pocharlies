import { connect, NatsConnection, JSONCodec, Subscription, ConnectionOptions } from 'nats';
import { Pool } from 'pg';
import { EmbeddingService } from '../../application/embedding.service';
import { EventType } from '@mcp-socialmedia/shared';
import { accountKey, normalizeAccount } from '../../domain/account';
import { requireAccount } from '../../domain/account-registry';
import { isWhatsAppUpdate } from '../../domain/whatsapp-surface';
import pino from 'pino';
import * as fs from 'fs';

interface MessageReceivedEvent {
  eventType: string;
  conversationId: string;
  // WhatsApp lo trae; Telegram usa telegramMessageId y conversationId es el chat pelado.
  waMessageId?: string;
  telegramMessageId?: string;
  // El conector estampa su cuenta (CONNECTOR_ACCOUNT). Omitted = 'personal'.
  account?: string;
}

/**
 * Telegram: la fila de `messages` la inserta `telegram-sync` al recibir el MISMO
 * evento de NATS (`connectors/telegram-sync/sync/nats_consumer.py`, JetStream durable desde DGX-2202),
 * así que el SELECT del embedding puede llegar antes que el INSERT y el mensaje se
 * perdería para siempre. Se reintenta con estas esperas. WhatsApp no lo necesita:
 * el conector escribe su fila antes de publicar.
 */
export const TELEGRAM_LOOKUP_WAITS_MS = [500, 1500, 4000];

/** `id` de la fila, o null tras agotar los reintentos. */
export async function lookupMessageId(
  query: Pool['query'],
  key: string,
  waitsMs: number[] = [],
  sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))
): Promise<string | null> {
  const remaining = [...waitsMs];
  for (;;) {
    const result = await query(`SELECT id FROM messages WHERE wa_message_id = $1 LIMIT 1`, [key]);
    if (result.rows.length > 0) return String(result.rows[0].id);
    const wait = remaining.shift();
    if (wait === undefined) return null;
    await sleep(wait);
  }
}

export class EmbeddingJob {
  private nc: NatsConnection | null = null;
  private subscriptions: Subscription[] = [];
  private embeddingService: EmbeddingService;
  private logger: pino.Logger;
  private caCertPath?: string;

  constructor(
    private natsUrl: string,
    private dbClient: Pool,
    openaiApiKey: string,
    encryptionKey: string,
    caCertPath?: string
  ) {
    this.caCertPath = caCertPath;
    this.embeddingService = new EmbeddingService(openaiApiKey, dbClient, encryptionKey);
    this.logger = pino({
      transport: {
        target: 'pino-pretty',
        options: { colorize: true },
      },
    });
  }

  async start(): Promise<void> {
    try {
      const options: ConnectionOptions = {
        servers: this.natsUrl,
        user: process.env.NATS_USER,
        pass: process.env.NATS_PASSWORD,
      };

      // Configure TLS if using tls:// protocol and CA cert is provided
      if (this.natsUrl.startsWith('tls://') && this.caCertPath) {
        const ca = fs.readFileSync(this.caCertPath, 'utf-8');
        options.tls = {
          ca: ca,
        };
      }

      this.nc = await connect(options);
      this.logger.info('Embedding job connected to NATS' + (this.caCertPath ? ' with TLS' : ''));

      // Mensajes nuevos de los dos canales. Antes solo WhatsApp, y con el id
      // pelado del evento: las cuentas que van namespaced (professional, leila)
      // y todo Telegram no acertaban nunca la fila, así que se quedaban sin
      // embedding sin decir nada (medido 04-10: 0 de 17.301 mensajes de 7 días).
      const handler = this.onMessage.bind(this);
      for (const subject of [
        `whatsapp.${EventType.MESSAGE_RECEIVED}`,
        `telegram.${EventType.TELEGRAM_MESSAGE_RECEIVED}`,
      ]) {
        this.subscriptions.push(this.nc.subscribe(subject, { callback: handler }));
      }

      this.logger.info('Embedding job started');
    } catch (error) {
      this.logger.error(`Failed to start embedding job: ${error}`);
      throw error;
    }
  }

  /** La clave opaca con la que el mensaje está en `messages` (migración 002):
   * `personal` sin prefijo, las demás cuentas namespaceadas por el `account` que
   * estampa el conector. Telegram se guarda como `tg_<chat>_<mensaje>`. */
  static messageKeyFor(event: MessageReceivedEvent): string {
    const bare = event.telegramMessageId
      ? `tg_${event.conversationId}_${event.telegramMessageId}`
      : event.waMessageId;
    if (!bare) return '';
    const channel = event.telegramMessageId ? 'telegram' : 'whatsapp';
    const scope = requireAccount(channel, normalizeAccount(event.account, channel));
    return accountKey(scope.namespace, bare);
  }

  private async onMessage(err: Error | null, msg: { data: Uint8Array }): Promise<void> {
    if (err) {
      this.logger.error(`Error in embedding job subscription: ${err?.message ?? String(err)}`);
      return;
    }

    try {
      const event = JSONCodec<MessageReceivedEvent>().decode(msg.data);
      await this.handleMessageReceived(event);
    } catch (error) {
      this.logger.error(`Error handling embedding job event: ${error}`);
    }
  }

  /** Resolves provider events within the declared account before embedding. */
  async handleMessageReceived(event: MessageReceivedEvent): Promise<void> {
    const channel = event.telegramMessageId ? 'telegram' : 'whatsapp';
    if (channel === 'whatsapp' && isWhatsAppUpdate(event.conversationId)) return;
    const account = requireAccount(channel, normalizeAccount(event.account, channel)).namespace;
    const key = EmbeddingJob.messageKeyFor(event);
    if (!key) return;
    const remaining = channel === 'telegram' ? [...TELEGRAM_LOOKUP_WAITS_MS] : [];
    for (;;) {
      const result = await this.dbClient.query(
        // Provider message keys are globally unique and account-namespaced.
        // A merge trigger may have moved the row to another conversation ID.
        `SELECT id FROM messages WHERE account = $1 AND platform = '${channel}'
         AND wa_message_id = $2
         AND (is_deleted IS NULL OR is_deleted = false) LIMIT 1`,
        [account, key]
      );
      if (result.rows.length) {
        await this.embeddingService.processMessage(String(result.rows[0].id));
        return;
      }
      const wait = remaining.shift();
      if (wait === undefined) break;
      await new Promise(resolve => setTimeout(resolve, wait));
    }
    this.logger.warn(`Embedding job: no message found for provider key ${key}`);
  }

  async stop(): Promise<void> {
    for (const sub of this.subscriptions) {
      await sub.drain();
    }
    this.subscriptions = [];

    if (this.nc) {
      await this.nc.close();
      this.nc = null;
      this.logger.info('Embedding job stopped');
    }
  }
}
