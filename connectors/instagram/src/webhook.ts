/**
 * Instagram Webhook Handler — Multi-account
 * Routes incoming events to the correct account based on recipient ID / business account ID.
 */

import { Router, Request, RequestHandler, Response } from 'express';
import pino from 'pino';
import { verifyMetaSignature } from '@mcp-socialmedia/shared';

const logger = pino({
  transport: { target: 'pino-pretty', options: { colorize: true } },
});

export interface WebhookEvent {
  type: 'dm' | 'comment' | 'mention' | 'story_mention' | 'unknown';
  senderId: string;
  senderUsername?: string;
  conversationId?: string;
  messageId?: string;
  text?: string;
  mediaId?: string;
  timestamp: string;
  /** Absent = INBOUND (webhook). Set by the send route for our own DMs (DGX-1978). */
  direction?: 'INBOUND' | 'OUTBOUND';
  /** DGX-2028: messaging.recipient.id — the peer when senderId is our own account (phone reply). */
  recipientId?: string;
  /** DGX-2028: resolved @username of the thread's peer (the recipient, on replies sent from the phone). */
  peerUsername?: string;
  /** DGX-2032: Graph profile_picture_url of the sender / of the peer (inbox avatar). */
  senderAvatarUrl?: string;
  peerAvatarUrl?: string;
  raw: unknown;
}

type EventCallback = (account: string, event: WebhookEvent) => void | Promise<void>;

export interface PeerProfile {
  username?: string;
  picture?: string;
}

/**
 * DGX-2020: the DM webhook carries no username — the peer shows in /messages as its
 * numeric IGSID. `GET /{ig-id}/conversations?fields=participants` (the only Graph
 * surface that resolves peer usernames under an Instagram-Login token — direct node
 * reads answer #100) is the source; this builds the id→profile map from its payload.
 * DGX-2032 adds profile_picture_url (the inbox avatar) to the same lookup.
 */
export function mapPeers(conversations: unknown): Map<string, PeerProfile> {
  const out = new Map<string, PeerProfile>();
  const data = (conversations as { data?: unknown })?.data;
  for (const conv of Array.isArray(data) ? data : []) {
    const participants = (conv as { participants?: { data?: unknown } })?.participants?.data;
    for (const p of Array.isArray(participants) ? participants : []) {
      const entry = p as { id?: string; username?: string; profile_picture_url?: string };
      if (entry.id && (entry.username || entry.profile_picture_url))
        out.set(entry.id, { username: entry.username, picture: entry.profile_picture_url });
    }
  }
  return out;
}

// DGX-2032: the raw Meta attachment type showed in the inbox as `[unsupported_type]`
// or `[story_mention]`. Every type gets a readable Spanish preview; an unknown type
// still says what it is instead of looking broken.
const ATTACHMENT_LABELS: Record<string, string> = {
  image: '📷 Foto',
  audio: '🎵 Audio',
  video: '🎬 Vídeo',
  file: '📎 Archivo',
  share: '↗️ Contenido compartido',
  story: '📖 Historia',
  story_mention: '📖 Mención en una historia',
  reel: '🎬 Reel',
  post: '📄 Post',
  product_item: '🛍️ Producto',
  coupon: '🎟️ Cupón',
  template: '💬 Plantilla',
  fallback: '📩 Mensaje con enlace',
  unsupported: '📩 Mensaje no compatible',
  unsupported_type: '📩 Mensaje no compatible',
};

export function attachmentPreview(type: string | undefined): string {
  if (!type) return '📎 Adjunto';
  return ATTACHMENT_LABELS[type] || `📩 Mensaje (${type})`;
}

/** The only logger surface the webhook needs; a test seam, pino satisfies it. */
export interface WebhookLog {
  warn(obj: Record<string, unknown>, msg: string): void;
}

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

const REJECT_LOG_INTERVAL_MS = 10_000;

