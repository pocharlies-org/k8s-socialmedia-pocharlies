"""Deleted messages: flagging and the one-off check of the index."""
import asyncio
import sys
import unittest
from contextlib import asynccontextmanager
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sync import db  # noqa: E402

try:
    from sync import history
except ImportError:  # CI installs only asyncpg; history pulls the HTTP client
    import types

    for name in ("httpx", "boto3"):
        sys.modules.setdefault(name, types.ModuleType(name))
    for name in ("sync.media_download", "sync.avatar_sync", "sync.connector_client"):
        stub = types.ModuleType(name)
        stub.ConnectorClient = object
        sys.modules[name] = stub
    from sync import history


class FakePool:
    def __init__(self):
        self.marked = []
        self.done = set()

    @asynccontextmanager
    async def acquire(self):
        yield self

    async def fetch(self, sql, account, *args):
        if sql == db.LIVE_IDS_SQL:
            return [{"chat_id": c, "ids": [1, 2, 3]}
                    for c in ("-1001", "-1002") if c not in self.done]
        ids, chat = args
        self.marked.append((account, ids, chat))
        return [{"wa_message_id": f"tg_{chat}_{i}"} for i in ids]

    async def execute(self, _sql, _account, chat_id):
        self.done.add(chat_id)


class Throttled(Exception):
    class response:
        status_code = 429
        headers = {"Retry-After": "0"}


class Connector:
    calls = 0

    async def deleted_ids(self, chat_id, ids):
        self.calls += 1
        if self.calls == 1:
            raise Throttled()
        if chat_id == "-1002":
            raise RuntimeError("peer not found")
        return [2]


class DeletedMessagesTest(unittest.TestCase):
    def test_event_without_channel_keeps_chat_unset(self):
        pool = FakePool()
        asyncio.run(db.mark_deleted(pool, [7], None))
        self.assertEqual(pool.marked, [("personal", ["7"], None)])

    def test_check_waits_on_rate_limit_and_retries_only_failed_chats(self):
        history.DELAY_BETWEEN_CHATS = 0
        pool, connector = FakePool(), Connector()
        asyncio.run(history.check_deleted_once(connector, pool))
        asyncio.run(history.check_deleted_once(connector, pool))
        self.assertEqual(pool.marked, [("personal", ["2"], "-1001")])
        self.assertEqual(pool.done, {"-1001"})
        # 429 + retry of -1001, then -1002 in each of the two cycles
        self.assertEqual(connector.calls, 4)


if __name__ == "__main__":
    unittest.main()
