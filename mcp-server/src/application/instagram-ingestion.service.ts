/**
 * Instagram event ingestion — writes webhook events from the instagram-connector
 * directly to the unified messages table with platform='instagram'.
 *
 * This service intentionally does NOT go through the WhatsApp-centric
 * MessageIngestionService — IG payload shape is too different (DMs / comments /
 * mentions / story_mentions vs the WA wa_message_id / @g.us model). When the
 * 5-MCP split happens, this code moves to mcps/instagram/ and shares a
 * `@mcp-socialmedia/core` repository with the others.
 */
import { Pool } from 'pg';
import { requireAccount } from '../domain/account-registry';
import pino from 'pino';

export interface InstagramEvent {
  platform: 'instagram';
  account: string; // an instagram accountId of the account registry
  eventType: 'dm' | 'comment' | 'mention' | 'story_mention' | 'media' | 'unknown';
  senderId: string;
  senderUsername?: string;
  conversationId?: string;
  messageId?: string;
  text?: string;
  mediaId?: string;
  timestamp: string;
  /** Absent = INBOUND (webhook). OUTBOUND = our own send, published by the connector (DGX-1978). */
  direction?: 'INBOUND' | 'OUTBOUND';
  /** DGX-2028: peer's @username when senderId is our own account (reply sent from the phone). */
  peerUsername?: string;
}

export class InstagramIngestionService {
  private dbClient: Pool;
  private logger: pino.Logger;

  constructor(dbClient: Pool) {
    this.dbClient = dbClient;
    this.logger = pino({
      transport: { target: 'pino-pretty', options: { colorize: true } },
    });
  }

