"""The transcription queue is drained per account (DGX-2080) and retries failed
rows with a bounded policy (DGX-2262).

Both telegram sync workers (personal / professional) poll the same `messages`
table. Before the fix get_pending_transcription ignored `account`, so the
professional worker — racing on the oldest pending row — grabbed PERSONAL audio,
asked the professional connector for media it cannot resolve ("Peer ... not found
in local cache" -> 502), and marked it failed; the personal worker only selects
status='pending', so those rows were lost.

DGX-2262: a failed row comes back to the sweep while attempts remain and the
recorded next-attempt time has passed; at the max (3) it stays failed for good.

Needs TELEGRAM_SYNC_TEST_DATABASE_URL (the one ci.yml sets); skipped without it.
"""
import asyncio
import json
import os
from datetime import datetime, timedelta, timezone

import pytest

from sync import db
from fakes import Pool

DSN = os.environ.get('TELEGRAM_SYNC_TEST_DATABASE_URL')
needs_db = pytest.mark.skipif(not DSN, reason='TELEGRAM_SYNC_TEST_DATABASE_URL not set')

TABLES = '''
    CREATE TEMP TABLE conversations (id text PRIMARY KEY, name text);
    CREATE TEMP TABLE messages (id bigserial PRIMARY KEY, platform text, account text,
        conversation_id text, content text, metadata jsonb, wa_timestamp timestamp);
    CREATE TEMP TABLE attachments (id bigserial PRIMARY KEY, message_id bigint, file_url text);
    INSERT INTO conversations (id, name) VALUES ('pers-conv', 'Casa'), ('pro-conv', 'Negocio');
'''


async def _audio(conn, account, conv, tg_id, status='pending', attempts=0, age=0, next_at=None):
    metadata = {
        'telegram_message_id': tg_id, 'telegram_chat_id': 7,
        'needs_transcription': 'true', 'transcription_status': status,
        'transcription_attempts': attempts,
    }
    if next_at is not None:
        metadata['transcription_next_attempt_at'] = next_at
    await conn.execute(
        "INSERT INTO messages (platform, account, conversation_id, metadata, wa_timestamp) "
        "VALUES ('telegram', $1, $2, $3::jsonb, NOW() - make_interval(secs => $4))",
        account, conv, json.dumps(metadata), float(age),
    )


def _with_db(check):
    """One session-local Postgres connection (so the TEMP tables survive the check)."""
    import asyncpg

    async def run():
        conn = await asyncpg.connect(DSN)
        try:
            await conn.execute(TABLES)
            await check(conn, Pool(conn))
        finally:
            await conn.close()

    asyncio.run(run())


@needs_db
def test_each_worker_only_drains_its_own_account():
    async def check(conn, pool):
        # The PERSONAL row is OLDER; the unscoped query used to hand it to whoever
        # polled first, so the professional worker would grab it and fail it.
        await _audio(conn, 'personal', 'pers-conv', 111, age=100)
        await _audio(conn, 'professional', 'pro-conv', 222, age=10)

        personal = await db.get_pending_transcription(pool, 'personal')
        professional = await db.get_pending_transcription(pool, 'professional')

        assert personal['telegram_message_id'] == 111, 'personal worker gets the personal row'
        assert personal['chat_title'] == 'Casa'
        # The regression: the professional worker must NOT take the older personal row.
        assert professional['telegram_message_id'] == 222, 'professional worker stays on its own account'
        assert professional['chat_title'] == 'Negocio'
        # An account with no rows gets nothing (never the other account's backlog).
        assert await db.get_pending_transcription(pool, 'absent') is None

    _with_db(check)


@needs_db
def test_failed_row_due_is_requeued_and_waits_for_its_time():
    async def check(conn, pool):
        past = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        future = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
        await _audio(conn, 'personal', 'pers-conv', 1, status='failed', attempts=1)
        await _audio(conn, 'personal', 'pers-conv', 2, status='failed', attempts=1, next_at=future)
        # Legacy failed row (row 1748996) has no schedule: due now.
        picked = await db.get_pending_transcription(pool, 'personal')
        assert picked['telegram_message_id'] == 1
        await conn.execute("UPDATE messages SET metadata = metadata || jsonb_build_object("
                           "'transcription_next_attempt_at', $1::text) WHERE (metadata->>'telegram_message_id') = '1'",
                           past)
        assert (await db.get_pending_transcription(pool, 'personal'))['telegram_message_id'] == 1
        await conn.execute("UPDATE messages SET metadata = metadata || jsonb_build_object("
                           "'transcription_next_attempt_at', $1::text) WHERE (metadata->>'telegram_message_id') = '1'",
                           future)
        assert await db.get_pending_transcription(pool, 'personal') is None

    _with_db(check)