/**
 * DGX-2008: the Instagram webhook delivers `timestamp` in MILLISECONDS (Messenger does in
 * seconds); multiplying blindly by 1000 put every DM in the year ~58883, which sorted them
 * above everything in /messages. Heuristic by magnitude: > 1e12 is already ms.
 */
export function webhookTimestampToIso(ts: number | string | undefined): string {
  const n = typeof ts === 'string' ? parseInt(ts, 10) : ts;
  if (!n) return new Date().toISOString();
  return new Date(n > 1e12 ? n : n * 1000).toISOString();
}

/**
 * SKIRM-102: POST /webhook passes only with a valid `x-hub-signature-256` over the raw body
 * (kept by `express.json({ verify })`), checked before any effect: no 200, no log of the body.
 * No secrets configured → 503; header missing, malformed or not signed by any of them → 401.
 * Each rejection counts under its reason; one line per reason per interval is logged, with the
 * running count and never the body or the signature (the endpoint is reachable from any pod).
 */
export function webhookSignatureGuard(
  secrets: string[],
  { log = logger, now = Date.now }: { log?: WebhookLog; now?: () => number } = {}
): RequestHandler {
  const rejected = new Map<string, { count: number; loggedAt: number }>();
  const reject = (res: Response, status: number, reason: string): void => {
    const entry = rejected.get(reason) ?? { count: 0, loggedAt: -Infinity };
    rejected.set(reason, entry);
    entry.count++;
    if (now() - entry.loggedAt >= REJECT_LOG_INTERVAL_MS) {
      entry.loggedAt = now();
      log.warn({ reason, count: entry.count }, 'Webhook POST rejected');
    }
    res.sendStatus(status);
  };

  return (req, res, next) => {
    if (!secrets.length) return reject(res, 503, 'no_app_secret');
    const header = req.get('x-hub-signature-256');
    const rawBody = (req as RawBodyRequest).rawBody;
    if (rawBody && verifyMetaSignature(rawBody, header, secrets)) return next();
    reject(res, 401, header ? 'invalid_signature' : 'missing_signature');
  };
}