  async handleEvent(event: InstagramEvent): Promise<void> {
    try {
      // DB namespace declared by the registry (skirmshop → professional,
      // barbelpapis → personal today). An undeclared account is refused: it
      // used to be filed under 'personal' silently.
      const account = requireAccount('instagram', event.account).namespace;
      // DM events have a real message id and conversation; comments/mentions are
      // attached to a media post and we synthesise a conversation key per post.
      const ts = new Date(event.timestamp || new Date().toISOString());

      let convId: string;
      let convName: string | null;
      let convType: 'INDIVIDUAL' | 'GROUP';
      let messageType: string;
      let waMessageId: string;
      let content = event.text || '';

      const outbound = event.direction === 'OUTBOUND';
      if (event.eventType === 'dm') {
        convId = `ig_${event.account}_thread_${event.conversationId || event.senderId}`;
        // On our own send, senderId is US — naming the thread after ourselves
        // would overwrite the peer's name (COALESCE keeps it when null).
        // DGX-2028: a phone reply is INBOUND but senderId is also US — the connector
        // resolved the peer into peerUsername, which names the thread instead.
        convName = outbound ? null : event.peerUsername || event.senderUsername || event.senderId;
        convType = 'INDIVIDUAL';
        messageType = 'TEXT';
        waMessageId = event.messageId
          ? `ig_${event.account}_${event.messageId}`
          : `ig_${event.account}_${event.senderId}_${ts.getTime()}`;
      } else if (event.eventType === 'comment') {
        convId = `ig_${event.account}_post_${event.mediaId || 'unknown'}`;
        convName = `Post ${event.mediaId || ''}`.trim();
        convType = 'GROUP'; // comments stream — multiple users contribute
        messageType = 'COMMENT';
        waMessageId = event.messageId
          ? `ig_${event.account}_comment_${event.messageId}`
          : `ig_${event.account}_comment_${event.senderId}_${ts.getTime()}`;
      } else if (event.eventType === 'mention') {
        convId = `ig_${event.account}_mentions`;
        convName = 'Mentions';
        convType = 'GROUP';
        messageType = 'MENTION';
        waMessageId = `ig_${event.account}_mention_${event.mediaId || event.senderId}_${ts.getTime()}`;
        content = content || `mention by @${event.senderUsername || event.senderId}`;
      } else if (event.eventType === 'story_mention') {
        convId = `ig_${event.account}_story_mentions`;
        convName = 'Story mentions';
        convType = 'GROUP';
        messageType = 'STORY_MENTION';
        waMessageId = `ig_${event.account}_story_${event.mediaId || event.senderId}_${ts.getTime()}`;
        content = content || `story mention by @${event.senderUsername || event.senderId}`;
      } else if (event.eventType === 'media') {
        convId = `ig_${event.account}_media`;
        convName = `Instagram ${event.account} media`;
        convType = 'GROUP';
        messageType = 'MEDIA';
        waMessageId = event.mediaId
          ? `ig_${event.account}_media_${event.mediaId}`
          : `ig_${event.account}_media_${ts.getTime()}`;
        content = content || `instagram media ${event.mediaId || ''}`.trim();
      } else {
        this.logger.debug(`Skipping unknown IG event type: ${event.eventType}`);
        return;
      }

      // Scoped by Instagram account: the same IGSID seen by two accounts is two
      // participants. The bare `ig_<id>` key made the upsert below re-file the
      // participant under whichever account wrote last.
      const senderWaId = `ig_${event.account}_${event.senderId}`;
      const isGroup = convType === 'GROUP';
      const senderName = event.senderUsername || null;

      const metadata = {
        instagram_account: event.account,
        instagram_event_type: event.eventType,
        instagram_media_id: event.mediaId || null,
        instagram_sender_id: event.senderId,
        instagram_sender_username: event.senderUsername || null,
      };

      await this.dbClient.query(
        `INSERT INTO conversations (id, name, is_group, type, wa_chat_id, last_message_at, account)
         -- ::text casts: the NAS fork rekeyed these identity columns to text
         -- (migration 008_provider_identity_schema); a text literal must not be
         -- offered as an untyped parameter on a column that could still be uuid.
         VALUES ($1::text, $2, $3, $4, $1::text, $5, $6)
         ON CONFLICT (id) DO UPDATE SET
           -- DGX-2020: a DM webhook without a resolved username carries the numeric
           -- IGSID; it must never overwrite a real @username already on the thread.
           name = CASE
             WHEN EXCLUDED.name ~ '^[0-9]+$' AND conversations.name !~ '^[0-9]+$'
               THEN conversations.name
             ELSE COALESCE(EXCLUDED.name, conversations.name)
           END,
           account = EXCLUDED.account,
           last_message_at = GREATEST(conversations.last_message_at, EXCLUDED.last_message_at),
           updated_at = now()`,
        [convId, convName, isGroup, convType, ts, account]
      );

      await this.dbClient.query(
        `INSERT INTO participants (id, name, push_name, last_seen, account)
         VALUES ($1, $2::text, $2::text, now(), $3)
         ON CONFLICT (id) DO UPDATE SET
           name = COALESCE(EXCLUDED.name, participants.name),
           account = EXCLUDED.account,
           last_seen = now()`,
        [senderWaId, senderName, account]
      );

      await this.dbClient.query(
        `INSERT INTO conversation_participants (conversation_id, participant_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [convId, senderWaId]
      );

      const result = await this.dbClient.query(
        `INSERT INTO messages (
           wa_message_id, conversation_id, sender_wa_id, wa_timestamp,
           direction, content, message_type, is_forwarded, platform, metadata, account
         ) VALUES ($1, $2, $3, $4, $9, $5, $6, false, 'instagram', $7, $8)
         ON CONFLICT (wa_message_id) DO NOTHING`,
        [
          waMessageId,
          convId,
          senderWaId,
          ts,
          content,
          messageType,
          JSON.stringify(metadata),
          account,
          outbound ? 'OUTBOUND' : 'INBOUND',
        ]
      );

      if ((result.rowCount || 0) > 0) {
        this.logger.info(`IG ${event.eventType} stored: ${waMessageId} (${event.account})`);
      }
    } catch (error) {
      this.logger.error(`Failed to ingest IG event: ${error}`);
      // Fail the caller: the NAS event pipeline retries on rejection, and a
      // swallowed error here used to drop the message without a trace.
      throw error;
    }
  }
}
