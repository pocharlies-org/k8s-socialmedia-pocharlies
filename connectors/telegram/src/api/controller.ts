import { Router, Request, Response, NextFunction } from 'express';
import {
  TelegramClientWrapper,
  TelegramMessageEdit,
  PEER_REPORT_REASONS,
  isTelegramDownloadTimeout,
  isTelegramPhotoPrivacyError,
  telegramRetryAfter,
  telegramDownloadRetryAfter,
  NotSupergroupError,
} from '../telegram-client';
import { MessageMutationError, classifyEditError, sendingDisabledReason } from '../message-edit';
import {
  ADMIN_RIGHT_NAMES,
  ModerationError,
  classifyModerationError,
  isRestriction,
  requireNumericTarget,
} from '../moderation';
import { generateHMACSignature } from '@mcp-socialmedia/shared';
import { readIdempotencyKey, sendOnce } from '../send-idempotency';
import pino from 'pino';
import {
  TELEGRAM_CHAT_ACTIONS,
  writeTelegramChatState,
  type TelegramChatAction,
} from '../chat-state';

const logger = pino({
  transport: {
    target: 'pino-pretty',
    options: { colorize: true },
  },
});

function respondRateLimit(res: Response, error: unknown): boolean {
  const retryAfter = telegramRetryAfter(error);
  if (retryAfter === null) return false;
  res.set('Retry-After', String(retryAfter));
  res.status(429).json({ error: 'Telegram rate limit', retryAfter });
  return true;
}

/** Error mapping shared by the download routes: 429/503 with Retry-After, 504 deadline, 502 rest. */
function respondDownloadError(res: Response, error: unknown): void {
  if (respondRateLimit(res, error)) return;
  const retryAfter = telegramDownloadRetryAfter(error);
  if (retryAfter !== null) {
    res.set('Retry-After', String(retryAfter));
    res.status(503).json({ error: 'Telegram media temporarily unavailable', retryAfter });
    return;
  }
  res.status(isTelegramDownloadTimeout(error) ? 504 : 502).json({ error: String(error) });
}

function downloadRoute(
  download: (req: Request) => Promise<Buffer | null>,
  absent: string,
  contentType?: string
): (req: Request, res: Response) => void {
  return (req, res) => {
    void (async () => {
      try {
        const buffer = await download(req);
        if (!buffer) {
          res.status(404).json({ error: absent });
          return;
        }
        res.json({
          data: buffer.toString('base64'),
          size: buffer.length,
          ...(contentType ? { contentType } : {}),
        });
      } catch (error) {
        respondDownloadError(res, error);
      }
    })();
  };
}

/**
 * A paged member listing: `limit`/`offset` from the query; 400 for a chat that
 * has no such list, 500 for the rest.
 */
function memberPageRoute(
  read: (chatId: string, limit: number, offset: number) => Promise<object>,
  defaultLimit: number
): (req: Request, res: Response) => void {
  return (req, res) => {
    void (async () => {
      try {
        const limit = parseInt(req.query.limit as string) || defaultLimit;
        const offset = parseInt(req.query.offset as string) || 0;
        res.json(await read(req.params.id, limit, offset));
      } catch (e) {
        res.status(e instanceof NotSupergroupError ? 400 : 500).json({ error: String(e) });
      }
    })();
  };
}

/**
 * Authentication middleware
 */
function authMiddleware(
  sharedSecret: string
): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction): void => {
    const signature = req.headers['x-connector-signature'] as string;
    const timestamp = req.headers['x-connector-timestamp'] as string;

    if (!signature || !timestamp) {
      res.status(401).json({ error: 'Missing authentication headers' });
      return;
    }

    const requestTime = parseInt(timestamp, 10);
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(requestTime) || Math.abs(now - requestTime) > 300) {
      res.status(401).json({ error: 'Request expired' });
      return;
    }

    const expectedSignature = generateHMACSignature(req.body || {}, requestTime, sharedSecret);
    if (signature !== expectedSignature) {
      res.status(401).json({ error: 'Invalid signature' });
      return;
    }

    next();
  };
}

/** A Telegram peer as the edit route takes it: marked numeric id or (@)username. */
const TELEGRAM_PEER_RE = /^(?:-?\d{1,20}|@?[A-Za-z][A-Za-z0-9_]{3,63})$/;

/** Optional `actor` of a mutation body: who asked, for the record (≤ 200 chars). */
function actorFromBody(value: unknown): string | undefined {
  const actor = typeof value === 'string' ? value.trim() : '';
  return actor ? actor.slice(0, 200) : undefined;
}

/** Format edit and message action errors with an HTTP status, failureClass, and optional Telegram code. */
function mutationErrorResponse(res: Response, error: unknown): void {
  const e = error instanceof MessageMutationError ? error : classifyEditError(error);
  if (e.status >= 500) logger.error(`Error editing message: ${e.message}`);
  if (e.retryAfterSeconds) res.setHeader('Retry-After', String(e.retryAfterSeconds));
  res.status(e.status).json({
    error: e.message,
    failureClass: e.failureClass,
    ...(e.code ? { code: e.code } : {}),
    ...(e.retryAfterSeconds ? { retryAfterSeconds: e.retryAfterSeconds } : {}),
  });
}

/**
 * The sending gate of every outward route (sends, media, reactions, forwards,
 * deletes, button clicks, group/admin/topic changes): 403 disabled_sending
 * before Telegram is touched. Reads and mark-as-read stay open, like WhatsApp.
 */
export function requireSending(req: Request, res: Response, next: NextFunction): void {
  const disabled = sendingDisabledReason();
  if (disabled) {
    res.status(403).json({ error: disabled, failureClass: 'disabled_sending' });
    return;
  }
  next();
}

const STICKER_PACK_ID_RE = /^[A-Za-z0-9_]{1,64}$/;

/** WebP (static), gzip (.tgs, animated) or WebM (video): the three sticker formats. */
function stickerContentType(bytes: Buffer): string {
  if (bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (bytes.subarray(0, 2).toString('hex') === '1f8b') return 'application/x-tgsticker';
  if (bytes.subarray(0, 4).toString('hex') === '1a45dfa3') return 'video/webm';
  if (bytes.subarray(0, 2).toString('hex') === 'ffd8') return 'image/jpeg';
  return 'application/octet-stream';
}

/** Error of a moderation route → status + canonical failureClass (INFRA-218), never an opaque 500. */
function moderationErrorResponse(res: Response, error: unknown, action: string): void {
  const e = error instanceof ModerationError ? error : classifyModerationError(error, action);
  if (e.status >= 500) logger.error(`Error in Telegram ${action}: ${e.message}`);
  if (e.retryAfterSeconds) res.setHeader('Retry-After', String(e.retryAfterSeconds));
  res.status(e.status).json({
    error: e.message,
    failureClass: e.failureClass,
    ...(e.code ? { code: e.code } : {}),
    ...(e.retryAfterSeconds ? { retry_after_s: e.retryAfterSeconds } : {}),
    ...(e.missingRight ? { missing_right: e.missingRight } : {}),
  });
}

/** Optional ISO-8601 `until` of a moderation body → Date (undefined = no end). */
function untilFromBody(value: unknown): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const date = typeof value === 'string' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime()) || !/^\d{4}-\d{2}-\d{2}/.test(value as string)) {
    throw new ModerationError('invalid_request', 'until debe ser una fecha ISO-8601');
  }
  return date;
}

/**
 * Validation of the moderation bodies (INFRA-746), a middleware so it answers
 * 400 BEFORE the sending gate's 403 (an invalid request is invalid with the
 * door open or closed). The participant is a numeric Telegram id: the bot
 * works with the ids the participants route gives it, never usernames.
 */
function moderationBody(req: Request, res: Response, next: NextFunction): void {
  const { userId } = (req.body ?? {}) as { userId?: unknown };
  if (typeof userId !== 'string' && typeof userId !== 'number') {
    res.status(400).json({ error: 'userId is required (numeric Telegram id)' });
    return;
  }
  if (!/^\d{1,20}$/.test(String(userId))) {
    res.status(400).json({ error: 'userId must be a numeric Telegram id' });
    return;
  }
  next();
}

/** Chat param of a moderation route: a numeric chat id or a @username. */
function chatParam(req: Request, res: Response, next: NextFunction): void {
  if (!TELEGRAM_PEER_RE.test(req.params.id)) {
    res.status(400).json({ error: 'invalid chat id' });
    return;
  }
  next();
}

export interface RouterOptions {
  /**
   * Hand an edit this connector made to NATS (telegram.MessageEdited, written
   * by telegram-sync). Returns whether it was published.
   */
  publishMessageEdited?: (edit: TelegramMessageEdit) => boolean;
}

