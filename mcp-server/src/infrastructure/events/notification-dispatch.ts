/**
 * DGX-1999 (Dani 29-11): notificaciones iOS por chat. Consume los eventos de mensaje recibido que
 * YA publican los conectores (NATS `whatsapp.MessageReceived`, `telegram.MessageReceived`,
 * `instagram.{cuenta}.{tipo}.received`) y, para los chats con política `instant` en
 * `notification_policies`, manda un banner normal al iPhone (dgx.app.alertas.v1, nivel normal —
 * nunca la alarma urgente). `silent` y chats sin fila: no hacen nada; `digest` lo consume el
 * CronJob `notification-digest`.
 *
 * Sin la fila de política no hay ninguna lectura de alertas: el sistema está apagado por defecto.
 * Sin `ALERTAS_HMAC_NOTIFICACIONES` el dispatcher no arranca (log claro, el resto del pod sigue).
 *
 * DGX-2150: el silenciado que trae la red social (Telegram/WhatsApp) manda sobre la política —
 * ver chat-mute.ts. Las urgentes (`nivel=urgente`, pago-alerta) no pasan por aquí: alertas-client
 * fija siempre `nivel: 'normal'`.
 */
import { NatsConnection, Subscription, ConnectionOptions } from 'nats';
import { connectNats as connect } from '@mcp-socialmedia/shared';
import { Pool } from 'pg';
import * as fs from 'fs';
import pino from 'pino';
import { enviarAlertaNormal, alertasConfigurado } from '../alertas-client';
import { accountKey } from '../../domain/account';
import { chatSilenciadoEnLaRed } from '../chat-mute';

const ORIGEN = 'socialmedia-notificaciones';

export interface InboundChatMessage {
  chatId: string; // el conversationId DE LA BD (el que da social_list_conversations y consulta el digest),
  // no el crudo del evento: los conectores publican ids sin namespace ni prefijo de canal.
  senderName: string;
  text: string;
}

/** El mensaje que hay que notificar, o null (salientes propios, eventos que no son un mensaje). */
export function parseMensajeEntrante(subject: string, data: Uint8Array): InboundChatMessage | null {
  let event: any;
  try {
    event = JSON.parse(Buffer.from(data).toString('utf-8'));
  } catch {
    return null;
  }
  const text =
    typeof event.content === 'string'
      ? event.content
      : typeof event.text === 'string'
        ? event.text
        : '';
  if (!text || typeof event.conversationId !== 'string' || !event.conversationId) return null;
  if (subject === 'whatsapp.MessageReceived') {
    if (event.fromMe) return null; // nuestro propio móvil/operador: no nos avisamos a nosotros mismos
    if (event.offline) return null; // INFRA-1947: recuperado tras un corte; solo despierta la mesa
    return {
      // El conector publica el jid pelado; la BD lo guarda namespaced por cuenta (migración 002).
      chatId: accountKey(event.account || 'personal', event.conversationId),
      senderName: event.pushName || event.senderWaId || '?',
      text,
    };
  }
  if (subject === 'telegram.MessageReceived') {
    if (event.isOutbound) return null;
    return {
      // telegram-sync escribe `tg_<id>` (y `professional:tg_<id>`): el evento lleva el id crudo.
      chatId: accountKey(event.account || 'personal', `tg_${event.conversationId}`),
      senderName: event.senderFirstName || event.senderUsername || event.senderTelegramId || '?',
      text,
    };
  }
  if (subject.startsWith('instagram.') && subject.endsWith('.received')) {
    return {
      // instagram-ingestion.service.ts es la dueña de esta forma: ig_<cuenta>_thread_<id>.
      chatId: `ig_${event.account || subject.split('.')[1]}_thread_${event.conversationId}`,
      senderName: event.senderUsername || event.senderId || '?',
      text,
    };
  }
  return null;
}

interface Ventana {
  timer: NodeJS.Timeout;
  count: number;
  lastSender: string;
  lastText: string;
}

export class NotificationDispatcher {
  private nc: NatsConnection | null = null;
  private subs: Subscription[] = [];
  private windows = new Map<string, Ventana>();
  private logger = pino({ name: 'notification-dispatch' });

  constructor(
    private pool: Pool,
    private natsUrl: string,
    private caCertPath?: string
  ) {}

