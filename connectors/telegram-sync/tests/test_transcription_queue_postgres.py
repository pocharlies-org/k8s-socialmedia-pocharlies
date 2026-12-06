"""The transcription queue is drained per account (DGX-2080).

Both telegram sync workers (personal / professional) poll the same `messages`
table. Before the fix get_pending_transcription ignored `account`, so the
professional worker — racing on the oldest pending row — grabbed PERSONAL audio,
asked the professional connector for media it cannot resolve ("Peer ... not found
in local cache" -> 502), and marked it failed; the personal worker only selects
status='pending', so those rows were lost.

Needs TELEGRAM_SYNC_TEST_DATABASE_URL (the one ci.yml sets); skipped without it.
"""
import asyncio
import json
import os

import pytest

from sync import db
from fakes import Pool

DSN = os.environ.get('TELEGRAM_SYNC_TEST_DATABASE_URL')
needs_db = pytest.mark.skipif(not DSN, reason='TELEGRAM_SYNC_TEST_DATABASE_URL not set')

TABLES = '''
    CREATE TEMP TABLE conversations (id text PRIMARY KEY, name text);
    CREATE TEMP TABLE messages (id bigserial PRIMARY KEY, platform text, account text,
        conversation_id text, metadata jsonb, wa_timestamp timestamp);
    INSERT INTO conversations (id, name) VALUES ('pers-conv', 'Casa'), ('pro-conv', 'Negocio');
'''


async def _audio(conn, account, conv, tg_id, status='pending', attempts=0, age=0):
    await conn.execute(
        "INSERT INTO messages (platform, account, conversation_id, metadata, wa_timestamp) "
        "VALUES ('telegram', $1, $2, $3::jsonb, NOW() - make_interval(secs => $4))",
        account, conv,
        json.dumps({
            'telegram_message_id': tg_id, 'telegram_chat_id': 7,
            'needs_transcription': 'true', 'transcription_status': status,
            'transcription_attempts': attempts,
        }),
        float(age),
    )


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

    async def run():
        import asyncpg
        conn = await asyncpg.connect(DSN)
        try:
            await conn.execute(TABLES)
            await check(conn, Pool(conn))
        finally:
            await conn.close()

    asyncio.run(run())


@needs_db
def test_failed_and_exhausted_rows_are_not_requeued():
    async def check(conn, pool):
        await _audio(conn, 'personal', 'pers-conv', 1, status='failed', attempts=1)
        await _audio(conn, 'personal', 'pers-conv', 2, status='pending', attempts=3)
        await _audio(conn, 'personal', 'pers-conv', 3, status='done')
        assert await db.get_pending_transcription(pool, 'personal') is None

    async def run():
        import asyncpg
        conn = await asyncpg.connect(DSN)
        try:
            await conn.execute(TABLES)
            await check(conn, Pool(conn))
        finally:
            await conn.close()

    asyncio.run(run())
