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
import { isHiddenTelegramConversationId } from '../../domain/telegram-hidden';
import { chatSilenciadoEnLaRed } from '../chat-mute';
import { chatRestringidoParaAvisos } from '../chat-restricted';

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
  restringido: boolean;
}

interface Aviso {
  chatId: string;
  titulo: string;
  count: number; // 0 = `mensaje` ya compuesto (ventana de coalescencia); >0 = se agrupa en cola
  ultimo: string; // "remitente: texto" del último mensaje agrupado
  mensaje: string;
  restringido: boolean;
  listo: Array<() => void>;
}

/** DGX-2373: un 429 del difusor (6/min global o 30/h por clase) se reintenta al cambiar el minuto; el aviso espera su turno. */
export function esperaTras429(ahora: number = Date.now()): number {
  return 60_000 - (ahora % 60_000) + 1_000;
}

export class NotificationDispatcher {
  private nc: NatsConnection | null = null;
  private subs: Subscription[] = [];
  private windows = new Map<string, Ventana>();
  private cola: Aviso[] = [];
  private bombeando = false;
  private parado = false;
  private espera: { timer: NodeJS.Timeout; resolver: () => void } | null = null;
  private logger = pino({ name: 'notification-dispatch' });

  constructor(
    private pool: Pool,
    private natsUrl: string,
    private caCertPath?: string,
    private espera429Ms: (ahora: number) => number = esperaTras429
  ) {}

  async start(): Promise<void> {
    this.parado = false;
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
    this.parado = true;
    this.espera?.resolver();
    for (const a of this.cola) this.terminar(a);
    this.cola = [];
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
    // INFRA-2374: hidden Telegram chats (BotFather) never trigger a banner.
    if (isHiddenTelegramConversationId(msg.chatId)) {
      this.logger.info(`chat oculto (${chatSafe(msg.chatId)}): sin aviso`);
      return;
    }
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
    // MSG-65: un chat restringido (en algún dispositivo) avisa sin nombre ni texto.
    const restringido = await chatRestringidoParaAvisos(msg.chatId, this.pool, this.logger);
    if (restringido) {
      this.logger.info(`chat restringido (${chatSafe(msg.chatId)}): aviso sin nombre ni texto`);
    }
    const titulo = restringido ? 'Mensaje nuevo' : await this.tituloDelChat(msg.chatId);
    const coalesceS = Number(rows[0].coalesce_s) || 0;
    if (coalesceS <= 0) {
      await this.enviar(msg.chatId, titulo, msg.senderName, msg.text, restringido);
      return;
    }
    const abierta = this.windows.get(msg.chatId);
    if (abierta) {
      abierta.count += 1;
      abierta.restringido = abierta.restringido || restringido;
      if (!restringido) {
        abierta.lastSender = msg.senderName;
        abierta.lastText = msg.text;
      }
      return;
    }
    await this.enviar(msg.chatId, titulo, msg.senderName, msg.text, restringido);
    const ventana: Ventana = {
      timer: undefined as unknown as NodeJS.Timeout,
      count: 1,
      lastSender: msg.senderName,
      lastText: msg.text,
      restringido,
    };
    ventana.timer = setTimeout(() => {
      this.windows.delete(msg.chatId);
      if (ventana.count > 1) {
        this.encolar(
          msg.chatId,
          ventana.restringido ? 'Mensaje nuevo' : titulo,
          0,
          '',
          ventana.restringido
            ? `${ventana.count} mensajes más`
            : `${ventana.count} mensajes más · último: ${ventana.lastSender}: ${ventana.lastText}`,
          ventana.restringido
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

  private enviar(
    chatId: string,
    titulo: string,
    senderName: string,
    text: string,
    restringido = false
  ): Promise<void> {
    return this.encolar(
      chatId,
      titulo,
      1,
      restringido ? '' : `${senderName}: ${text}`,
      '',
      restringido
    );
  }

  private encolar(
    chatId: string,
    titulo: string,
    count: number,
    ultimo: string,
    mensaje = '',
    restringido = false
  ): Promise<void> {
    return new Promise(resolve => {
      const abierto =
        count > 0 ? this.cola.find(a => a.chatId === chatId && a.count > 0) : undefined;
      if (abierto) {
        abierto.count += count;
        abierto.ultimo = ultimo;
        abierto.restringido = abierto.restringido || restringido;
        // MSG-65: si el aviso encolado pasa a estar restringido, ni el título ni el cuerpo
        // pueden conservar el nombre real del chat ni el texto del último mensaje.
        if (abierto.restringido) {
          abierto.titulo = 'Mensaje nuevo';
          abierto.mensaje = '';
          abierto.ultimo = '';
        }
        abierto.listo.push(resolve);
      } else {
        this.cola.push({ chatId, titulo, count, ultimo, mensaje, restringido, listo: [resolve] });
      }
      void this.bombear();
    });
  }

  // shortcut: la cola vive en memoria del proceso y NATS core es at-most-once; un reinicio pierde lo pendiente, si molesta persistir en Postgres.
  private async bombear(): Promise<void> {
    if (this.bombeando || this.parado) return;
    this.bombeando = true;
    try {
      while (!this.parado && this.cola.length > 0) {
        const aviso = this.cola.shift() as Aviso;
        const mensaje =
          aviso.mensaje ||
          (aviso.restringido
            ? aviso.count === 1
              ? 'Tienes un mensaje nuevo'
              : `${aviso.count} mensajes nuevos`
            : aviso.count === 1
              ? aviso.ultimo
              : `${aviso.count} mensajes nuevos · último: ${aviso.ultimo}`);
        // DGX-2144: el aviso de mensajes nuevos es de Messages+ (destino=messages); la urgente de pago sigue a la app DGX.
        const res = await enviarAlertaNormal({
          titulo: aviso.titulo,
          mensaje,
          origen: ORIGEN,
          destino: 'messages',
        });
        if (res.ok) {
          this.logger.info(
            `aviso entregado a Messages+ (destino=messages, ${res.status}): ${chatSafe(aviso.titulo)}` +
              (aviso.count > 1 ? ` (${aviso.count} mensajes)` : '')
          );
          this.terminar(aviso);
        } else if (res.status === 429) {
          // DGX-2373: el aviso espera su turno y se reintenta al cambiar el minuto (no se pierde).
          if (this.parado) {
            this.terminar(aviso);
            break;
          }
          this.cola.unshift(aviso);
          const ms = this.espera429Ms(Date.now());
          this.logger.warn(
            `alerta 429 en espera (${chatSafe(aviso.titulo)}): reintento en ${Math.ceil(ms / 1000)} s: ${res.detalle}`
          );
          await this.esperar(ms);
        } else {
          this.logger.warn(
            `alerta ${res.status} no entregada (${chatSafe(aviso.titulo)}): ${res.detalle}`
          );
          this.terminar(aviso);
        }
      }
    } finally {
      this.bombeando = false;
    }
  }

  private esperar(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.espera = null;
        resolve();
      }, ms);
      this.espera = {
        timer,
        resolver: () => {
          clearTimeout(timer);
          this.espera = null;
          resolve();
        },
      };
    });
  }

  private terminar(aviso: Aviso): void {
    for (const resolver of aviso.listo.splice(0)) resolver();
  }
}

function chatSafe(titulo: string): string {
  return titulo.slice(0, 40);
}