@needs_db
def test_exhausted_and_done_rows_are_not_requeued():
    async def check(conn, pool):
        past = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
        await _audio(conn, 'personal', 'pers-conv', 1, status='failed', attempts=3, next_at=past)
        await _audio(conn, 'personal', 'pers-conv', 2, status='pending', attempts=3)
        await _audio(conn, 'personal', 'pers-conv', 3, status='done')
        assert await db.get_pending_transcription(pool, 'personal') is None

    _with_db(check)


@needs_db
def test_fail_transcription_counts_attempts_schedules_and_stops_at_max():
    async def check(conn, pool):
        await _audio(conn, 'personal', 'pers-conv', 50)
        msg_id = await conn.fetchval(
            "SELECT id FROM messages WHERE (metadata->>'telegram_message_id') = '50'")

        assert await db.fail_transcription(pool, msg_id, 'boom') == 1
        meta = json.loads(await conn.fetchval("SELECT metadata FROM messages WHERE id = $1", msg_id))
        assert meta['transcription_status'] == 'failed'
        assert meta['transcription_attempts'] == 1
        delay = (datetime.fromisoformat(meta['transcription_next_attempt_at'])
                 - datetime.now(timezone.utc)).total_seconds()
        assert 50 <= delay <= 70
        # Waiting row: the sweep skips it.
        assert await db.get_pending_transcription(pool, 'personal') is None

        assert await db.fail_transcription(pool, msg_id, 'boom') == 2
        meta = json.loads(await conn.fetchval("SELECT metadata FROM messages WHERE id = $1", msg_id))
        delay = (datetime.fromisoformat(meta['transcription_next_attempt_at'])
                 - datetime.now(timezone.utc)).total_seconds()
        assert 290 <= delay <= 310

        assert await db.fail_transcription(pool, msg_id, 'boom') == 3
        meta = json.loads(await conn.fetchval("SELECT metadata FROM messages WHERE id = $1", msg_id))
        assert meta['transcription_status'] == 'failed'
        assert meta['transcription_attempts'] == 3
        assert 'transcription_next_attempt_at' not in meta
        assert await db.get_pending_transcription(pool, 'personal') is None

    _with_db(check)


@needs_db
def test_failure_does_not_block_the_next_row_and_complete_clears_schedule():
    async def check(conn, pool):
        past = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
        await _audio(conn, 'personal', 'pers-conv', 60, status='failed', attempts=3, age=100)
        await _audio(conn, 'personal', 'pers-conv', 61, status='failed', attempts=1, next_at=past, age=50)
        picked = await db.get_pending_transcription(pool, 'personal')
        assert picked['telegram_message_id'] == 61
        await db.complete_transcription(pool, picked['id'], 'hola')
        meta = json.loads(await conn.fetchval(
            "SELECT metadata FROM messages WHERE id = $1", picked['id']))
        assert meta['transcription_status'] == 'done'
        assert 'transcription_next_attempt_at' not in meta
        assert await db.get_pending_transcription(pool, 'personal') is None

    _with_db(check)


def test_transcription_due_unit():
    now = datetime(2026, 12, 21, 12, 0, tzinfo=timezone.utc)
    past = (now - timedelta(seconds=1)).isoformat()
    future = (now + timedelta(seconds=30)).isoformat()
    assert db.transcription_due({'transcription_status': 'failed', 'transcription_attempts': 1,
                                 'transcription_next_attempt_at': past}, now)
    assert not db.transcription_due({'transcription_status': 'failed', 'transcription_attempts': 1,
                                     'transcription_next_attempt_at': future}, now)
    assert not db.transcription_due({'transcription_status': 'failed', 'transcription_attempts': 3,
                                     'transcription_next_attempt_at': past}, now)
    assert db.transcription_due({'transcription_status': 'pending', 'transcription_attempts': 0}, now)
    assert db.transcription_due({'transcription_status': 'failed', 'transcription_attempts': 1}, now)
    assert db.MAX_TRANSCRIPTION_ATTEMPTS == 3
    assert db.transcription_retry_delay_seconds(1) == 60
    assert db.transcription_retry_delay_seconds(2) == 300


@needs_db
def test_transcription_audio_ref_reads_stored_attachment():
    async def check(conn, pool):
        await _audio(conn, 'personal', 'pers-conv', 70)
        msg_id = await conn.fetchval(
            "SELECT id FROM messages WHERE (metadata->>'telegram_message_id') = '70'")
        assert await db.transcription_audio_ref(pool, msg_id) is None
        await conn.execute(
            "INSERT INTO attachments (message_id, file_url) VALUES ($1, $2)",
            msg_id, 's3://socialmedia-media/attachments/70/1.oga')
        assert (await db.transcription_audio_ref(pool, msg_id)
                == 's3://socialmedia-media/attachments/70/1.oga')

    _with_db(check)