export function createWebhookRouter(
  verifyToken: string,
  bizIdToAccount: Map<string, string>,
  onEvent: EventCallback,
  { secrets, log = logger }: { secrets: string[]; log?: WebhookLog }
): Router {
  const router = Router();

  if (!verifyToken) {
    log.warn({}, 'WEBHOOK_VERIFY_TOKEN is not set — GET /webhook answers 503 until it is');
  }
  if (!secrets.length) {
    log.warn(
      {},
      'No Meta app secret configured (FACEBOOK_APP_SECRET, INSTAGRAM_LOGIN_APP_SECRET, account app secrets) — POST /webhook answers 503'
    );
  }

  // Meta webhook verification (GET). Never compares against an empty token.
  // CONTRACT: http.instagram-connector.webhook.v1
  router.get('/webhook', (req: Request, res: Response) => {
    if (!verifyToken) {
      res.sendStatus(503);
      return;
    }
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode === 'subscribe' && token === verifyToken) {
      logger.info('Webhook verified successfully');
      res.status(200).send(challenge);
    } else {
      logger.warn('Webhook verification failed');
      res.sendStatus(403);
    }
  });

  // Resolve which account an entry belongs to
  function resolveAccount(entry: any): string {
    // Try recipient ID from messaging events (legacy Messenger format)
    for (const messaging of entry.messaging || []) {
      const recipientId = messaging.recipient?.id;
      if (recipientId && bizIdToAccount.has(recipientId)) {
        return bizIdToAccount.get(recipientId)!;
      }
    }
    // Try recipient ID from changes events (Instagram Business Login format)
    for (const change of entry.changes || []) {
      const recipientId = change.value?.recipient?.id;
      if (recipientId && bizIdToAccount.has(recipientId)) {
        return bizIdToAccount.get(recipientId)!;
      }
    }
    // Try entry.id (page/account ID)
    if (entry.id && bizIdToAccount.has(entry.id)) {
      return bizIdToAccount.get(entry.id)!;
    }
    // Fallback: first account
    return bizIdToAccount.values().next().value ?? 'unknown';
  }

  // Incoming webhook events (POST)
  // CONTRACT: http.instagram-connector.webhook.v1
  // Signature first (401/503 here, no 200 and no body logged); the handler below only sees verified bodies.
  router.post('/webhook', webhookSignatureGuard(secrets, { log }));

  router.post('/webhook', (req: Request, res: Response) => {
    const body = req.body;

    // Signature verified: answer Meta quickly
    res.sendStatus(200);

    if (body.object !== 'instagram') {
      logger.warn({ object: body.object }, 'Ignoring non-instagram webhook');
      return;
    }

    for (const entry of body.entry || []) {
      const account = resolveAccount(entry);
      logger.debug({ account, entryId: entry.id }, 'Routed webhook to account');

      // Instagram Messaging (DMs)
      for (const messaging of entry.messaging || []) {
        if (messaging.message) {
          const event: WebhookEvent = {
            type: 'dm',
            senderId: messaging.sender?.id || '',
            recipientId: messaging.recipient?.id,
            conversationId: `${messaging.sender?.id}-${messaging.recipient?.id}`,
            messageId: messaging.message.mid,
            text: messaging.message.text,
            timestamp: webhookTimestampToIso(messaging.timestamp),
            raw: messaging,
          };

          if (messaging.message.attachments) {
            event.text = event.text || attachmentPreview(messaging.message.attachments[0]?.type);
          }

          logger.info(
            { account, senderId: event.senderId, text: event.text?.substring(0, 50) },
            'DM received'
          );
          onEvent(account, event);
        }
      }

      // Instagram Changes (DMs, comments, mentions) — Business Login format
      for (const change of entry.changes || []) {
        // DMs come through `changes` with field=messages in the Business Login API
        if (change.field === 'messages') {
          const value = change.value || {};
          const event: WebhookEvent = {
            type: 'dm',
            senderId: value.sender?.id || '',
            recipientId: value.recipient?.id,
            conversationId: `${value.sender?.id}-${value.recipient?.id}`,
            messageId: value.message?.mid,
            text: value.message?.text,
            timestamp: webhookTimestampToIso(value.timestamp),
            raw: value,
          };
          if (value.message?.attachments) {
            event.text = event.text || attachmentPreview(value.message.attachments[0]?.type);
          }
          logger.info(
            { account, senderId: event.senderId, text: event.text?.substring(0, 50) },
            'DM received (changes)'
          );
          onEvent(account, event);
          continue;
        }

        if (change.field === 'comments') {
          const event: WebhookEvent = {
            type: 'comment',
            senderId: change.value?.from?.id || '',
            senderUsername: change.value?.from?.username,
            mediaId: change.value?.media?.id,
            messageId: change.value?.id,
            text: change.value?.text,
            timestamp: new Date().toISOString(),
            raw: change.value,
          };
          logger.info(
            { account, username: event.senderUsername, text: event.text?.substring(0, 50) },
            'Comment received'
          );
          onEvent(account, event);
        }

        if (change.field === 'mentions') {
          const event: WebhookEvent = {
            type: 'mention',
            senderId: change.value?.from?.id || '',
            senderUsername: change.value?.from?.username,
            mediaId: change.value?.media_id,
            text: change.value?.comment_id ? 'comment mention' : 'caption mention',
            timestamp: new Date().toISOString(),
            raw: change.value,
          };
          logger.info({ account, username: event.senderUsername }, 'Mention received');
          onEvent(account, event);
        }

        if (change.field === 'story_insights' || change.field === 'story_mentions') {
          const event: WebhookEvent = {
            type: 'story_mention',
            senderId: change.value?.from?.id || '',
            senderUsername: change.value?.from?.username,
            mediaId: change.value?.media_id,
            text: 'story mention',
            timestamp: new Date().toISOString(),
            raw: change.value,
          };
          logger.info({ account, username: event.senderUsername }, 'Story mention received');
          onEvent(account, event);
        }
      }
    }
  });

  return router;
}
