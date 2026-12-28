"""Database module -- asyncpg pool, schema migration, CRUD helpers.
   Writes to unified messages/conversations/participants tables."""

import json
import logging
import os
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from uuid import UUID

import asyncpg

from sync import mapping

logger = logging.getLogger(__name__)

# Preserve PostgreSQL's native ID type when passing it back to asyncpg.
MessageId = int | UUID


def utc_timestamp(value: datetime) -> datetime:
    """The unified NAS tables store TIMESTAMP without time zone in UTC."""
    if value.tzinfo is not None:
        return value.astimezone(timezone.utc).replace(tzinfo=None)
    return value

# This sync instance serves exactly one account ("personal" by default,
# "professional" for the second instance). Non-personal row ids are namespaced
# ("<account>:<id>") so two Telegram accounts never merge in the shared tables.
ACCOUNT = os.environ.get("CONNECTOR_ACCOUNT", "personal")

MAX_TRANSCRIPTION_ATTEMPTS = int(os.environ.get("TRANSCRIPTION_MAX_ATTEMPTS", "3"))
# Seconds to wait after attempt 1, 2, ... before the sweep picks the row again;
# the last value repeats if MAX_TRANSCRIPTION_ATTEMPTS is raised past the list.
TRANSCRIPTION_RETRY_DELAYS = tuple(
    int(s) for s in os.environ.get("TRANSCRIPTION_RETRY_DELAYS", "60,300,900").split(",") if s.strip()
)


def account_key(raw_id: str) -> str:
    return raw_id if ACCOUNT == "personal" else f"{ACCOUNT}:{raw_id}"


