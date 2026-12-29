"""Database module -- asyncpg pool, schema migration, CRUD helpers.
   Writes to unified messages/conversations/participants tables."""

import json
import logging
import os
from datetime import datetime, timedelta, timezone

import asyncpg

logger = logging.getLogger(__name__)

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

CREATE TABLE IF NOT EXISTS telegram_sync_deleted_check (
    account TEXT PRIMARY KEY,
    done_at TIMESTAMPTZ DEFAULT NOW()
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
    dsn = os.environ.get("DATABASE_URL", "postgresql://brain:brainpass@localhost:5437/brain")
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


async def recover_stuck_transcriptions(pool: asyncpg.Pool) -> int:
    async with pool.acquire() as conn:
        result = await conn.execute(
            "UPDATE messages SET metadata = jsonb_set(metadata, '{transcription_status}', '\"pending\"') "
            "WHERE platform = 'telegram' AND metadata->>'transcription_status' = 'processing'"
        )
    count = int(result.split()[-1]) if result else 0
    if count > 0:
        logger.info(f"Recovered {count} stuck transcriptions")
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
) -> tuple[int | None, bool]:
    """Insert a message into the unified table.

    Returns (message_id, is_new): is_new=True when this call actually created the
    row, False when it already existed (ON CONFLICT). Callers gate one-shot side
    effects (avatar/media pulls) on is_new to stay idempotent
    when realtime + history backfill see the same message."""
    raw_conv_id = f"tg_{chat_id}"
    conv_id = account_key(raw_conv_id)
    wa_msg_id = account_key(f"tg_{chat_id}_{telegram_message_id}")
    sender_wa_id = account_key(f"tg_{sender_id}") if sender_id else None
    is_group = chat_type in ("group", "supergroup")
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

    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute(ENSURE_CONVERSATION_SQL, conv_id, chat_title, is_group, chat_type, timestamp, raw_conv_id, ACCOUNT)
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
                return int(new_id), True
            # ON CONFLICT — fetch existing id so callers (e.g. attachment writer) can still wire up
            existing = await conn.fetchval(GET_MESSAGE_ID_SQL, wa_msg_id)
            return (int(existing) if existing is not None else None), False


async def insert_message(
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
) -> int | None:
    """Back-compat wrapper: returns the message id (new or existing), or None."""
    msg_id, _is_new = await insert_message_ex(
        pool,
        telegram_message_id,
        chat_id,
        chat_title,
        chat_type,
        sender_id,
        sender_name,
        content,
        message_type,
        direction,
        timestamp,
        is_forwarded=is_forwarded,
        reply_to_message_id=reply_to_message_id,
        topic_id=topic_id,
        needs_transcription=needs_transcription,
    )
    return msg_id


async def insert_attachment(
    pool: asyncpg.Pool,
    message_id: int,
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


async def attachment_exists_for_message(pool: asyncpg.Pool, message_id: int) -> bool:
    async with pool.acquire() as conn:
        row = await conn.fetchrow("SELECT 1 FROM attachments WHERE message_id = $1 LIMIT 1", message_id)
    return row is not None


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


async def get_pending_transcription(pool: asyncpg.Pool) -> dict | None:
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            "SELECT m.id, "
            "  (m.metadata->>'telegram_message_id')::bigint as telegram_message_id, "
            "  (m.metadata->>'telegram_chat_id')::bigint as chat_id, "
            "  c.name as chat_title, m.metadata "
            "FROM messages m "
            "LEFT JOIN conversations c ON m.conversation_id = c.id "
            "WHERE m.platform = 'telegram' "
            "  AND (m.metadata->>'needs_transcription')::text = 'true' "
            "  AND m.metadata->>'transcription_status' IN ('pending', 'failed') "
            "  AND COALESCE((m.metadata->>'transcription_attempts')::int, 0) < $1 "
            "ORDER BY m.wa_timestamp ASC",
            MAX_TRANSCRIPTION_ATTEMPTS,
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


async def mark_transcription_processing(pool: asyncpg.Pool, msg_id: int):
    async with pool.acquire() as conn:
        await conn.execute(
            "UPDATE messages SET metadata = jsonb_set(metadata, '{transcription_status}', '\"processing\"') "
            "WHERE id = $1", msg_id
        )


async def complete_transcription(pool: asyncpg.Pool, msg_id: int, text: str):
    async with pool.acquire() as conn:
        await conn.execute(
            "UPDATE messages SET "
            "  content = $2::text, "
            "  metadata = (metadata - 'transcription_next_attempt_at' - 'transcription_error') "
            "    || '{\"transcription_status\": \"done\"}'::jsonb "
            "WHERE id = $1", msg_id, text
        )


async def fail_transcription(pool: asyncpg.Pool, msg_id: int, error: str, increment_attempts: bool = True) -> int:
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
            attempts = await conn.fetchval(
                "SELECT COALESCE((metadata->>'transcription_attempts')::int, 0) + 1 "
                "FROM messages WHERE id = $1 FOR UPDATE", msg_id
            )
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
):
    """Persist the real unread badge + archived flag from a Telethon dialog.
    No-op if the conversation row doesn't exist yet (next message creates it)."""
    async with pool.acquire() as conn:
        await conn.execute(
            "UPDATE conversations SET unread_count = $2, unread_mentions = $3, "
            "archived = $4, updated_at = NOW() WHERE id = $1",
            conv_id, int(unread_count or 0), int(unread_mentions or 0), bool(archived),
        )