export function createRouter(
  client: TelegramClientWrapper,
  sharedSecret: string,
  options: RouterOptions = {}
): Router {
  const router = Router();

  // Apply auth middleware to all routes
  router.use(authMiddleware(sharedSecret));

  /**
   * GET /status - Get connection status
   */
  router.get('/status', (req: Request, res: Response) => {
    res.json({
      connected: client.isClientConnected(),
      platform: 'telegram',
    });
  });

  /**
   * GET /me - Get account info
   */
  router.get('/me', (req: Request, res: Response): void => {
    void (async () => {
      try {
        const me = await client.getMe();
        res.json(me);
      } catch (e) {
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * GET /dialogs - Get all dialogs (chats)
   */
  router.get('/dialogs', (req: Request, res: Response): void => {
    void (async (): Promise<void> => {
      try {
        if (!client.isClientConnected()) {
          res.status(503).json({ error: 'Not connected to Telegram' });
          return;
        }

        const dialogs = await client.getDialogs();
        res.json({ dialogs });
      } catch (error) {
        logger.error(`Error getting dialogs: ${String(error)}`);
        res.status(500).json({ error: 'Failed to get dialogs' });
      }
    })();
  });

  /**
   * GET /chats/unread - Get chats with unread messages
   * NOTE: Must be registered BEFORE /chats/:id routes
   */
  router.get('/chats/unread', (req: Request, res: Response): void => {
    void (async () => {
      try {
        const chats = await client.getUnreadChats();
        res.json({ chats });
      } catch (e) {
        logger.error(`Error getting unread chats: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * GET /chats/:id/info - Get chat info
   */
  // CONTRACT: http.telegram-connector.chats-info.v1
  router.get('/chats/:id/info', (req: Request, res: Response): void => {
    void (async () => {
      try {
        const info = await client.getChatInfo(req.params.id);
        res.json(info);
      } catch (e) {
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * POST /chats/modify - archive / pin / mute / read-unread / delete a chat (MSG-34), recorded on the
   * conversation. Same body and answer as the WhatsApp connector.
   */
  // CONTRACT: http.telegram-connector.chats-modify.v1 — body {conversationId, action, durationMs?, actor?}, 200 {modified, action, chatId, persisted, state}
  router.post('/chats/modify', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const chatId = String(body.conversationId ?? '');
      const action = body.action as TelegramChatAction;
      const duration = body.durationMs === undefined ? null : Number(body.durationMs);
      if (
        !TELEGRAM_PEER_RE.test(chatId) ||
        !TELEGRAM_CHAT_ACTIONS.includes(action) ||
        (duration !== null && !(duration > 0))
      ) {
        res.status(400).json({
          error: 'invalid conversationId, action or durationMs',
          failureClass: 'invalid_request',
        });
        return;
      }
      const muteUntil = action === 'mute' && duration ? new Date(Date.now() + duration) : null;
      try {
        await client.modifyChat(chatId, action, muteUntil);
      } catch (e) {
        moderationErrorResponse(res, e, action);
        return;
      }
      let state;
      try {
        state = await writeTelegramChatState(chatId, action, muteUntil);
      } catch (e) {
        logger.error(`${action} of ${chatId} reached Telegram but was not saved: ${String(e)}`);
      }
      res.json({ modified: true, action, chatId, persisted: !!state, state: state ?? null });
    })();
  });

  /**
   * GET /contacts?q&limit — MSG-60: the Telegram address book.
   */
  // CONTRACT: http.telegram-connector.contacts.v1 — 200 {contacts: [{id, name, username, phone}]}, 503 disconnected
  router.get('/contacts', (req: Request, res: Response): void => {
    void (async () => {
      try {
        const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
        const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
        const contacts = await client.listContacts(q, limit);
        if (!contacts) {
          res
            .status(503)
            .json({ error: 'Not connected to Telegram', failureClass: 'disconnected' });
          return;
        }
        res.json({ contacts });
      } catch (e) {
        logger.error(`Error listing contacts: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * GET /users/:id/common-chats — MSG-60: the groups this account shares with one person.
   */
  // CONTRACT: http.telegram-connector.users-common-chats.v1 — 200 {chats: [{id, title, type, membersCount}], total}
  router.get('/users/:id/common-chats', (req: Request, res: Response): void => {
    void (async () => {
      try {
        const chats = await client.getCommonChats(req.params.id);
        if (!chats) {
          res.status(422).json({
            error: 'Saved Messages has no groups in common',
            failureClass: 'unsupported_channel',
          });
          return;
        }
        res.json({ chats, total: chats.length });
      } catch (e) {
        logger.error(`Error getting common chats: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  // MSG-63: person options of the Ficha for a direct Telegram chat (block,
  // report, contact name, TTL). Person-only routes answer 400 not_a_person to
  // groups and channels before Telegram is touched.
  const isPersonChat = (chatId: string): boolean => !chatId.startsWith('-');
  const peerRouteError = (res: Response, e: unknown, action: string): void => {
    if (e instanceof MessageMutationError) mutationErrorResponse(res, e);
    else if (!respondRateLimit(res, e)) {
      logger.error(`Error in Telegram ${action}: ${String(e)}`);
      res.status(502).json({ error: String(e), failureClass: 'connector_error' });
    }
  };
  const notAPerson = (res: Response): void => {
    res.status(400).json({
      error: 'Not a person (a group or channel is not a contact)',
      failureClass: 'not_a_person',
    });
  };

  /**
   * GET /chats/:id/muted — DGX-2150: whether the chat is muted ON TELEGRAM
   * (the user's own mute, read live from the dialog). The notification
   * dispatch consults it at decision time so the network's mute outranks the
   * local `notification_policies` row.
   */
  // CONTRACT: http.telegram-connector.chat-muted.v1
  router.get('/chats/:id/muted', (req: Request, res: Response): void => {
    void (async () => {
      try {
        const muted = await client.getChatMuted(req.params.id);
        res.json({ muted });
      } catch (e) {
        logger.error(`Error getting chat mute state: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /** GET /chats/:id/block — whether this account blocked the person. */
  // CONTRACT: http.telegram-connector.chats-block.v1
  router.get('/chats/:id/block', chatParam, requireSending, (req, res): void => {
    void (async () => {
      try {
        if (!isPersonChat(req.params.id)) return notAPerson(res);
        res.json(await client.peerBlockState(req.params.id));
      } catch (e) {
        peerRouteError(res, e, 'block state');
      }
    })();
  });

  /** POST /chats/:id/block — {action: block|unblock, confirm: true, actor?}. */
  // CONTRACT: http.telegram-connector.chats-block.v1
  router.post('/chats/:id/block', chatParam, requireSending, (req, res): void => {
    void (async () => {
      try {
        if (!isPersonChat(req.params.id)) return notAPerson(res);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const action = body.action;
        if ((action !== 'block' && action !== 'unblock') || body.confirm !== true) {
          res.status(400).json({
            error: 'action (block|unblock) and confirm: true are required',
            failureClass: 'invalid_request',
          });
          return;
        }
        res.json(await client.setPeerBlock(req.params.id, action));
      } catch (e) {
        peerRouteError(res, e, `contact:${String((req.body ?? {}).action)}`);
      }
    })();
  });

  /** GET /chats/:id/report — the reasons Telegram gives to report a person. */
  // CONTRACT: http.telegram-connector.chats-report.v1
  router.get('/chats/:id/report', chatParam, requireSending, (req, res): void => {
    void (async () => {
      try {
        if (!isPersonChat(req.params.id)) return notAPerson(res);
        res.json({ chatId: req.params.id, reasons: PEER_REPORT_REASONS });
      } catch (e) {
        peerRouteError(res, e, 'report reasons');
      }
    })();
  });

  /** POST /chats/:id/report — {reason, comment?, confirm: true, actor?}. */
  // CONTRACT: http.telegram-connector.chats-report.v1
  router.post('/chats/:id/report', chatParam, requireSending, (req, res): void => {
    void (async () => {
      try {
        if (!isPersonChat(req.params.id)) return notAPerson(res);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const reason = typeof body.reason === 'string' ? body.reason : '';
        const comment = typeof body.comment === 'string' ? body.comment.trim() : '';
        if (
          body.confirm !== true ||
          !PEER_REPORT_REASONS.some(r => r.id === reason) ||
          comment.length > 500
        ) {
          res.status(400).json({
            error:
              'reason (one of the Telegram reasons), confirm: true and comment <= 500 are required',
            failureClass: 'invalid_request',
          });
          return;
        }
        res.json(await client.reportPeer(req.params.id, reason, comment));
      } catch (e) {
        peerRouteError(res, e, 'report peer');
      }
    })();
  });

  /** POST /chats/:id/contact — edit the contact name ({firstName, lastName?, actor?}). */
  // CONTRACT: http.telegram-connector.chats-contact.v1
  router.post('/chats/:id/contact', chatParam, requireSending, (req, res): void => {
    void (async () => {
      try {
        if (!isPersonChat(req.params.id)) return notAPerson(res);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const firstName = typeof body.firstName === 'string' ? body.firstName.trim() : '';
        const lastName = typeof body.lastName === 'string' ? body.lastName.trim() : '';
        if (!firstName || firstName.length > 64 || lastName.length > 64) {
          res.status(400).json({
            error: 'firstName (1-64 chars) and lastName (<= 64) are required',
            failureClass: 'invalid_request',
          });
          return;
        }
        res.json(await client.editPeerContact(req.params.id, firstName, lastName));
      } catch (e) {
        peerRouteError(res, e, 'contact name');
      }
    })();
  });

  /** GET /chats/:id/ttl — the chat's disappearing-messages timer (seconds, 0 = off). */
  // CONTRACT: http.telegram-connector.chats-ttl.v1
  router.get('/chats/:id/ttl', chatParam, requireSending, (req, res): void => {
    void (async () => {
      try {
        res.json(await client.getPeerTtl(req.params.id));
      } catch (e) {
        peerRouteError(res, e, 'ttl read');
      }
    })();
  });

  /** POST /chats/:id/ttl — {period: 0|86400|604800|2592000, confirm: true, actor?}. */
  // CONTRACT: http.telegram-connector.chats-ttl.v1
  router.post('/chats/:id/ttl', chatParam, requireSending, (req, res): void => {
    void (async () => {
      try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const period = body.period;
        if (
          typeof period !== 'number' ||
          !Number.isInteger(period) ||
          ![0, 86400, 604800, 2592000].includes(period) ||
          body.confirm !== true
        ) {
          res.status(400).json({
            error: 'period (0, 86400, 604800 or 2592000) and confirm: true are required',
            failureClass: 'invalid_request',
          });
          return;
        }
        res.json(await client.setPeerTtl(req.params.id, period));
      } catch (e) {
        peerRouteError(res, e, 'ttl set');
      }
    })();
  });

  /** POST /chats/:id/clear — {confirm: true, actor?}: vacía el historial del chat para esta cuenta (sigue en la lista). */
  // CONTRACT: http.telegram-connector.chats-clear.v1
  router.post('/chats/:id/clear', chatParam, requireSending, (req, res): void => {
    void (async () => {
      try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (body.confirm !== true) {
          res.status(400).json({
            error: 'confirm: true is required',
            failureClass: 'invalid_request',
          });
          return;
        }
        res.json(await client.clearChat(req.params.id, actorFromBody(body.actor)));
      } catch (e) {
        peerRouteError(res, e, 'clear chat');
      }
    })();
  });

  /**
   * GET /chats/:id/participants - Get ONE page of chat participants.
   *
   * v2 (INFRA-745): optional `offset` pages past MTProto's 200-per-call cap
   * (the bot sauvage-verificacion sweeps a ~350-member group with it), and
   * the 200 gains `total` — the real member count Telegram reports, not the
   * page length. v1 stays intact for callers that pass no `offset`: they get
   * the same `participants` array as always.
   */
  // CONTRACT: http.telegram-connector.chats-participants.v1
  // CONTRACT: http.telegram-connector.chats-participants.v2
  router.get(
    '/chats/:id/participants',
    memberPageRoute((id, limit, offset) => client.getParticipants(id, limit, offset), 100)
  );

  /**
   * GET /chats/:id/banned - ONE page of the users removed from a supergroup or
   * channel (INFRA-1949). Read, ungated like participants. `count` is
   * Telegram's total; page with `offset` until it is reached.
   */
  // CONTRACT: http.telegram-connector.chats-banned.v1
  // CONTRACT: http.telegram-connector.chats-banned.v2
  router.get(
    '/chats/:id/banned',
    chatParam,
    memberPageRoute((id, limit, offset) => client.getBannedMembers(id, limit, offset), 200)
  );

  /**
   * POST /groups - Create a group, supergroup/forum, or channel.
   */
  // CONTRACT: http.telegram-connector.groups.v1
  router.post('/groups', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        const { title, type, description, forum, members } = req.body;
        if (typeof title !== 'string' || !title.trim()) {
          res.status(400).json({ error: 'Missing title' });
          return;
        }
        if (type !== 'group' && type !== 'supergroup' && type !== 'channel') {
          res.status(400).json({ error: "type must be 'group', 'supergroup' or 'channel'" });
          return;
        }
        if (members !== undefined && !Array.isArray(members)) {
          res.status(400).json({ error: 'members must be an array' });
          return;
        }
        const result = await client.createManagedGroup({
          title,
          type,
          description: typeof description === 'string' ? description : undefined,
          forum: forum === true,
          members,
        });
        res.json(result);
      } catch (e) {
        logger.error(`Error creating Telegram group: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * POST /chats/:id/members - Add members to a group, supergroup, or channel.
   */
  // CONTRACT: http.telegram-connector.chats-members.v1
  router.post('/chats/:id/members', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        const { members, forwardCount } = req.body;
        if (!Array.isArray(members) || !members.length) {
          res.status(400).json({ error: 'members must contain at least one peer' });
          return;
        }
        const parsedForwardCount = forwardCount === undefined ? 0 : Number(forwardCount);
        if (
          !Number.isInteger(parsedForwardCount) ||
          parsedForwardCount < 0 ||
          parsedForwardCount > 100
        ) {
          res.status(400).json({ error: 'forwardCount must be an integer from 0 to 100' });
          return;
        }
        const result = await client.addManagedChatMembers(
          req.params.id,
          members,
          parsedForwardCount
        );
        res.json(result);
      } catch (e) {
        logger.error(`Error adding Telegram chat members: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * PUT /chats/:id/admins/:userId - Set or revoke Telegram admin permissions.
   */
  // CONTRACT: http.telegram-connector.chats-admins.v1
  router.put('/chats/:id/admins/:userId', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        const { rights, rank } = req.body;
        if (!rights || typeof rights !== 'object' || Array.isArray(rights)) {
          res.status(400).json({ error: 'rights must be an object of boolean permissions' });
          return;
        }
        // Same 16 right names getChatMember reports (moderation.ts); one source.
        const allowedRights = new Set<string>(ADMIN_RIGHT_NAMES);
        if (
          Object.entries(rights).some(
            ([name, value]) => !allowedRights.has(name) || typeof value !== 'boolean'
          )
        ) {
          res.status(400).json({ error: 'rights contains an unknown or non-boolean permission' });
          return;
        }
        if (rank !== undefined && typeof rank !== 'string') {
          res.status(400).json({ error: 'rank must be a string' });
          return;
        }
        const result = await client.setManagedChatAdmin(
          req.params.id,
          req.params.userId,
          rights,
          rank
        );
        res.json(result);
      } catch (e) {
        logger.error(`Error setting Telegram admin permissions: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * POST /chats/:id/ban - Ban a member from a group, supergroup or channel
   * (bot Sauvage verificacion, INFRA-746). Validation answers 400 before the
   * sending gate's 403; the ban itself only after the gate.
   */
  // CONTRACT: http.telegram-connector.chats-ban.v1
  router.post(
    '/chats/:id/ban',
    chatParam,
    moderationBody,
    requireSending,
    (req: Request, res: Response): void => {
      void (async () => {
        try {
          const result = await client.banManagedChatMember(req.params.id, String(req.body.userId));
          res.json(result);
        } catch (e) {
          logger.error(`Error banning Telegram chat member: ${String(e)}`);
          res.status(500).json({ error: String(e) });
        }
      })();
    }
  );

  /**
   * POST /chats/:id/unban - Lift a member's ban. Does NOT re-add them: the
   * add is POST /chats/:id/members (chats-members.v1).
   */
  // CONTRACT: http.telegram-connector.chats-unban.v1
  router.post(
    '/chats/:id/unban',
    chatParam,
    moderationBody,
    requireSending,
    (req: Request, res: Response): void => {
      void (async () => {
        try {
          const result = await client.unbanManagedChatMember(
            req.params.id,
            String(req.body.userId)
          );
          res.json(result);
        } catch (e) {
          logger.error(`Error unbanning Telegram chat member: ${String(e)}`);
          res.status(500).json({ error: String(e) });
        }
      })();
    }
  );

  /**
   * POST /chats/:id/invite-export - Export the primary invite link of a
   * channel/supergroup (fallback when the add is refused by the target's
   * privacy: chats-members answers with `missing`). Telegram rotates the
   * primary link on every export.
   */
  // CONTRACT: http.telegram-connector.chats-invite-export.v1
  router.post('/chats/:id/invite-export', chatParam, requireSending, (req, res): void => {
    void (async () => {
      try {
        const result = await client.exportManagedChatInvite(req.params.id);
        res.json(result);
      } catch (e) {
        logger.error(`Error exporting Telegram chat invite: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * POST /chats/:id/invite-create - Create a secondary invite link for one
   * person with expiry (S4, INFRA-2502). Used by sauvage-admin only after an
   * admin confirms «Dejar volver»; not the primary group link.
   */
  // CONTRACT: http.telegram-connector.chats-invite-create.v1
  router.post(
    '/chats/:id/invite-create',
    chatParam,
    (req, res, next): void => {
      const raw = (req.body || {}) as { usageLimit?: unknown; expiresSeconds?: unknown };
      const usageLimit = raw.usageLimit === undefined ? 1 : Number(raw.usageLimit);
      const expiresSeconds = raw.expiresSeconds === undefined ? 86400 : Number(raw.expiresSeconds);
      if (!Number.isInteger(usageLimit) || usageLimit < 1 || usageLimit > 100) {
        res
          .status(400)
          .json({ error: 'usageLimit must be an integer 1..100', failureClass: 'invalid_request' });
        return;
      }
      if (!Number.isInteger(expiresSeconds) || expiresSeconds < 60 || expiresSeconds > 604800) {
        res.status(400).json({
          error: 'expiresSeconds must be an integer 60..604800',
          failureClass: 'invalid_request',
        });
        return;
      }
      res.locals.inviteCreate = { usageLimit, expiresInSeconds: expiresSeconds };
      next();
    },
    requireSending,
    (req, res): void => {
      void (async () => {
        try {
          const opts = res.locals.inviteCreate as { usageLimit: number; expiresInSeconds: number };
          const result = await client.createManagedChatInvite(req.params.id, opts);
          res.json(result);
        } catch (e) {
          logger.error(`Error creating Telegram chat invite: ${String(e)}`);
          const status = (e as { statusCode?: number }).statusCode === 400 ? 400 : 500;
          res.status(status).json({
            error: String(e),
            ...(status === 400 ? { failureClass: 'invalid_request' } : {}),
          });
        }
      })();
    }
  );

  /**
   * Member moderation (INFRA-218 / INFRA-344). Ids are numeric, in the path
   * (chat) and the body (`user_id`); failures answer {error, failureClass,
   * code?, retry_after_s?, missing_right?}, never a 500 nor outcome_unknown.
   * POST /chats/:id/moderation/{ban|unban|kick|restrict|unrestrict}
   * GET  /chats/:id/moderation/admin-rights   (this account's own rights)
   */
  // CONTRACT: http.telegram-connector.moderation.v1
  const moderationRoute = (
    action: 'ban' | 'unban' | 'kick' | 'restrict' | 'unrestrict',
    run: (chatId: string, userId: string, body: Record<string, unknown>) => Promise<unknown>
  ): void => {
    router.post(
      `/chats/:id/moderation/${action}`,
      requireSending,
      (req: Request, res: Response): void => {
        void (async () => {
          try {
            const body = (req.body ?? {}) as Record<string, unknown>;
            const chatId = requireNumericTarget('chat_id', req.params.id);
            const userId = requireNumericTarget('user_id', body.user_id);
            res.json(await run(chatId, userId, body));
          } catch (e) {
            moderationErrorResponse(res, e, action);
          }
        })();
      }
    );
  };

  moderationRoute('ban', (chat, user, body) =>
    client.banChatMember(chat, user, untilFromBody(body.until))
  );
  moderationRoute('unban', (chat, user) => client.unbanChatMember(chat, user));
  moderationRoute('kick', (chat, user) => client.kickChatMember(chat, user));
  moderationRoute('restrict', (chat, user, body) => {
    if (!isRestriction(body.restriction)) {
      throw new ModerationError(
        'invalid_request',
        'restriction debe ser uno de: mute, no_media, no_invite, read_only'
      );
    }
    return client.restrictChatMember(chat, user, body.restriction, untilFromBody(body.until));
  });
  moderationRoute('unrestrict', (chat, user) => client.unrestrictChatMember(chat, user));

  /**
   * Chat lifecycle (INFRA-278). POST /chats/:id/delete deletes a
   * supergroup/channel (mtcute channels.deleteChannel); POST /chats/:id/leave
   * exits it with this account. Numeric ids only, the sending gate applies and
   * failures answer the moderation failureClass table — never a 500. Never
   * reachable under /api/public.
   */
  // CONTRACT: http.telegram-connector.chat-lifecycle.v1
  const lifecycleRoute = (
    action: 'delete' | 'leave',
    run: (chatId: string) => Promise<unknown>
  ): void => {
    router.post(`/chats/:id/${action}`, requireSending, (req: Request, res: Response): void => {
      void (async () => {
        try {
          res.json(await run(requireNumericTarget('chat_id', req.params.id)));
        } catch (e) {
          moderationErrorResponse(res, e, action === 'delete' ? 'deleteChat' : 'leaveChat');
        }
      })();
    });
  };

  lifecycleRoute('delete', chat => client.deleteManagedChat(chat));
  lifecycleRoute('leave', chat => client.leaveManagedChat(chat));

  router.get('/chats/:id/moderation/admin-rights', (req: Request, res: Response): void => {
    void (async () => {
      try {
        res.json(
          await client.getOwnChatAdminRights(requireNumericTarget('chat_id', req.params.id))
        );
      } catch (e) {
        moderationErrorResponse(res, e, 'get_admin_rights');
      }
    })();
  });

  /**
   * GET /chats/:id/topics - List forum topics for a supergroup
   */
  // CONTRACT: http.telegram-connector.chats-topics.v1
  router.get('/chats/:id/topics', (req: Request, res: Response): void => {
    void (async () => {
      try {
        if (!client.isClientConnected()) {
          res.status(503).json({ error: 'Not connected to Telegram' });
          return;
        }

        const limit = parseInt(req.query.limit as string) || 100;
        const query = typeof req.query.query === 'string' ? req.query.query : '';
        const topics = await client.getForumTopics(req.params.id, limit, query);
        res.json({ topics });
      } catch (e) {
        logger.error(`Error getting forum topics: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * GET /emojis/custom - Custom emojis this account can use as forum-topic icons
   * (read, ungated). Feeds the console's topic-icon picker so it only offers emojis
   * the account can actually apply.
   */
  // CONTRACT: http.telegram-connector.emojis-custom.v1
  router.get('/emojis/custom', (req: Request, res: Response): void => {
    void (async () => {
      try {
        if (!client.isClientConnected()) {
          res.status(503).json({ error: 'Not connected to Telegram' });
          return;
        }
        const emojis = await client.getAvailableCustomEmojis();
        res.json(emojis);
      } catch (e) {
        logger.error(`Error getting custom emojis: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * Parse a topicId (path param or body field). Topic ids are the top message id, always positive.
   */
  function parseTopicId(raw: unknown): number | null {
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  /**
   * Guard común de las cuatro rutas de tópico: conexión + :topicId del path.
   * Devuelve el id, o null si ya se ha respondido (503 / 400).
   */
  function topicGuard(req: Request, res: Response): number | null {
    if (!client.isClientConnected()) {
      res.status(503).json({ error: 'Not connected to Telegram' });
      return null;
    }
    const topicId = parseTopicId(req.params.topicId);
    if (topicId === null) {
      res.status(400).json({ error: 'Invalid topicId' });
      return null;
    }
    return topicId;
  }

  /**
   * POST /chats/:id/topics - Create a forum topic
   */
  router.post('/chats/:id/topics', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        if (!client.isClientConnected()) {
          res.status(503).json({ error: 'Not connected to Telegram' });
          return;
        }

        const { title, icon } = req.body;
        if (typeof title !== 'string' || !title.trim()) {
          res.status(400).json({ error: 'Missing title' });
          return;
        }
        const parsedIcon = icon !== undefined && icon !== null ? Number(icon) : undefined;
        if (parsedIcon !== undefined && !Number.isInteger(parsedIcon)) {
          res.status(400).json({ error: 'icon must be an integer' });
          return;
        }

        const topic = await client.createForumTopic(req.params.id, title, parsedIcon);
        res.json(topic);
      } catch (e) {
        logger.error(`Error creating forum topic: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * PATCH /chats/:id/topics/:topicId - Edit a forum topic
   */
  router.patch(
    '/chats/:id/topics/:topicId',
    requireSending,
    (req: Request, res: Response): void => {
      void (async () => {
        try {
          const topicId = topicGuard(req, res);
          if (topicId === null) return;

          const { title, closed, hidden, clearIcon, iconEmojiId } = req.body;
          if (
            title === undefined &&
            closed === undefined &&
            hidden === undefined &&
            clearIcon === undefined &&
            iconEmojiId === undefined
          ) {
            res.status(400).json({ error: 'Nothing to update' });
            return;
          }
          // iconEmojiId is a custom-emoji id as a decimal string (no Long across the JSON
          // boundary). It and clearIcon both write the icon and are mutually exclusive.
          if (iconEmojiId !== undefined) {
            if (typeof iconEmojiId !== 'string' || !/^[1-9][0-9]*$/.test(iconEmojiId)) {
              res.status(400).json({ error: 'iconEmojiId must be a numeric string' });
              return;
            }
            if (clearIcon !== undefined) {
              res.status(400).json({ error: 'iconEmojiId and clearIcon are mutually exclusive' });
              return;
            }
          }

          const topic = await client.editForumTopic(req.params.id, topicId, {
            title,
            closed,
            hidden,
            clearIcon,
            iconEmojiId,
          });
          res.json(topic);
        } catch (e) {
          logger.error(`Error editing forum topic: ${String(e)}`);
          res.status(500).json({ error: String(e) });
        }
      })();
    }
  );

  /**
   * POST /chats/:id/topics/:topicId/closed - Open/close a forum topic
   */
  router.post(
    '/chats/:id/topics/:topicId/closed',
    requireSending,
    (req: Request, res: Response): void => {
      void (async () => {
        try {
          const topicId = topicGuard(req, res);
          if (topicId === null) return;
          if (typeof req.body.closed !== 'boolean') {
            res.status(400).json({ error: 'closed must be a boolean' });
            return;
          }

          const topic = await client.toggleForumTopicClosed(
            req.params.id,
            topicId,
            req.body.closed
          );
          res.json(topic);
        } catch (e) {
          logger.error(`Error toggling forum topic closed: ${String(e)}`);
          res.status(500).json({ error: String(e) });
        }
      })();
    }
  );

  /**
   * POST /chats/:id/topics/:topicId/pinned - Pin/unpin a forum topic
   */
  router.post(
    '/chats/:id/topics/:topicId/pinned',
    requireSending,
    (req: Request, res: Response): void => {
      void (async () => {
        try {
          const topicId = topicGuard(req, res);
          if (topicId === null) return;
          if (typeof req.body.pinned !== 'boolean') {
            res.status(400).json({ error: 'pinned must be a boolean' });
            return;
          }

          const topic = await client.toggleForumTopicPinned(
            req.params.id,
            topicId,
            req.body.pinned
          );
          res.json(topic);
        } catch (e) {
          logger.error(`Error toggling forum topic pinned: ${String(e)}`);
          res.status(500).json({ error: String(e) });
        }
      })();
    }
  );

  /**
   * DELETE /chats/:id/topics/:topicId - Delete a forum topic and all its history
   * NOTE: topicId is in the path because the MCP server sends no body on DELETE.
   */
  router.delete(
    '/chats/:id/topics/:topicId',
    requireSending,
    (req: Request, res: Response): void => {
      void (async () => {
        try {
          const topicId = topicGuard(req, res);
          if (topicId === null) return;

          const result = await client.deleteForumTopic(req.params.id, topicId);
          res.json(result);
        } catch (e) {
          logger.error(`Error deleting forum topic: ${String(e)}`);
          res.status(500).json({ error: String(e) });
        }
      })();
    }
  );

  /**
   * POST /chats/:id/forum-settings - Toggle forum mode for a supergroup (owner only)
   */
  // CONTRACT: http.telegram-connector.chats-forum-settings.v1
  router.post('/chats/:id/forum-settings', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        if (!client.isClientConnected()) {
          res.status(503).json({ error: 'Not connected to Telegram' });
          return;
        }

        const { isForum, threadsMode } = req.body;
        if (typeof isForum !== 'boolean') {
          res.status(400).json({ error: 'isForum must be a boolean' });
          return;
        }
        if (threadsMode !== undefined && threadsMode !== 'list' && threadsMode !== 'tabs') {
          res.status(400).json({ error: "threadsMode must be 'list' or 'tabs'" });
          return;
        }

        const result = await client.updateForumSettings(req.params.id, isForum, threadsMode);
        res.json(result);
      } catch (e) {
        logger.error(`Error updating forum settings: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * PATCH /chats/:id/title - Change the chat title
   */
  // CONTRACT: http.telegram-connector.chats-title.v1
  router.patch('/chats/:id/title', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        if (!client.isClientConnected()) {
          res.status(503).json({ error: 'Not connected to Telegram' });
          return;
        }

        const { title } = req.body;
        if (typeof title !== 'string' || !title.trim()) {
          res.status(400).json({ error: 'Missing title' });
          return;
        }

        const result = await client.setChatTitle(req.params.id, title);
        res.json(result);
      } catch (e) {
        logger.error(`Error setting chat title: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * PATCH /chats/:id/description - Change the chat description ('' clears it)
   */
  // CONTRACT: http.telegram-connector.chats-description.v1
  router.patch('/chats/:id/description', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        if (!client.isClientConnected()) {
          res.status(503).json({ error: 'Not connected to Telegram' });
          return;
        }

        const { description } = req.body;
        if (typeof description !== 'string') {
          res.status(400).json({ error: 'description must be a string' });
          return;
        }

        const result = await client.setChatDescription(req.params.id, description);
        res.json(result);
      } catch (e) {
        logger.error(`Error setting chat description: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * PATCH /chats/:id/photo - Change the chat photo/video
   */
  // CONTRACT: http.telegram-connector.chats-photo.v1
  router.patch('/chats/:id/photo', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        if (!client.isClientConnected()) {
          res.status(503).json({ error: 'Not connected to Telegram' });
          return;
        }

        const { filePath, type } = req.body;
        if (typeof filePath !== 'string' || !filePath.trim()) {
          res.status(400).json({ error: 'Missing filePath' });
          return;
        }
        if (type !== undefined && type !== 'photo' && type !== 'video') {
          res.status(400).json({ error: "type must be 'photo' or 'video'" });
          return;
        }

        const result = await client.setChatPhoto(req.params.id, filePath, type);
        res.json(result);
      } catch (e) {
        logger.error(`Error setting chat photo: ${String(e)}`);
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * GET /messages/:chatId - Get messages for a chat
   */
  // CONTRACT: http.telegram-connector.messages-list.v1
  router.get('/messages/:chatId', (req: Request, res: Response): void => {
    void (async (): Promise<void> => {
      try {
        if (!client.isClientConnected()) {
          res.status(503).json({ error: 'Not connected to Telegram' });
          return;
        }

        const { chatId } = req.params;
        const limit = parseInt(req.query.limit as string) || 100;
        const offsetId = req.query.offsetId ? parseInt(req.query.offsetId as string) : undefined;

        const messages = await client.getMessages(chatId, limit, offsetId);
        res.json({ messages });
      } catch (error) {
        if (respondRateLimit(res, error)) return;
        logger.error(`Error getting messages: ${String(error)}`);
        res.status(500).json({ error: 'Failed to get messages' });
      }
    })();
  });

  /**
   * POST /messages/deleted - Which of {chatId, messageIds} (max 100) are gone
   * NOTE: Must be registered BEFORE /messages/:chatId POST route
   */
  router.post('/messages/deleted', (req: Request, res: Response): void => {
    void (async (): Promise<void> => {
      try {
        const { chatId, messageIds } = req.body || {};
        if (
          typeof chatId !== 'string' ||
          !Array.isArray(messageIds) ||
          messageIds.length === 0 ||
          messageIds.length > 100 ||
          !messageIds.every(id => Number.isInteger(id) && id > 0)
        ) {
          res.status(400).json({ error: 'chatId and 1-100 integer messageIds required' });
          return;
        }
        res.json({ deleted: await client.findDeletedMessages(chatId, messageIds) });
      } catch (error) {
        if (respondRateLimit(res, error)) return;
        logger.error(`Error checking deleted messages: ${String(error)}`);
        res.status(500).json({ error: 'Failed to check deleted messages' });
      }
    })();
  });

  /**
   * Fetch the exact message when repairing a previously failed media download.
   */
  // CONTRACT: http.telegram-connector.messages-single.v1
  router.get('/messages/single/:chatId/:msgId', (req: Request, res: Response): void => {
    void (async () => {
      const messageId = Number(req.params.msgId);
      if (!Number.isSafeInteger(messageId) || messageId <= 0) {
        res.status(400).json({ error: 'Invalid message ID' });
        return;
      }
      if (!client.isClientConnected()) {
        res.status(503).json({ error: 'Not connected to Telegram' });
        return;
      }
      try {
        const message = await client.getMessage(req.params.chatId, messageId);
        if (!message) {
          res.status(404).json({ error: 'Message not found' });
          return;
        }
        res.json({ message });
      } catch (error) {
        if (respondRateLimit(res, error)) return;
        res
          .status(isTelegramDownloadTimeout(error) ? 504 : 502)
          .json({ error: 'Failed to get message' });
      }
    })();
  });

  /**
   * POST /messages/search - Search messages
   * NOTE: Must be registered BEFORE /messages/:chatId POST route
   */
  router.post('/messages/search', (req: Request, res: Response): void => {
    void (async () => {
      try {
        const { query, chatId, limit, threadId, offsetId } = req.body;
        if (query === undefined || query === null) {
          res.status(400).json({ error: 'Missing query' });
          return;
        }
        const parsedThreadId =
          threadId !== undefined && threadId !== null ? Number(threadId) : undefined;
        if (
          parsedThreadId !== undefined &&
          (!Number.isInteger(parsedThreadId) || parsedThreadId <= 0)
        ) {
          res.status(400).json({ error: 'threadId must be a positive integer' });
          return;
        }

        const parsedOffsetId =
          offsetId !== undefined && offsetId !== null ? Number(offsetId) : undefined;
        if (
          parsedOffsetId !== undefined &&
          (!Number.isInteger(parsedOffsetId) || parsedOffsetId <= 0)
        ) {
          res.status(400).json({ error: 'offsetId must be a positive integer' });
          return;
        }

        const results = await client.searchMessages(
          String(query),
          chatId,
          limit || 20,
          parsedThreadId,
          parsedOffsetId
        );
        res.json({ results });
      } catch (e) {
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * GET /messages/reactors/:chatId/:msgId - Per-reactor identity for a message.
   * Returns `{total, reactors: [{emoji, userId, displayName, mine}]}`. Used by
   * the dashboard's "who reacted?" tooltip when the user hovers/clicks a
   * reaction badge.
   *
   * `total` is Telegram's own count for the whole message and is authoritative
   * even when `reactors` is shorter: the list is paged at 100 per Telegram
   * call and `limit` (default 100) bounds how many pages we walk.
   */
  // CONTRACT: http.telegram-connector.messages-reactors.v1
  router.get('/messages/reactors/:chatId/:msgId', (req: Request, res: Response): void => {
    void (async () => {
      try {
        const msgId = parseInt(req.params.msgId, 10);
        const limit = parseInt((req.query.limit as string) || '100', 10);
        if (Number.isNaN(msgId)) {
          res.status(400).json({ error: 'Bad msgId' });
          return;
        }
        const result = await client.getReactionUsers(req.params.chatId, msgId, limit);
        res.json({ reactors: result?.reactors || [], total: result?.total || 0 });
      } catch (e) {
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * POST /messages/react - Add or clear an emoji reaction on a message
   */
  // CONTRACT: http.telegram-connector.messages-react.v1
  router.post('/messages/react', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        const { chatId, messageId, emoji } = req.body as {
          chatId?: string;
          messageId?: number | string;
          emoji?: string;
        };
        if (!chatId || messageId === undefined || messageId === null) {
          res.status(400).json({ error: 'Missing chatId or messageId' });
          return;
        }
        const msgId = typeof messageId === 'string' ? parseInt(messageId, 10) : messageId;
        const ok = await client.reactToMessage(chatId, msgId, emoji || null);
        res.json({ reacted: ok, emoji: emoji || null });
      } catch (e) {
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * Polls (DGX-2081). The console shows the real recuento and lets the operator
   * vote and create polls; before this the connector dropped Telegram's poll
   * counts on ingest and exposed no vote/send path, so messages+ showed every
   * option at 0. Results are read live (messages.getPollResults) because
   * Telegram only ships counts with a message when they are viewable.
   */
  // CONTRACT: http.telegram-connector.poll-results.v1 — GET /poll/results?chatId=&msgId= →
  //   {question, options:[{text, voters|null, chosen}], totalVoters|null, multiple, closed}
  router.get('/poll/results', (req: Request, res: Response): void => {
    void (async () => {
      const chatId = String(req.query.chatId ?? '');
      const msgId = /^[1-9]\d{0,9}$/.test(String(req.query.msgId ?? ''))
        ? Number(req.query.msgId)
        : 0;
      if (!TELEGRAM_PEER_RE.test(chatId) || msgId === 0) {
        res.status(400).json({ error: 'Invalid chatId or msgId', failureClass: 'invalid_request' });
        return;
      }
      try {
        res.json(await client.pollResults(chatId, msgId));
      } catch (e) {
        if (e instanceof MessageMutationError) mutationErrorResponse(res, e);
        else if (!respondRateLimit(res, e)) {
          logger.error(`Error reading poll results ${chatId}/${msgId}: ${String(e)}`);
          res
            .status(502)
            .json({ error: 'Failed to read poll results', failureClass: 'connector_error' });
        }
      }
    })();
  });

  // CONTRACT: http.telegram-connector.poll-vote.v1 — body {chatId, messageId, options:[0-based indices]}
  //   (the complete selection; [] retracts) → {voted, retracted}
  router.post('/poll/vote', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      // Declared before the try so the catch can name the failing chat/message (DGX-2081).
      const body = (req.body ?? {}) as Record<string, unknown>;
      const chatId = String(body.chatId ?? '');
      const messageId = parseTopicId(body.messageId);
      try {
        const raw = body.options;
        const options = Array.isArray(raw) ? raw : [];
        if (
          !TELEGRAM_PEER_RE.test(chatId) ||
          messageId === null ||
          !Array.isArray(raw) ||
          options.some(
            o => !Number.isInteger(o) || (o as number) < 0 || (o as number) > 2147483647
          ) ||
          new Set(options).size !== options.length
        ) {
          res.status(400).json({
            error: 'chatId, messageId and options (unique 0-based indices) are required',
            failureClass: 'invalid_request',
          });
          return;
        }
        res.json(await client.votePoll(chatId, messageId, options as number[]));
      } catch (e) {
        if (e instanceof MessageMutationError) mutationErrorResponse(res, e);
        else if (!respondRateLimit(res, e)) {
          logger.error(`Error voting poll ${chatId}/${messageId}: ${String(e)}`);
          res
            .status(502)
            .json({ error: 'Failed to vote in the poll', failureClass: 'connector_error' });
        }
      }
    })();
  });

  // CONTRACT: http.telegram-connector.contact-send.v1 — body {chatId, displayName, phone,
  //   topicId?} → {sent, messageId}
  router.post('/contact', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const chatId = String(body.chatId ?? '');
      try {
        const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
        const phone = typeof body.phone === 'string' ? body.phone.replace(/[\s().-]/g, '') : '';
        if (!TELEGRAM_PEER_RE.test(chatId) || !displayName || !/^\+?\d{8,15}$/.test(phone)) {
          res.status(400).json({
            error: 'chatId, displayName and phone are required',
            failureClass: 'invalid_request',
          });
          return;
        }
        const topicId = parseTopicId(body.topicId) ?? undefined;
        const messageId = await client.sendContact(chatId, displayName, phone, topicId);
        res.json({ sent: true, messageId });
      } catch (e) {
        if (!respondRateLimit(res, e)) {
          logger.error(`Error sending contact to ${chatId}: ${String(e)}`);
          res
            .status(502)
            .json({ error: 'Failed to send the contact', failureClass: 'connector_error' });
        }
      }
    })();
  });

  // CONTRACT: http.telegram-connector.poll-send.v1 — body {chatId, question, options:[string],
  //   multiple?, topicId?} → {sent, messageId}
  router.post('/poll', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      // Declared before the try so the catch can name the failing chat (DGX-2081).
      const body = (req.body ?? {}) as Record<string, unknown>;
      const chatId = String(body.chatId ?? '');
      try {
        const question = typeof body.question === 'string' ? body.question.trim() : '';
        const raw = body.options;
        const options = Array.isArray(raw) ? raw.filter(o => typeof o === 'string') : [];
        const topicId = parseTopicId(body.topicId) ?? undefined;
        if (
          !TELEGRAM_PEER_RE.test(chatId) ||
          !question ||
          options.length < 2 ||
          options.length > 12 ||
          new Set(options).size !== options.length
        ) {
          res.status(400).json({
            error: 'chatId, question and 2-12 unique options are required',
            failureClass: 'invalid_request',
          });
          return;
        }
        const messageId = await client.sendPoll(
          chatId,
          question,
          options,
          body.multiple === true,
          topicId
        );
        res.json({ sent: true, messageId });
      } catch (e) {
        if (e instanceof MessageMutationError) mutationErrorResponse(res, e);
        else if (!respondRateLimit(res, e)) {
          logger.error(`Error sending poll to ${chatId}: ${String(e)}`);
          res
            .status(502)
            .json({ error: 'Failed to send the poll', failureClass: 'connector_error' });
        }
      }
    })();
  });

  /**
   * POST /messages/edit - Edit one of our own text messages.
   * NOTE: Must be registered BEFORE the POST /messages/:chatId route.
   *
   * The edit is recorded through telegram.MessageEdited (telegram-sync writes
   * the row); `published` says whether that event left. An unchanged text
   * (MESSAGE_NOT_MODIFIED) is an idempotent 200 with nothing to record.
   */
  // CONTRACT: http.telegram-connector.messages-edit.v1 — body {chatId, messageId, content, actor?}, 200 {edited, messageId, chatId, editedAt, unchanged, published}
  router.post('/messages/edit', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        const body =
          req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>)
            : {};
        const chatId =
          typeof body.chatId === 'string' || typeof body.chatId === 'number'
            ? String(body.chatId).trim()
            : '';
        const messageId = parseTopicId(body.messageId);
        const content = typeof body.content === 'string' ? body.content : '';
        if (!TELEGRAM_PEER_RE.test(chatId) || messageId === null || !content.trim()) {
          res.status(400).json({
            error:
              'Missing chatId (Telegram id or @username), messageId (positive integer) or content',
            failureClass: 'invalid_request',
          });
          return;
        }
        if (!client.isClientConnected()) {
          res
            .status(503)
            .json({ error: 'Not connected to Telegram', failureClass: 'disconnected' });
          return;
        }
        const actor = actorFromBody(body.actor);
        const result = await client.editMessage(chatId, messageId, content);
        const published = result.unchanged
          ? false
          : (options.publishMessageEdited?.({
              conversationId: result.conversationId,
              telegramMessageId: String(messageId),
              content,
              editedAt: result.editedAt,
              isOutbound: true,
              source: 'connector',
              ...(actor ? { actor } : {}),
            }) ?? false);
        res.json({
          edited: true,
          messageId,
          chatId: result.conversationId,
          editedAt: result.editedAt.toISOString(),
          unchanged: result.unchanged,
          published,
        });
      } catch (e) {
        mutationErrorResponse(res, e);
      }
    })();
  });

  const messageAction =
    (action: 'read' | 'pin' | 'report') => async (req: Request, res: Response) => {
      const { chatId, msgId } = req.params;
      const messageId = /^[1-9]\d{0,9}$/.test(msgId) ? Number(msgId) : 0;
      const { pin, option = '', comment = '' } = req.body ?? {};
      if (
        !/^-?\d{1,16}$/.test(chatId) ||
        !Number.isSafeInteger(Number(chatId)) ||
        messageId === 0 ||
        messageId > 2147483647 ||
        (action === 'pin' && typeof pin !== 'boolean') ||
        (action === 'report' &&
          (typeof option !== 'string' ||
            !/^[A-Za-z0-9_-]{0,1024}$/.test(option) ||
            typeof comment !== 'string' ||
            comment.length > 500))
      ) {
        res.status(400).json({ error: 'Invalid message action', failureClass: 'invalid_request' });
        return;
      }
      try {
        if (action === 'read') {
          res.json(await client.messageActions(chatId, messageId));
          return;
        }
        const result =
          action === 'pin'
            ? { pinned: await client.messagePin(chatId, messageId, pin) }
            : await client.reportMessage(
                chatId,
                messageId,
                Buffer.from(option, 'base64url'),
                comment
              );
        if ('pinned' in result && result.pinned !== pin) {
          res.status(502).json({
            error: 'Telegram has not confirmed the new pin state',
            failureClass: 'not_confirmed',
          });
          return;
        }
        if ('pinned' in result || result.step === 'reported') {
          logger.info(
            { chatId, messageId, actor: actorFromBody(req.body?.actor), action },
            'Telegram message action confirmed'
          );
        }
        res.json(result);
      } catch (e) {
        if (e instanceof MessageMutationError) mutationErrorResponse(res, e);
        else if (!respondRateLimit(res, e)) {
          const timeout = isTelegramDownloadTimeout(e);
          res.status(timeout ? 504 : 422).json({
            error: timeout
              ? 'Telegram did not confirm the action in time'
              : 'Telegram refused this message action',
            failureClass: timeout ? 'not_confirmed' : 'action_forbidden',
          });
        }
      }
    };
  // CONTRACT: http.telegram-connector.message-actions.v1
  router.get('/messages/:chatId/:msgId/actions', messageAction('read'));
  // CONTRACT: http.telegram-connector.messages-pin.v1
  router.post('/messages/:chatId/:msgId/pin', requireSending, messageAction('pin'));
  // CONTRACT: http.telegram-connector.messages-report.v1
  router.post('/messages/:chatId/:msgId/report', requireSending, messageAction('report'));

  /**
   * POST /messages/callback - Click a Telegram inline callback button.
   */
  // CONTRACT: http.telegram-connector.messages-callback.v1
  router.post('/messages/callback', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        if (!client.isClientConnected()) {
          res
            .status(503)
            .json({ error: 'Not connected to Telegram', failureClass: 'disconnected' });
          return;
        }
        const { chatId, messageId, data, dataB64, timeoutMs, fireAndForget } = req.body as {
          chatId?: string;
          messageId?: number | string;
          data?: string;
          dataB64?: string;
          timeoutMs?: number | string;
          fireAndForget?: boolean;
        };
        // dataB64 alone is enough: binary callback_data has no text form.
        if (
          !chatId ||
          messageId === undefined ||
          messageId === null ||
          (data === undefined && dataB64 === undefined)
        ) {
          res.status(400).json({ error: 'Missing chatId, messageId or data' });
          return;
        }
        const msgId = typeof messageId === 'string' ? Number(messageId) : messageId;
        if (!Number.isInteger(msgId) || msgId <= 0) {
          res.status(400).json({ error: 'messageId must be a positive integer' });
          return;
        }
        const timeout =
          timeoutMs !== undefined && timeoutMs !== null && timeoutMs !== ''
            ? Number(timeoutMs)
            : undefined;
        if (timeout !== undefined && (!Number.isInteger(timeout) || timeout <= 0)) {
          res.status(400).json({ error: 'timeoutMs must be a positive integer' });
          return;
        }
        const answer = await client.clickCallbackButton(chatId, msgId, String(data ?? ''), {
          ...(timeout ? { timeoutMs: timeout } : {}),
          ...(dataB64 ? { dataB64: String(dataB64) } : {}),
          fireAndForget: fireAndForget === true,
        });
        res.json({ clicked: true, answer });
      } catch (e) {
        logger.error(`Error clicking callback button: ${String(e)}`);
        const rpcText = String((e as { text?: unknown } | null)?.text ?? '');
        const timedOut =
          e instanceof Error
            ? /timeout/i.test(e.name) ||
              /timeout/i.test(rpcText) ||
              /BOT_RESPONSE_TIMEOUT/.test(rpcText)
            : false;
        res
          .status(timedOut ? 504 : 500)
          .json({ error: String(e), ...(timedOut ? { failureClass: 'provider_timeout' } : {}) });
      }
    })();
  });

  /**
   * POST /messages/forward - Forward a message
   */
  // CONTRACT: http.telegram-connector.messages-forward.v1
  router.post('/messages/forward', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        const { fromChatId, messageId, toChatId, threadId } = req.body as {
          fromChatId?: string;
          messageId?: string | number;
          toChatId?: string;
          threadId?: string | number;
        };
        if (!fromChatId || !messageId || !toChatId) {
          res.status(400).json({ error: 'Missing fields' });
          return;
        }
        const toThreadId =
          threadId !== undefined && threadId !== null ? parseTopicId(threadId) : undefined;
        if (threadId !== undefined && threadId !== null && toThreadId === null) {
          res.status(400).json({ error: 'threadId must be a positive integer' });
          return;
        }
        await client.forwardMessage(
          fromChatId,
          Number(messageId),
          toChatId,
          toThreadId ?? undefined
        );
        res.json({ forwarded: true });
      } catch (e) {
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * POST /messages/media/send - Send a file
   */
  // CONTRACT: http.telegram-connector.messages-media-send.v1
  router.post('/messages/media/send', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        const {
          chatId,
          filePath,
          caption,
          voiceNote,
          videoNote,
          video,
          sticker,
          fileName,
          mimeType,
          replyTo,
          threadId,
        } = req.body as {
          chatId?: string;
          filePath?: string;
          caption?: string;
          voiceNote?: boolean;
          videoNote?: boolean;
          video?: boolean;
          sticker?: boolean;
          fileName?: string;
          mimeType?: string;
          replyTo?: string | number;
          threadId?: string | number;
        };
        if (!chatId || !filePath) {
          res.status(400).json({ error: 'Missing chatId or filePath' });
          return;
        }
        const parsedReplyTo =
          replyTo !== undefined && replyTo !== null ? parseTopicId(replyTo) : undefined;
        if (replyTo !== undefined && replyTo !== null && parsedReplyTo === null) {
          res.status(400).json({ error: 'replyTo must be a positive integer' });
          return;
        }
        const parsedThreadId =
          threadId !== undefined && threadId !== null ? parseTopicId(threadId) : undefined;
        if (threadId !== undefined && threadId !== null && parsedThreadId === null) {
          res.status(400).json({ error: 'threadId must be a positive integer' });
          return;
        }
        await client.sendFile(chatId, filePath, {
          caption,
          voiceNote,
          videoNote,
          video,
          sticker,
          fileName,
          mimeType,
          replyTo: parsedReplyTo ?? undefined,
          threadId: parsedThreadId ?? undefined,
        });
        res.json({ sent: true });
      } catch (e) {
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * POST /messages/media/group - Send 2-10 images as one native Telegram album.
   */
  // CONTRACT: http.telegram-connector.messages-media-group.v1
  router.post('/messages/media/group', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        const { chatId, attachments, replyTo, threadId } = req.body as {
          chatId?: string;
          attachments?: Array<{
            filePath?: string;
            name?: string;
            mimeType?: string;
            caption?: string;
          }>;
          replyTo?: string | number;
          threadId?: string | number;
        };
        if (!chatId || !Array.isArray(attachments)) {
          res.status(400).json({ error: 'Missing chatId or attachments' });
          return;
        }
        if (attachments.length < 2 || attachments.length > 10) {
          res.status(400).json({ error: 'attachments must contain between 2 and 10 images' });
          return;
        }
        if (
          attachments.some(
            item =>
              !item ||
              typeof item.filePath !== 'string' ||
              !item.filePath ||
              (item.mimeType !== undefined && !item.mimeType.toLowerCase().startsWith('image/'))
          )
        ) {
          res.status(400).json({ error: 'Every attachment must be an image with a filePath' });
          return;
        }
        const parsedReplyTo =
          replyTo !== undefined && replyTo !== null ? parseTopicId(replyTo) : undefined;
        if (replyTo !== undefined && replyTo !== null && parsedReplyTo === null) {
          res.status(400).json({ error: 'replyTo must be a positive integer' });
          return;
        }
        const parsedThreadId =
          threadId !== undefined && threadId !== null ? parseTopicId(threadId) : undefined;
        if (threadId !== undefined && threadId !== null && parsedThreadId === null) {
          res.status(400).json({ error: 'threadId must be a positive integer' });
          return;
        }
        const messageIds = await client.sendImageGroup(
          chatId,
          attachments.map(item => ({
            filePath: item.filePath as string,
            caption: item.caption,
          })),
          {
            replyTo: parsedReplyTo ?? undefined,
            threadId: parsedThreadId ?? undefined,
          }
        );
        res.json({ sent: true, messageId: messageIds[0] ?? null, messageIds });
      } catch (e) {
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * POST /messages/voice - Send a voice note from base64 audio bytes.
   */
  router.post('/messages/voice', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        const { chatId, audioBase64, caption, mimeType, voiceNote } = req.body as {
          chatId?: string;
          audioBase64?: string;
          caption?: string;
          mimeType?: string;
          voiceNote?: boolean;
        };
        if (!chatId || !audioBase64) {
          res.status(400).json({ error: 'Missing chatId or audioBase64' });
          return;
        }
        const audio = Buffer.from(audioBase64, 'base64');
        await client.sendFile(chatId, audio, {
          caption,
          voiceNote: voiceNote !== false,
        });
        res.json({ sent: true, mimeType: mimeType || 'audio/ogg' });
      } catch (e) {
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  /**
   * POST /messages/read/:chatId - Mark chat as read (or only a forum topic with
   * the optional body {topicId}, DGX-2366)
   */
  // CONTRACT: http.telegram-connector.messages-read.v1
  router.post('/messages/read/:chatId', (req: Request, res: Response): void => {
    // Both optional, both a positive message id. upTo reads only up to that message (MSG-42).
    const ids: { topicId?: number; upTo?: number } = {};
    for (const field of ['topicId', 'upTo'] as const) {
      const raw = (req.body as Record<string, unknown> | undefined)?.[field];
      if (raw === undefined || raw === null) continue;
      const parsed = parseTopicId(raw);
      if (parsed === null) {
        res.status(400).json({ error: `Invalid ${field}` });
        return;
      }
      ids[field] = parsed;
    }
    client
      .markAsRead(req.params.chatId, ids.topicId, ids.upTo)
      .then(() => res.json({ markedAsRead: true }))
      .catch(error => res.status(500).json({ error: String(error) }));
  });

  /**
   * GET /messages/media/:chatId/:msgId - Download media
   */
  // CONTRACT: http.telegram-connector.messages-media-download.v1
  router.get(
    '/messages/media/:chatId/:msgId',
    downloadRoute(
      req => client.downloadMedia(req.params.chatId, parseInt(req.params.msgId)),
      'No media'
    )
  );

  /** GET /peers/:id/photo - Download a peer's profile photo. */
  // CONTRACT: http.telegram-connector.peers-photo.v1
  router.get('/peers/:id/photo', (req: Request, res: Response): void => {
    if (!client.isClientConnected()) {
      res.status(503).json({ error: 'Not connected to Telegram' });
      return;
    }
    downloadRoute(
      request => client.downloadPeerPhoto(request.params.id),
      'No photo',
      'image/jpeg'
    )(req, res);
  });

  /**
   * GET /peers/:id/photos?limit=N - Download up to N profile photos of a user
   * (INFRA-1655), most recent first: photos[0] is the current profile photo.
   * The bot Sauvage audits every visible photo, not just the main one.
   */
  // CONTRACT: http.telegram-connector.peers-photos.v1
  router.get('/peers/:id/photos', (req: Request, res: Response): void => {
    if (!client.isClientConnected()) {
      res.status(503).json({ error: 'Not connected to Telegram' });
      return;
    }
    const requested = Number.parseInt(String(req.query.limit ?? ''), 10);
    const limit = Number.isFinite(requested) ? Math.min(10, Math.max(1, requested)) : 5;
    void (async () => {
      try {
        const buffers = await client.downloadPeerPhotos(req.params.id, limit);
        if (!buffers.length) {
          res.status(404).json({ error: 'No photos' });
          return;
        }
        res.json({
          photos: buffers.map(b => ({ data: b.toString('base64'), size: b.length })),
          contentType: 'image/jpeg',
        });
      } catch (error) {
        // INFRA-1831: privacy is not "no photo" — the passer must tell them apart.
        if (isTelegramPhotoPrivacyError(error)) {
          res.status(403).json({ error: 'Photos not visible (privacy)' });
          return;
        }
        respondDownloadError(res, error);
      }
    })();
  });

  /**
   * GET /chats/:id/bot-commands - Comandos de los bots visibles en este chat
   * (DGX-1921). En un grupo, los de todos los bots del grupo; en un privado,
   * los del bot. `[]` si no hay bots.
   */
  // CONTRACT: http.telegram-connector.chats-bot-commands.v1
  router.get('/chats/:id/bot-commands', (req: Request, res: Response): void => {
    if (!client.isClientConnected()) {
      res.status(503).json({ error: 'Not connected to Telegram' });
      return;
    }
    void client
      .getBotCommands(req.params.id)
      .then(commands => res.json({ commands }))
      .catch(e => res.status(500).json({ error: String(e) }));
  });

  /**
   * POST /messages/:chatId - Send a message
   */
  // CONTRACT: http.telegram-connector.messages-send.v1
  router.post('/messages/:chatId', requireSending, (req: Request, res: Response): void => {
    void (async (): Promise<void> => {
      try {
        if (!client.isClientConnected()) {
          res.status(503).json({ error: 'Not connected to Telegram' });
          return;
        }

        const { chatId } = req.params;
        const body = req.body as {
          text?: string;
          topicId?: number | string;
          replyTo?: number | string;
        };
        const text = body.text;

        if (!text) {
          res.status(400).json({ error: 'Missing text in request body' });
          return;
        }

        let tid: number | undefined;
        if (body.topicId !== undefined && body.topicId !== null) {
          tid = Number(body.topicId);
          if (!Number.isInteger(tid) || tid <= 0) {
            res.status(400).json({ error: 'topicId must be a positive integer' });
            return;
          }
        }

        let replyTo: number | undefined;
        if (body.replyTo !== undefined && body.replyTo !== null) {
          const n = Number(body.replyTo);
          if (Number.isInteger(n) && n > 0) replyTo = n;
        }

        // CONTRACT: http.telegram-connector.send-idempotency.v1 — opt-in Idempotency-Key, replay + deduplicated, 409 idempotency_key_reused / send_outcome_uncertain, 503 idempotency_unavailable
        const { key, error: keyError } = readIdempotencyKey(req.headers, req.body);
        if (keyError) {
          res.status(400).json({ error: keyError, failureClass: 'invalid_request' });
          return;
        }
        if (key) {
          const outcome = await sendOnce(key, { chatId, text, topicId: tid, replyTo }, randomId =>
            client.sendMessage(chatId, text, tid, replyTo, randomId)
          );
          res.status(outcome.status).json(outcome.body);
          return;
        }

        const messageId = await client.sendMessage(chatId, text, tid, replyTo);
        res.json({ success: true, messageId });
      } catch (error) {
        logger.error(`Error sending message: ${String(error)}`);
        res.status(500).json({ error: 'Failed to send message' });
      }
    })();
  });

  /**
   * DELETE /messages/:chatId/:msgId - Delete a message
   */
  // CONTRACT: http.telegram-connector.messages-delete.v1
  router.delete('/messages/:chatId/:msgId', requireSending, (req: Request, res: Response): void => {
    void (async () => {
      try {
        await client.deleteMessage(req.params.chatId, parseInt(req.params.msgId));
        res.json({ deleted: true });
      } catch (e) {
        res.status(500).json({ error: String(e) });
      }
    })();
  });

  // Sticker packs (INFRA-2226, docs/stickers-api.md)
  const stickerRoute =
    (handler: (req: Request, res: Response) => Promise<void>) =>
    (req: Request, res: Response): void => {
      void (async () => {
        try {
          if (!client.isClientConnected()) {
            res.status(503).json({ error: 'Not connected to Telegram' });
            return;
          }
          if (req.params.id !== undefined && !STICKER_PACK_ID_RE.test(req.params.id)) {
            res
              .status(400)
              .json({ error: 'Invalid sticker pack id', failureClass: 'invalid_request' });
            return;
          }
          await handler(req, res);
        } catch (e) {
          if (String(e).includes('STICKERSET_INVALID')) {
            res.status(404).json({ error: 'Sticker pack not found', failureClass: 'not_found' });
            return;
          }
          moderationErrorResponse(res, e, 'stickers');
        }
      })();
    };

  const sendSticker = (res: Response, bytes: Buffer): void => {
    res.setHeader('Content-Type', stickerContentType(bytes));
    res.send(bytes);
  };

  // CONTRACT: http.telegram-connector.stickers-packs.v1
  router.get(
    '/stickers/packs',
    stickerRoute(async (_req, res) => {
      res.json({ platform: 'telegram', supported: true, packs: await client.listStickerPacks() });
    })
  );

  // CONTRACT: http.telegram-connector.stickers-pack.v1
  router.get(
    '/stickers/packs/:id',
    stickerRoute(async (req, res) => {
      res.json(await client.getStickerPack(req.params.id));
    })
  );

  // CONTRACT: http.telegram-connector.stickers-pack-icon.v1
  router.get(
    '/stickers/packs/:id/icon',
    stickerRoute(async (req, res) => {
      const bytes = await client.downloadStickerPackIcon(req.params.id);
      if (!bytes) {
        res.status(404).json({ error: 'Empty sticker pack', failureClass: 'not_found' });
        return;
      }
      sendSticker(res, bytes);
    })
  );

  // CONTRACT: http.telegram-connector.stickers-file.v1
  router.get(
    '/stickers/files/:fileId',
    stickerRoute(async (req, res) => {
      // Solo file ids: mtcute también aceptaría rutas `file:` y URLs.
      if (!/^[A-Za-z0-9_-]+$/.test(req.params.fileId)) {
        res.status(400).json({ error: 'Invalid sticker id', failureClass: 'invalid_request' });
        return;
      }
      sendSticker(res, await client.downloadSticker(req.params.fileId));
    })
  );

  // CONTRACT: http.telegram-connector.stickers-pack-install.v1 (POST instala, DELETE desinstala)
  for (const [method, installed] of [
    ['post', true],
    ['delete', false],
  ] as const) {
    router[method](
      '/stickers/packs/:id/install',
      requireSending,
      stickerRoute(async (req, res) => {
        await client.setStickerPackInstalled(req.params.id, installed);
        res.json({ id: req.params.id, installed });
      })
    );
  }

  /**
   * GET /session - Get session string
   */
  router.get('/session', (req: Request, res: Response) => {
    try {
      const sessionString = client.getSessionString();
      res.json({ sessionString });
    } catch (error) {
      logger.error(`Error getting session: ${String(error)}`);
      res.status(500).json({ error: 'Failed to get session' });
    }
  });

  return router;
}
