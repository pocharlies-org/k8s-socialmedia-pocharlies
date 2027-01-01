/**
 * DGX-1999 (Dani 29-11): resumen diario de los chats con política `digest`.
 *
 * CronJob diario (k8s/base/manifest.yaml, 08:00 Madrid): para cada chat con `mode = 'digest'` coge
 * los mensajes de las últimas 24 h, los resume con el LLM (LiteLLM, igual que el digest a demanda)
 * y manda UN banner normal al iPhone. Chat sin mensajes: sin banner. Si el LLM falla, el banner sale
 * con el conteo en vez de quedarse mudo (un resumen imperfecto avisa; ninguno no).
 *
 * Es un horario fijo de trabajo, no un poll: no comprueba si cambió nada, resume la ventana.
 */
import { Pool } from 'pg';
import OpenAI from 'openai';
import { enviarAlertaNormal, alertasConfigurado } from '../infrastructure/alertas-client';
import { chatSilenciadoEnLaRed } from '../infrastructure/chat-mute';
import { chatRestringidoParaAvisos } from '../infrastructure/chat-restricted';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL is unset');

const LLM_BASE_URL = process.env.LLM_BASE_URL;
const LLM_CHAT_MODEL = process.env.LLM_CHAT_MODEL || 'tooling';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'sk-placeholder';
const MAX_MENSAJES = 400;

// INFRA-2374: hidden Telegram chats (BotFather) never enter a daily summary.
const HIDDEN_TELEGRAM_CHAT_IDS = new Set(
  (process.env.SOCIAL_HIDDEN_TELEGRAM_CHAT_IDS || '')
    .split(',')
    .map(item => item.trim())
    .filter(item => /^-?\d+$/.test(item))
    .map(item => BigInt(item).toString())
);

function esChatOculto(chatId: string): boolean {
  let id = chatId.trim();
  const prefijo = id.indexOf(':');
  if (prefijo > 0) id = id.slice(prefijo + 1);
  if (id.startsWith('tg_')) id = id.slice(3);
  const match = id.match(/^(-?\d+)(?:_\d+)?$/);
  return Boolean(match) && HIDDEN_TELEGRAM_CHAT_IDS.has(BigInt(match![1]).toString());
}

interface Fila {
  sender_wa_id: string;
  content: string | null;
  wa_timestamp: Date;
}

async function resumenConLlm(openai: OpenAI, nombre: string, filas: Fila[]): Promise<string> {
  const transcripcion = filas
    .slice(-MAX_MENSAJES)
    .map(
      f =>
        `${f.wa_timestamp.toISOString().slice(11, 16)} ${f.sender_wa_id}: ${(f.content ?? '').slice(0, 300)}`
    )
    .join('\n')
    .slice(0, 60_000);
  const res = await openai.chat.completions.create({
    model: LLM_CHAT_MODEL,
    messages: [
      {
        role: 'system',
        content:
          'Resume en español, en 3 frases como máximo, la conversación de un chat de mensajería de las últimas 24 horas: qué se cuenta, decisiones tomadas y cualquier cosa pendiente para el dueño del chat. No inventes nada. Responde solo con el resumen, sin prefacios.',
      },
      { role: 'user', content: `Chat: ${nombre}\n\n${transcripcion}` },
    ],
    temperature: 0.2,
  });
  return (res.choices[0]?.message?.content ?? '').trim();
}

async function main(): Promise<void> {
  if (!alertasConfigurado()) {
    console.error('ALERTAS_HMAC_NOTIFICACIONES sin montar: el digest no puede avisar. Aborta.');
    process.exit(1);
  }
  const pool = new Pool({ connectionString: DATABASE_URL, max: 2, statement_timeout: 30_000 });
  const openai = new OpenAI({
    apiKey: OPENAI_API_KEY,
    ...(LLM_BASE_URL && { baseURL: LLM_BASE_URL }),
  });
  const { rows: chats } = await pool.query(
    "SELECT chat_id FROM notification_policies WHERE mode = 'digest' ORDER BY chat_id"
  );
  let enviados = 0;
  for (const { chat_id } of chats) {
    if (esChatOculto(chat_id)) {
      console.log(`digest ${chat_id}: chat de Telegram oculto, sin resumen`);
      continue;
    }
    // DGX-2150: silenciado en la red (Telegram/WhatsApp) = sin banner, también
    // en el resumen — el silenciado de la red manda sobre la política `digest`.
    if (await chatSilenciadoEnLaRed(chat_id, pool)) {
      console.log(`digest ${chat_id}: silenciado en la red, sin resumen`);
      continue;
    }
    // MSG-65: chat restringido en algún dispositivo = resumen sin nombre ni texto (tampoco al LLM).
    const restringido = await chatRestringidoParaAvisos(chat_id, pool, console);
    const conv = await pool.query('SELECT id, name FROM conversations WHERE external_id = $1', [
      chat_id,
    ]);
    const nombre = conv.rows[0]?.name || chat_id;
    const { rows: filas } = conv.rows[0]
      ? await pool.query(
          `SELECT sender_wa_id, content, wa_timestamp FROM messages
            WHERE conversation_id = $1
              AND wa_timestamp > now() - interval '24 hours'
              AND (is_deleted IS NULL OR is_deleted = false)
            ORDER BY wa_timestamp ASC
            LIMIT $2`,
          [conv.rows[0].id, MAX_MENSAJES]
        )
      : { rows: [] as Fila[] };
    if (filas.length === 0) continue;
    let mensaje: string;
    let titulo: string;
    if (restringido) {
      titulo = 'Resumen de mensajes';
      mensaje = `${filas.length} mensajes nuevos`;
      console.log(`digest ${chat_id}: chat restringido, resumen sin nombre ni texto`);
    } else {
      try {
        const resumen = await resumenConLlm(openai, nombre, filas);
        mensaje = resumen || `${filas.length} mensajes nuevos (sin resumen del LLM)`;
      } catch (err) {
        console.error(`digest ${chat_id}: LLM falló (${err}); aviso con el conteo`);
        mensaje = `${filas.length} mensajes nuevos (el resumen no pudo generarse)`;
      }
      titulo = `Resumen · ${nombre}`;
    }
    const res = await enviarAlertaNormal({
      titulo,
      mensaje,
      origen: 'socialmedia-digest',
    });
    if (!res.ok) console.error(`digest ${chat_id}: alerta ${res.status} ${res.detalle}`);
    else enviados += 1;
  }
  console.log(
    `digest-notificaciones: ${chats.length} chats con política, ${enviados} resúmenes entregados`
  );
  await pool.end();
}

main().catch(err => {
  console.error('digest-notificaciones falló:', err);
  process.exit(1);
});
