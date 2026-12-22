"""Throwaway Postgres harness shared by the telegram-sync SQL tests.

Skipped unless TELEGRAM_SYNC_TEST_DATABASE_URL names a disposable database.
"""
from __future__ import annotations

import json
import os

import pytest

DSN = os.environ.get("TELEGRAM_SYNC_TEST_DATABASE_URL")
needs_db = pytest.mark.skipif(not DSN, reason="TELEGRAM_SYNC_TEST_DATABASE_URL not set")

SCHEMA = """
DROP TABLE IF EXISTS messages;
CREATE TABLE messages (
  id bigserial PRIMARY KEY,
  wa_message_id text UNIQUE NOT NULL,
  account_id text,
  platform text,
  message_type text,
  content text,
  is_edited boolean DEFAULT false,
  metadata jsonb
);
"""


async def with_rows(fn, rows):
    import asyncpg

    pool = await asyncpg.create_pool(DSN, min_size=1, max_size=2)
    try:
        async with pool.acquire() as conn:
            await conn.execute(SCHEMA)
            await conn.executemany(
                "INSERT INTO messages (wa_message_id, account_id, platform, message_type, content, metadata) "
                "VALUES ($1, $2, 'telegram', $3, $4, $5::jsonb)",
                rows,
            )
        return await fn(pool)
    finally:
        await pool.close()


async def fetch_row(pool, wa_id, empty=None):
    row = await pool.fetchrow(
        "SELECT content, is_edited, metadata FROM messages WHERE wa_message_id = $1", wa_id
    )
    return row["content"], row["is_edited"], json.loads(row["metadata"]) if row["metadata"] else empty