@needs_db
def test_requeue_stored_media_recovers_abandoned_and_is_one_time():
    async def check(conn, pool):
        await _audio(conn, 'personal', 'pers-conv', 80, status='failed', attempts=3, age=20)
        await conn.execute("UPDATE messages SET metadata = metadata || jsonb_build_object("
                           "'transcription_error', 'message_deleted') WHERE (metadata->>'telegram_message_id') = '80'")
        msg_id = await conn.fetchval(
            "SELECT id FROM messages WHERE (metadata->>'telegram_message_id') = '80'")
        await conn.execute("INSERT INTO attachments (message_id, file_url) VALUES ($1, $2)",
                           msg_id, 's3://bucket/attachments/80/a.oga')
        await _audio(conn, 'personal', 'pers-conv', 81, status='failed', attempts=3, age=10)
        await conn.execute("UPDATE messages SET metadata = metadata || jsonb_build_object("
                           "'transcription_error', 'empty_transcription') WHERE (metadata->>'telegram_message_id') = '81'")
        assert await db.requeue_stored_media_transcriptions(pool, 'personal') == 1
        picked = await db.get_pending_transcription(pool, 'personal')
        assert picked['telegram_message_id'] == 80
        meta = json.loads(await conn.fetchval("SELECT metadata FROM messages WHERE id = $1", msg_id))
        assert meta['transcription_attempts'] == 0
        # One time only: if it fails again the marker stops another requeue.
        await db.fail_transcription(pool, msg_id, 'message_deleted')
        for _ in range(3):
            await db.fail_transcription(pool, msg_id, 'x')
        meta = json.loads(await conn.fetchval("SELECT metadata FROM messages WHERE id = $1", msg_id))
        await conn.execute("UPDATE messages SET metadata = metadata || jsonb_build_object("
                           "'transcription_error', 'message_deleted') WHERE id = $1", msg_id)
        assert await db.requeue_stored_media_transcriptions(pool, 'personal') == 0

    _with_db(check)


@needs_db
def test_requeue_recovers_rows_abandoned_by_stt_server_errors_once():
    async def check(conn, pool):
        # Row 1748996 shape: already requeued once for message_deleted, then it
        # burned its retries while LiteLLM's STT backend answered HTTP 500.
        await _audio(conn, 'personal', 'pers-conv', 90, status='failed', attempts=3, age=20)
        await conn.execute("UPDATE messages SET metadata = metadata || jsonb_build_object("
                           "'transcription_error', $1::text, 'transcription_stored_requeue', true) "
                           "WHERE (metadata->>'telegram_message_id') = '90'",
                           "Server error '500 Internal Server Error' for url 'http://litellm/v1/audio/transcriptions'")
        msg_id = await conn.fetchval(
            "SELECT id FROM messages WHERE (metadata->>'telegram_message_id') = '90'")
        await conn.execute("INSERT INTO attachments (message_id, file_url) VALUES ($1, $2)",
                           msg_id, 's3://bucket/attachments/90/a.oga')
        await _audio(conn, 'personal', 'pers-conv', 91, status='failed', attempts=3, age=10)
        await conn.execute("UPDATE messages SET metadata = metadata || jsonb_build_object("
                           "'transcription_error', 'empty_transcription') WHERE (metadata->>'telegram_message_id') = '91'")
        await conn.execute("INSERT INTO attachments (message_id, file_url) SELECT id, 's3://bucket/91.oga' "
                           "FROM messages WHERE (metadata->>'telegram_message_id') = '91'")

        assert await db.requeue_stored_media_transcriptions(pool, 'personal') == 1
        picked = await db.get_pending_transcription(pool, 'personal')
        assert picked['telegram_message_id'] == 90
        meta = json.loads(await conn.fetchval("SELECT metadata FROM messages WHERE id = $1", msg_id))
        assert meta['transcription_attempts'] == 0
        assert meta['transcription_stored_requeue_server'] is True

        # Server-error requeue is one time too.
        await db.fail_transcription(pool, msg_id, 'x')
        await db.fail_transcription(pool, msg_id, 'x')
        await db.fail_transcription(pool, msg_id, 'x')
        await conn.execute("UPDATE messages SET metadata = metadata || jsonb_build_object("
                           "'transcription_error', $1::text) WHERE id = $2", 'Server error \'503 Service Unavailable\'', msg_id)
        assert await db.requeue_stored_media_transcriptions(pool, 'personal') == 0

    _with_db(check)