# Only the telegram_sync_* tables are owned by telegram-sync; messages/conversations/participants already exist
SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS telegram_sync_state (
    chat_id BIGINT PRIMARY KEY,
    chat_title TEXT,
    last_message_id BIGINT DEFAULT 0,
    total_imported BIGINT DEFAULT 0,
    completed BOOLEAN DEFAULT FALSE,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS telegram_sync_deleted_chats (
    account TEXT,
    chat_id TEXT,
    done_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (account, chat_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_tg_transcription
ON messages ((metadata->>'transcription_status'))
WHERE platform = 'telegram'
  AND (metadata->>'needs_transcription')::text = 'true';
"""

ENSURE_CONVERSATION_SQL = """
INSERT INTO conversations (id, name, is_group, type, wa_chat_id, created_at, updated_at, last_message_at, account)
VALUES ($1, $2, $3, $4, $6, NOW(), NOW(), $5, $7)
ON CONFLICT (id) DO UPDATE SET
  name = COALESCE(EXCLUDED.name, conversations.name),
  last_message_at = GREATEST(conversations.last_message_at, EXCLUDED.last_message_at),
  updated_at = NOW()
WHERE conversations.name IS DISTINCT FROM
        COALESCE(EXCLUDED.name, conversations.name)
   OR conversations.last_message_at IS DISTINCT FROM
        GREATEST(conversations.last_message_at, EXCLUDED.last_message_at)
"""

ENSURE_PARTICIPANT_SQL = """
INSERT INTO participants (id, name, first_seen, last_seen, account)
VALUES ($1, $2, NOW(), NOW(), $3)
ON CONFLICT (id) DO UPDATE SET
  name = COALESCE(EXCLUDED.name, participants.name),
  last_seen = NOW()
"""

LINK_PARTICIPANT_SQL = """
INSERT INTO conversation_participants (conversation_id, participant_id)
VALUES ($1, $2)
ON CONFLICT DO NOTHING
"""

INSERT_MESSAGE_SQL = """
INSERT INTO messages (
    wa_message_id, conversation_id, sender_wa_id, wa_timestamp,
    direction, content, message_type, is_forwarded,
    reply_to_message_id, platform, metadata, account
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'telegram',$10,$11)
ON CONFLICT (wa_message_id) DO NOTHING
RETURNING id
"""

INSERT_ATTACHMENT_SQL = """
INSERT INTO attachments (
    message_id, file_type, mime_type, file_name, file_size,
    file_url, duration_seconds, width, height, caption
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
"""

GET_MESSAGE_ID_SQL = """
SELECT id FROM messages WHERE wa_message_id = $1
"""

_pool: asyncpg.Pool | None = None


async def create_pool() -> asyncpg.Pool:
    global _pool
    dsn = os.environ.get("DATABASE_URL", "postgresql://whatsappmcp:whatsappmcp@localhost:5432/whatsappmcp")
    _pool = await asyncpg.create_pool(dsn, min_size=2, max_size=5)
    logger.info("Database pool created")
    return _pool


async def get_pool() -> asyncpg.Pool:
    if _pool is None:
        return await create_pool()
    return _pool


async def init_schema(pool: asyncpg.Pool):
    async with pool.acquire() as conn:
        await conn.execute(SCHEMA_SQL)
    logger.info("Database schema initialized")


# Flags only: content stays. $3 NULL = a delete without channel id, i.e. a private
# chat or basic group (channel ids are below -10^12).
MARK_DELETED_SQL = """
UPDATE messages
   SET is_deleted = TRUE, deleted_at = NOW(), status = 'deleted', status_at = NOW()
 WHERE platform = 'telegram' AND account = $1 AND is_deleted IS NOT TRUE
   AND metadata->>'telegram_message_id' = ANY($2::text[])
   AND CASE WHEN $3::text IS NULL
            THEN (metadata->>'telegram_chat_id')::bigint > -1000000000000
            ELSE metadata->>'telegram_chat_id' = $3::text END
RETURNING wa_message_id
"""

LIVE_IDS_SQL = """
SELECT metadata->>'telegram_chat_id' AS chat_id,
       array_agg((metadata->>'telegram_message_id')::bigint) AS ids
  FROM messages
 WHERE platform = 'telegram' AND account = $1 AND is_deleted IS NOT TRUE
   AND metadata->>'telegram_chat_id' IS NOT NULL
   AND metadata->>'telegram_message_id' IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM telegram_sync_deleted_chats d
                    WHERE d.account = $1 AND d.chat_id = messages.metadata->>'telegram_chat_id')
 GROUP BY 1
"""


async def mark_deleted(pool: asyncpg.Pool, message_ids: list[int], chat_id: int | None) -> list[str]:
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            MARK_DELETED_SQL, ACCOUNT, [str(i) for i in message_ids],
            None if chat_id is None else str(chat_id),
        )
    marked = [r["wa_message_id"] for r in rows]
    if marked:
        logger.info("Marked deleted (%s): %s", len(marked), " ".join(marked))
    return marked


async def recover_stuck_transcriptions(pool: asyncpg.Pool, account: str) -> int:
    # Account-scoped: each sync worker only recovers its own account's stuck rows,
    # so a restart of one account never re-queues the other's in-flight work (DGX-2080).
    async with pool.acquire() as conn:
        result = await conn.execute(
            "UPDATE messages SET metadata = jsonb_set(metadata, '{transcription_status}', '\"pending\"') "
            "WHERE platform = 'telegram' AND account = $1 "
            "AND metadata->>'transcription_status' = 'processing'",
            account,
        )
    count = int(result.split()[-1]) if result else 0
    if count > 0:
        logger.info(f"Recovered {count} stuck transcriptions")
    return count


REQUEUE_STORED_MEDIA_SQL = """
UPDATE messages m SET metadata = (
  (m.metadata - 'transcription_next_attempt_at')
  || jsonb_build_object(
    'transcription_status', 'pending',
    'transcription_attempts', 0,
    'transcription_stored_requeue', true
  )
  || CASE WHEN m.metadata->>'transcription_error' LIKE '%Server error ''5%'
            OR m.metadata->>'transcription_error' LIKE '%Client error ''429%'
            OR m.metadata->>'transcription_error' LIKE '%timed out%'
       THEN jsonb_build_object('transcription_stored_requeue_server', true)
       ELSE '{}'::jsonb END
)
WHERE m.platform = 'telegram' AND m.account = $1
  AND (m.metadata->>'needs_transcription')::text = 'true'
  AND m.metadata->>'transcription_status' = 'failed'
  AND COALESCE((m.metadata->>'transcription_attempts')::int, 0) >= $2
  AND (
    ((m.metadata->>'transcription_error' = 'message_deleted'
      OR m.metadata->>'transcription_error' LIKE 'download:%')
     AND NOT (m.metadata ? 'transcription_stored_requeue'))
    OR
    ((m.metadata->>'transcription_error' LIKE '%Server error ''5%'
      OR m.metadata->>'transcription_error' LIKE '%Client error ''429%'
      OR m.metadata->>'transcription_error' LIKE '%timed out%')
     AND NOT (m.metadata ? 'transcription_stored_requeue_server'))
  )
  AND EXISTS (
    SELECT 1 FROM attachments a WHERE a.message_id = m.id
      AND COALESCE(NULLIF(BTRIM(a.file_url), ''), NULLIF(BTRIM(to_jsonb(a)->>'storage_key'), '')) IS NOT NULL
  )
"""


async def requeue_stored_media_transcriptions(pool: asyncpg.Pool, account: str) -> int:
    """One-time recovery per failure class: rows abandoned as message_deleted/
    download (connector lost the media) or by a transient STT backend error
    (HTTP 5xx/429/timeout) when their media is already stored can be transcribed
    from the stored file (DGX-2262)."""
    async with pool.acquire() as conn:
        result = await conn.execute(REQUEUE_STORED_MEDIA_SQL, account, MAX_TRANSCRIPTION_ATTEMPTS)
    count = int(result.split()[-1]) if result else 0
    if count > 0:
        logger.info(f"Requeued {count} failed transcriptions with stored media")
    return count


async def insert_message_ex(
    pool: asyncpg.Pool,
    telegram_message_id: int,
    chat_id: int,
    chat_title: str | None,
    chat_type: str,
    sender_id: int | None,
    sender_name: str | None,
    content: str | None,
    message_type: str,
    direction: str,
    timestamp,
    is_forwarded: bool = False,
    reply_to_message_id: int | None = None,
    topic_id: int | None = None,
    needs_transcription: bool = False,
    poll: dict | None = None,
    inline_keyboard: list | None = None,
    contact: dict | None = None,
) -> tuple[MessageId | None, bool]:
    """Insert a message into the unified table.

    Returns (message_id, is_new): is_new=True when this call actually created the
    row, False when it already existed (ON CONFLICT). Callers gate one-shot side
    effects (avatar/media pulls) on is_new to stay idempotent
    when realtime + history backfill see the same message."""
    # Storage timestamp of the keyboard snapshot (DGX-2452); compared as ISO text
    # with later keyboard edits so an older edit never overwrites a newer one.
    kb_at = mapping.iso_utc(timestamp if timestamp.tzinfo else timestamp.replace(tzinfo=timezone.utc))
    timestamp = utc_timestamp(timestamp)
    raw_conv_id = f"tg_{chat_id}"
    conv_id = account_key(raw_conv_id)
    wa_msg_id = account_key(f"tg_{chat_id}_{telegram_message_id}")
    sender_wa_id = account_key(f"tg_{sender_id}") if sender_id else None
    is_group = chat_type in ("group", "supergroup")
    conversation_type = "GROUP" if is_group else "INDIVIDUAL"
    reply_ref = account_key(f"tg_{chat_id}_{reply_to_message_id}") if reply_to_message_id else None

    metadata = {
        "telegram_chat_id": chat_id,
        "telegram_message_id": telegram_message_id,
        "chat_type": chat_type,
        "sender_name": sender_name,
    }
    if topic_id is not None:
        metadata["topic_id"] = topic_id
        metadata["thread_id"] = topic_id
    if needs_transcription:
        metadata["needs_transcription"] = True
        metadata["transcription_status"] = "pending"
        metadata["transcription_attempts"] = 0
    if poll:
        # Same shape the WhatsApp connector (PR-7) writes, so dgx-messages'
        # PollCard renders it. selectableCount: 0 = any number, 1 = single.
        metadata["poll"] = {
            "question": poll.get("question") or "",
            "options": [o for o in (poll.get("options") or []) if isinstance(o, str)],
            "selectableCount": 0 if poll.get("multiple") else 1,
        }
    if contact:
        # Same shape the WhatsApp connector writes (dgx-messages' contact card).
        metadata["contact"] = contact
    if inline_keyboard:
        # DGX-2452: inline keyboard of a bot message, storage shape (rows of
        # callback/url/unsupported buttons; dataB64 only). Absent = none known.
        metadata["inline_keyboard"] = inline_keyboard
        metadata["inline_keyboard_at"] = kb_at

    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute(ENSURE_CONVERSATION_SQL, conv_id, chat_title, is_group, conversation_type, timestamp, raw_conv_id, ACCOUNT)
            if sender_id:
                await conn.execute(ENSURE_PARTICIPANT_SQL, sender_wa_id, sender_name, ACCOUNT)
                await conn.execute(LINK_PARTICIPANT_SQL, conv_id, sender_wa_id)
            new_id = await conn.fetchval(
                INSERT_MESSAGE_SQL,
                wa_msg_id, conv_id, sender_wa_id, timestamp,
                direction.upper(), content, message_type.upper(),
                is_forwarded, reply_ref, json.dumps(metadata), ACCOUNT,
            )
            if new_id is not None:
                return new_id, True
            # ON CONFLICT — fetch existing id so callers (e.g. attachment writer) can still wire up
            existing = await conn.fetchval(GET_MESSAGE_ID_SQL, wa_msg_id)
            return existing, False


async def insert_message(pool: asyncpg.Pool, *args, **kwargs) -> MessageId | None:
    """Legacy ID-only view of insert_message_ex, with identical arguments."""
    msg_id, _is_new = await insert_message_ex(pool, *args, **kwargs)
    return msg_id


def social_account_id() -> str:
    """social_accounts id of this instance's account (ADR 0001): telegram:<account>."""
    return f"telegram:{ACCOUNT}"


# Edit of a stored message — the WhatsApp representation (connectors/
# whatsapp-web/src/message-mutations.ts markMessageEdited), no migration:
# content = new text, is_edited = true, the text it replaces appended to
# metadata.edit_history [{content, replaced_at, source, actor?}] (oldest
# first) and metadata.edited_at = the last edit. On the right-hand side of
# SET, `content` / `metadata` are the OLD values. Idempotent: the same text
# again (our edit + Telegram's echo, a replay) matches no row. An edit older
# than the recorded one (edited_at, same ISO form, compared as text) never
# overwrites it. Voice/audio rows are never touched: their content is the
# transcription, not a caption.
MARK_EDITED_SQL = """
UPDATE messages
   SET content = $3::text,
       is_edited = TRUE,
       metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
         'edit_history',
         COALESCE(metadata->'edit_history', '[]'::jsonb) || jsonb_build_array(
           jsonb_strip_nulls(jsonb_build_object(
             'content', content, 'replaced_at', $4::text,
             'source', $5::text, 'actor', $6::text))),
         'edited_at', $4::text)
 WHERE wa_message_id = $1::text AND account_id = $2::text AND platform = 'telegram'
   AND COALESCE(message_type, 'TEXT') NOT IN ('VOICE', 'AUDIO')
   AND content IS DISTINCT FROM $3::text
   AND (metadata->>'edited_at' IS NULL OR metadata->>'edited_at' <= $4::text)
RETURNING id
"""


# Keyboard-only change of a bot message (DGX-2452): Telegram dispatches it as
# an edit that may keep the same text, so it is not an edit of the row's text.
# Writes only metadata.inline_keyboard + metadata.inline_keyboard_at: content,
# is_edited and edit_history are untouched. No write when the snapshot did not
# change; [] never clears a row that had no keyboard recorded; an edit older
# than the stored inline_keyboard_at (same ISO form, text compare) is ignored;
# on equal timestamps the later arrival wins.
APPLY_KEYBOARD_SQL = """
UPDATE messages
   SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
         'inline_keyboard', $3::jsonb,
         'inline_keyboard_at', $4::text)
 WHERE wa_message_id = $1::text AND account_id = $2::text AND platform = 'telegram'
   AND metadata->'inline_keyboard' IS DISTINCT FROM $3::jsonb
   AND ($3::jsonb <> '[]'::jsonb OR metadata ? 'inline_keyboard')
   AND (metadata->>'inline_keyboard_at' IS NULL OR metadata->>'inline_keyboard_at' <= $4::text)
RETURNING id
"""


async def apply_keyboard_change(
    pool: asyncpg.Pool,
    chat_id: int,
    telegram_message_id: int,
    inline_keyboard: list,
    edited_at: str,
) -> MessageId | None:
    """Record a keyboard snapshot on the row of this account; the messages.id
    changed, or None when there is nothing to write (unknown row, unchanged,
    older edit, [] with no keyboard recorded)."""
    wa_msg_id = account_key(f"tg_{chat_id}_{telegram_message_id}")
    async with pool.acquire() as conn:
        row_id = await conn.fetchval(
            APPLY_KEYBOARD_SQL,
            wa_msg_id, social_account_id(), json.dumps(inline_keyboard), edited_at,
        )
    return row_id if row_id is not None else None


async def mark_message_edited(
    pool: asyncpg.Pool,
    chat_id: int,
    telegram_message_id: int,
    content: str,
    edited_at: str,
    source: str,
    actor: str | None = None,
) -> MessageId | None:
    """Record an edit on the row of this account; the messages.id changed, or
    None when there is nothing to do (unknown row, same text)."""
    wa_msg_id = account_key(f"tg_{chat_id}_{telegram_message_id}")
    async with pool.acquire() as conn:
        row_id = await conn.fetchval(
            MARK_EDITED_SQL,
            wa_msg_id, social_account_id(), content, edited_at, source, actor,
        )
    return row_id if row_id is not None else None


async def insert_attachment(
    pool: asyncpg.Pool,
    message_id: MessageId,
    file_type: str,
    mime_type: str | None,
    file_name: str | None,
    file_size: int | None,
    file_url: str | None,
    duration_seconds: int | None = None,
    width: int | None = None,
    height: int | None = None,
    caption: str | None = None,
) -> None:
    """Insert an attachment row pointing to a MinIO storage key (file_url)."""
    async with pool.acquire() as conn:
        await conn.execute(
            INSERT_ATTACHMENT_SQL,
            message_id, file_type, mime_type, file_name, file_size,
            file_url, duration_seconds, width, height, caption,
        )


async def attachment_exists_for_message(pool: asyncpg.Pool, message_id: MessageId) -> bool:
    async with pool.acquire() as conn:
        row = await conn.fetchrow("SELECT 1 FROM attachments WHERE message_id = $1 LIMIT 1", message_id)
    return row is not None


PENDING_MEDIA_SQL = """
SELECT m.id, m.message_type, m.metadata
FROM messages m
WHERE m.platform = 'telegram' AND m.account = $1
  AND lower(m.message_type) = ANY($2::text[])
  AND m.metadata ? 'telegram_chat_id' AND m.metadata ? 'telegram_message_id'
  AND COALESCE(m.metadata->>'media_status', '') NOT IN ('deleted', 'unavailable')
  AND COALESCE((m.metadata->>'media_next_retry')::double precision, 0) <= EXTRACT(EPOCH FROM NOW())
  AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id)
ORDER BY COALESCE((m.metadata->>'media_next_retry')::double precision, 0), m.wa_timestamp
LIMIT $3
"""


async def pending_media(pool: asyncpg.Pool, account: str, limit: int = 5) -> list[dict]:
    from sync.mapping import DOWNLOADABLE_TYPES
    async with pool.acquire() as conn:
        rows = await conn.fetch(PENDING_MEDIA_SQL, account, sorted(DOWNLOADABLE_TYPES), limit)
    result = []
    for row in rows:
        item = dict(row)
        if isinstance(item['metadata'], str):
            item['metadata'] = json.loads(item['metadata'])
        result.append(item)
    return result


MEDIA_BACKLOG_SQL = """
SELECT COUNT(*) AS total_missing,
       COUNT(*) FILTER (
         WHERE m.metadata ? 'telegram_chat_id' AND m.metadata ? 'telegram_message_id'
           AND COALESCE(m.metadata->>'media_status', '') NOT IN ('deleted', 'unavailable')
           AND COALESCE((m.metadata->>'media_next_retry')::double precision, 0) <= EXTRACT(EPOCH FROM NOW())
           AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id)
       ) AS eligible_now
FROM messages m
WHERE m.platform = 'telegram' AND m.account = $1
  AND lower(m.message_type) = ANY($2::text[])
  AND NOT EXISTS (
    SELECT 1 FROM attachments a WHERE a.message_id = m.id
      AND COALESCE(NULLIF(BTRIM(a.file_url), ''), NULLIF(BTRIM(to_jsonb(a)->>'storage_key'), '')) IS NOT NULL
  )
"""


async def media_backlog(pool: asyncpg.Pool, account: str) -> dict[str, int]:
    """Count missing media keys and the subset selectable by pending_media."""
    from sync.mapping import DOWNLOADABLE_TYPES
    async with pool.acquire() as conn:
        row = await conn.fetchrow(MEDIA_BACKLOG_SQL, account, sorted(DOWNLOADABLE_TYPES))
    return {key: int(row[key]) for key in ('total_missing', 'eligible_now')}


@asynccontextmanager
async def media_transaction(pool: asyncpg.Pool, message_id: MessageId):
    # Lock the message rather than an absent attachment: realtime and recovery
    # can then share the same idempotency guard, including across processes.
    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.fetchrow("SELECT id FROM messages WHERE id = $1 FOR UPDATE", message_id)
            yield conn


MEDIA_MAX_ATTEMPTS = int(os.environ.get('MEDIA_RECOVERY_MAX_ATTEMPTS', '8'))

async def media_result(conn, message_id: MessageId, status: str,
                       delay: float = 0, counted: bool = True) -> None:
    await conn.execute(
        "UPDATE messages SET metadata = metadata || jsonb_build_object("
        "'media_status', (CASE WHEN $2::text = 'retry' AND $4::boolean AND COALESCE((metadata->>'media_attempts')::int, 0) + 1 >= $5::int THEN 'unavailable' ELSE $2::text END)::text, "
        "'media_attempts', COALESCE((metadata->>'media_attempts')::int, 0) + (CASE WHEN $4::boolean THEN 1 ELSE 0 END), "
        "'media_next_retry', EXTRACT(EPOCH FROM NOW()) + GREATEST($3::double precision, "
        "LEAST(3600, 30 * power(2, LEAST(7, COALESCE((metadata->>'media_attempts')::int, 0)))))) "
        "WHERE id = $1", message_id, status, delay, counted, MEDIA_MAX_ATTEMPTS,
    )


async def record_media_result(pool: asyncpg.Pool, message_id: MessageId,
                              status: str, delay: float = 0, counted: bool = True) -> None:
    async with pool.acquire() as conn:
        await media_result(conn, message_id, status, delay, counted)


# --- Transcription helpers ---------------------------------------------------

def transcription_retry_delay_seconds(attempts: int) -> int:
    return TRANSCRIPTION_RETRY_DELAYS[min(attempts - 1, len(TRANSCRIPTION_RETRY_DELAYS) - 1)]


def _parse_ts(value: str) -> datetime:
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def transcription_due(metadata: dict, now: datetime, max_attempts: int | None = None) -> bool:
    """Whether the sweep should (re)transcribe a row now."""
    max_attempts = MAX_TRANSCRIPTION_ATTEMPTS if max_attempts is None else max_attempts
    attempts = int(metadata.get("transcription_attempts") or 0)
    if attempts >= max_attempts:
        return False
    status = metadata.get("transcription_status")
    if status == "pending":
        return True
    if status != "failed":
        return False
    next_at = metadata.get("transcription_next_attempt_at")
    # Rows that failed before the retry policy existed carry no schedule: due now.
    return not next_at or _parse_ts(next_at) <= now


async def get_pending_transcription(pool: asyncpg.Pool, account: str) -> dict | None:
    # Account-scoped: each sync worker (personal / professional) only drains its own
    # account's queue. Without this the two workers race on one shared queue and the
    # professional worker grabs personal rows, whose media the professional connector
    # cannot resolve ("Peer ... not found in local cache" -> 502), marking them failed
    # so the personal worker — which used to select only status='pending' — never
    # recovered them. Failed rows come back while attempts remain and the scheduled
    # retry time has passed (transcription_due).
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            "SELECT m.id, "
            "  (m.metadata->>'telegram_message_id')::bigint as telegram_message_id, "
            "  (m.metadata->>'telegram_chat_id')::bigint as chat_id, "
            "  c.name as chat_title, m.metadata "
            "FROM messages m "
            "LEFT JOIN conversations c ON m.conversation_id = c.id "
            "WHERE m.platform = 'telegram' "
            "  AND m.account = $2 "
            "  AND (m.metadata->>'needs_transcription')::text = 'true' "
            "  AND m.metadata->>'transcription_status' IN ('pending', 'failed') "
            "  AND COALESCE((m.metadata->>'transcription_attempts')::int, 0) < $1 "
            "ORDER BY m.wa_timestamp ASC",
            MAX_TRANSCRIPTION_ATTEMPTS, account,
        )
    now = datetime.now(timezone.utc)
    for row in rows:
        meta = row["metadata"]
        if isinstance(meta, str):
            meta = json.loads(meta)
        if transcription_due(meta, now):
            result = dict(row)
            result["attempts"] = int(meta.get("transcription_attempts") or 0)
            result.pop("metadata", None)
            return result
    return None


async def mark_transcription_processing(pool: asyncpg.Pool, msg_id: MessageId):
    async with pool.acquire() as conn:
        await conn.execute(
            "UPDATE messages SET metadata = jsonb_set(metadata, '{transcription_status}', '\"processing\"') "
            "WHERE id = $1", msg_id
        )


async def complete_transcription(pool: asyncpg.Pool, msg_id: MessageId, text: str):
    # Belt & braces (INFRA-364): `content` is prose the search reads. If an STT
    # backend ever hands back its raw response body (`{"text":"…"}`) instead of
    # the transcript, unwrap it here — the single writer of transcriptions —
    # so no JSON shape reaches the row. Clean text passes through unchanged.
    text = mapping.unwrap_asr_json(text)
    async with pool.acquire() as conn:
        await conn.execute(
            "UPDATE messages SET "
            "  content = $2::text, "
            "  metadata = (metadata - 'transcription_next_attempt_at' - 'transcription_error') "
            "    || '{\"transcription_status\": \"done\"}'::jsonb "
            "WHERE id = $1", msg_id, text
        )


TRANSCRIPTION_AUDIO_REF_SQL = (
    "SELECT COALESCE(NULLIF(BTRIM(a.file_url), ''), NULLIF(BTRIM(to_jsonb(a)->>'storage_key'), '')) "
    "FROM attachments a WHERE a.message_id = $1 "
    "  AND COALESCE(NULLIF(BTRIM(a.file_url), ''), NULLIF(BTRIM(to_jsonb(a)->>'storage_key'), '')) IS NOT NULL "
    "ORDER BY a.id DESC LIMIT 1"
)


async def transcription_audio_ref(pool: asyncpg.Pool, msg_id: MessageId) -> str | None:
    """Stored media reference (file_url) for a message, so retries do not re-download it."""
    async with pool.acquire() as conn:
        return await conn.fetchval(TRANSCRIPTION_AUDIO_REF_SQL, msg_id)


NEXT_TRANSCRIPTION_ATTEMPTS_SQL = (
    "SELECT COALESCE((metadata->>'transcription_attempts')::int, 0) + 1 "
    "FROM messages WHERE id = $1 FOR UPDATE"
)


async def fail_transcription(pool: asyncpg.Pool, msg_id: MessageId, error: str, increment_attempts: bool = True) -> int:
    """Record a failed attempt. Returns the attempts count so far (0 when not counted)."""
    # $2 must be cast explicitly: as a jsonb_build_object value arg its type is
    # "any", which asyncpg cannot infer ("could not determine data type of
    # parameter $2") and the UPDATE throws.
    async with pool.acquire() as conn:
        if not increment_attempts:
            await conn.execute(
                "UPDATE messages SET metadata = metadata || jsonb_build_object("
                "  'transcription_status', 'pending', "
                "  'transcription_error', $2::text"
                ") WHERE id = $1", msg_id, error
            )
            return 0
        async with conn.transaction():
            attempts = await conn.fetchval(NEXT_TRANSCRIPTION_ATTEMPTS_SQL, msg_id)
            next_at = None
            if attempts is not None and attempts < MAX_TRANSCRIPTION_ATTEMPTS:
                next_at = (
                    datetime.now(timezone.utc)
                    + timedelta(seconds=transcription_retry_delay_seconds(attempts))
                ).isoformat()
            await conn.execute(
                "UPDATE messages SET metadata = ("
                "  (metadata - 'transcription_next_attempt_at') || jsonb_build_object("
                "    'transcription_status', 'failed', "
                "    'transcription_error', $2::text, "
                "    'transcription_attempts', $3::int"
                "  )"
                ") || CASE WHEN $4::text IS NULL THEN '{}'::jsonb "
                "  ELSE jsonb_build_object('transcription_next_attempt_at', $4::text) END "
                "WHERE id = $1", msg_id, error, attempts, next_at
            )
            return int(attempts or 0)


# --- Sync state (unchanged) --------------------------------------------------

async def get_sync_state(pool: asyncpg.Pool, chat_id: int) -> dict | None:
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            "SELECT * FROM telegram_sync_state WHERE chat_id = $1", chat_id
        )
    return dict(row) if row else None


async def update_sync_state(
    pool: asyncpg.Pool, chat_id: int, chat_title: str | None,
    last_message_id: int, batch_count: int
):
    async with pool.acquire() as conn:
        await conn.execute(
            "INSERT INTO telegram_sync_state (chat_id, chat_title, last_message_id, total_imported, updated_at) "
            "VALUES ($1, $2, $3, $4, NOW()) "
            "ON CONFLICT (chat_id) DO UPDATE SET "
            "  chat_title = EXCLUDED.chat_title, "
            "  last_message_id = GREATEST(telegram_sync_state.last_message_id, EXCLUDED.last_message_id), "
            "  total_imported = telegram_sync_state.total_imported + EXCLUDED.total_imported, "
            "  updated_at = NOW()",
            chat_id, chat_title, last_message_id, batch_count
        )


async def mark_chat_completed(pool: asyncpg.Pool, chat_id: int):
    async with pool.acquire() as conn:
        await conn.execute(
            "UPDATE telegram_sync_state SET completed = TRUE, updated_at = NOW() "
            "WHERE chat_id = $1", chat_id
        )


async def update_conversation_state(
    pool: asyncpg.Pool, conv_id: str,
    unread_count: int, unread_mentions: int, archived: bool,
    pinned: bool = False, mute_until: datetime | None = None,
):
    """Persist the real unread badge, archived flag, pin and mute from a Telegram
    dialog. No-op if the conversation row doesn't exist yet (next message creates it)."""
    async with pool.acquire() as conn:
        await conn.execute(
            "UPDATE conversations SET unread_count = $2, unread_mentions = $3, "
            "archived = $4, pinned_at = CASE WHEN $5 THEN COALESCE(pinned_at, NOW()) END, "
            "muted = $6::timestamptz IS NOT NULL, mute_until = $6, updated_at = NOW() WHERE id = $1",
            conv_id, int(unread_count or 0), int(unread_mentions or 0), bool(archived),
            bool(pinned), mute_until,
        )