  async start(): Promise<void> {
    if (!alertasConfigurado()) {
      this.logger.warn(
        'ALERTAS_HMAC_NOTIFICACIONES sin montar: dispatch de notificaciones desactivado'
      );
      return;
    }
    const options: ConnectionOptions = { servers: this.natsUrl };
    if (this.natsUrl.startsWith('tls://') && this.caCertPath) {
      options.tls = { ca: fs.readFileSync(this.caCertPath, 'utf-8') };
    }
    this.nc = await connect(options);
    for (const subject of [
      'whatsapp.MessageReceived',
      'telegram.MessageReceived',
      'instagram.*.*.received',
    ]) {
      const sub = this.nc.subscribe(subject, {
        callback: (err, msg) => {
          if (err) {
            this.logger.error(`NATS ${subject}: ${err.message}`);
            return;
          }
          this.handle(msg.subject, msg.data).catch(e => this.logger.error(`dispatch: ${e}`));
        },
      });
      this.subs.push(sub);
    }
    this.logger.info('dispatch de notificaciones de chats activo');
  }

  async stop(): Promise<void> {
    for (const w of this.windows.values()) clearTimeout(w.timer);
    this.windows.clear();
    for (const s of this.subs) s.unsubscribe();
    this.subs = [];
    if (this.nc) await this.nc.drain().catch(() => this.nc?.close());
    this.nc = null;
  }

  private async handle(subject: string, data: Uint8Array): Promise<void> {
    const msg = parseMensajeEntrante(subject, data);
    if (!msg) return;
    const { rows } = await this.pool.query(
      'SELECT mode, coalesce_s FROM notification_policies WHERE chat_id = $1',
      [msg.chatId]
    );
    if (rows.length === 0 || rows[0].mode !== 'instant') {
      // DGX-2151: la decisión queda en el log (sin fila = heredada; digest = el cron).
      const politica = rows.length === 0 ? 'sin política (heredada)' : `política ${rows[0].mode}`;
      this.logger.info(`sin aviso (${chatSafe(msg.chatId)}): ${politica}`);
      return;
    }
    // DGX-2150: el silenciado de la red manda sobre la política — un chat
    // silenciado en Telegram/WhatsApp no avisa aunque su fila diga `instant`.
    if (await chatSilenciadoEnLaRed(msg.chatId, this.pool, { logger: this.logger })) {
      this.logger.info(`silenciado en la red (${chatSafe(msg.chatId)}): sin aviso`);
      return;
    }
    const titulo = await this.tituloDelChat(msg.chatId);
    const coalesceS = Number(rows[0].coalesce_s) || 0;
    if (coalesceS <= 0) {
      await this.enviar(titulo, `${msg.senderName}: ${msg.text}`);
      return;
    }
    const abierta = this.windows.get(msg.chatId);
    if (abierta) {
      abierta.count += 1;
      abierta.lastSender = msg.senderName;
      abierta.lastText = msg.text;
      return;
    }
    await this.enviar(titulo, `${msg.senderName}: ${msg.text}`);
    const ventana: Ventana = {
      timer: undefined as unknown as NodeJS.Timeout,
      count: 1,
      lastSender: msg.senderName,
      lastText: msg.text,
    };
    ventana.timer = setTimeout(() => {
      this.windows.delete(msg.chatId);
      if (ventana.count > 1) {
        this.enviar(
          titulo,
          `${ventana.count} mensajes más · último: ${ventana.lastSender}: ${ventana.lastText}`
        ).catch(e => this.logger.error(`coalescencia: ${e}`));
      }
    }, coalesceS * 1000);
    this.windows.set(msg.chatId, ventana);
  }

  private async tituloDelChat(chatId: string): Promise<string> {
    try {
      const { rows } = await this.pool.query(
        "SELECT COALESCE(NULLIF(name, ''), $1) AS name FROM conversations WHERE external_id = $1",
        [chatId]
      );
      return rows[0]?.name ?? chatId;
    } catch {
      return chatId;
    }
  }

  private async enviar(titulo: string, mensaje: string): Promise<void> {
    // DGX-2144: el aviso de mensajes nuevos es de Messages+ (destino=messages); la urgente de pago sigue a la app DGX.
    const res = await enviarAlertaNormal({ titulo, mensaje, origen: ORIGEN, destino: 'messages' });
    if (!res.ok) {
      // shortcut: un 429 de ritmo/presupuesto se pierde (NATS core es at-most-once); si la
      // pérdida de avisos molesta, encolar en Postgres y reintentar con backoff.
      this.logger.warn(`alerta ${res.status} no entregada (${chatSafe(titulo)}): ${res.detalle}`);
    } else {
      this.logger.info(
        `aviso entregado a Messages+ (destino=messages, ${res.status}): ${chatSafe(titulo)}`
      );
    }
  }
}

function chatSafe(titulo: string): string {
  return titulo.slice(0, 40);
}
