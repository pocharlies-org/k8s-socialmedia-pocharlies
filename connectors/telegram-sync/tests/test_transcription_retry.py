"""Retry policy of the transcription sweep — run:
python3 -m unittest discover -s connectors/telegram-sync/tests
"""
import asyncio
import json
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sync import db  # noqa: E402

NOW = datetime(2026, 12, 21, 12, 0, tzinfo=timezone.utc)


def failed_row(attempts, next_at):
    return {
        "needs_transcription": True,
        "transcription_status": "failed",
        "transcription_attempts": attempts,
        "transcription_next_attempt_at": next_at,
    }


class TranscriptionDueTest(unittest.TestCase):
    def test_failed_row_due_is_taken(self):
        # Criterion: failed + attempts=1 + next attempt in the past enters the batch.
        past = (NOW - timedelta(seconds=1)).isoformat()
        self.assertTrue(db.transcription_due(failed_row(1, past), NOW))

    def test_failed_row_waiting_is_not_taken(self):
        future = (NOW + timedelta(seconds=30)).isoformat()
        self.assertFalse(db.transcription_due(failed_row(1, future), NOW))

    def test_failed_row_at_max_is_definitive(self):
        past = (NOW - timedelta(hours=1)).isoformat()
        self.assertFalse(db.transcription_due(failed_row(db.MAX_TRANSCRIPTION_ATTEMPTS, past), NOW))

    def test_pending_row_is_taken(self):
        self.assertTrue(db.transcription_due(
            {"needs_transcription": True, "transcription_status": "pending",
             "transcription_attempts": 0}, NOW))

    def test_legacy_failed_row_without_schedule_is_taken(self):
        # Row 1748996 failed before this policy existed: no next attempt recorded.
        self.assertTrue(db.transcription_due(failed_row(1, None), NOW))

    def test_retry_delays_are_capped_by_max_attempts(self):
        self.assertEqual(db.MAX_TRANSCRIPTION_ATTEMPTS, 3)
        self.assertEqual(db.transcription_retry_delay_seconds(1), 60)
        self.assertEqual(db.transcription_retry_delay_seconds(2), 300)


class FakeConn:
    def __init__(self, rows=None, attempts=None):
        self.rows = rows or []
        self.attempts = attempts
        self.executed = []

    async def fetch(self, query, *args):
        self.query, self.args = query, args
        return self.rows

    async def fetchval(self, query, *args):
        return self.attempts

    async def execute(self, query, *args):
        self.executed.append((query, args))

    def transaction(self):
        return _NoopCtx()


class _NoopCtx:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False


class FakePool:
    def __init__(self, conn):
        self.conn = conn

    def acquire(self):
        pool = self

        class _Acquire:
            async def __aenter__(self):
                return pool.conn

            async def __aexit__(self, *exc):
                return False

        return _Acquire()


class SweepAndScheduleTest(unittest.TestCase):
    def test_sweep_skips_waiting_row_and_takes_next_due(self):
        future = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
        past = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        conn = FakeConn(rows=[
            {"id": 1, "telegram_message_id": 10, "chat_id": 100, "chat_title": "c",
             "metadata": json.dumps(failed_row(1, future))},
            {"id": 2, "telegram_message_id": 11, "chat_id": 100, "chat_title": "c",
             "metadata": json.dumps(failed_row(1, past))},
        ])
        row = asyncio.run(db.get_pending_transcription(FakePool(conn)))
        self.assertEqual(row["id"], 2)
        self.assertEqual(row["attempts"], 1)

    def test_fail_schedules_next_attempt_and_drops_it_at_max(self):
        conn = FakeConn(attempts=1)
        attempts = asyncio.run(db.fail_transcription(FakePool(conn), 7, "boom"))
        self.assertEqual(attempts, 1)
        _, args = conn.executed[-1]
        next_at = datetime.fromisoformat(args[3])
        delta = (next_at - datetime.now(timezone.utc)).total_seconds()
        self.assertTrue(55 <= delta <= 65)

        conn = FakeConn(attempts=db.MAX_TRANSCRIPTION_ATTEMPTS)
        asyncio.run(db.fail_transcription(FakePool(conn), 7, "boom"))
        _, args = conn.executed[-1]
        self.assertIsNone(args[3])


if __name__ == "__main__":
    unittest.main()
