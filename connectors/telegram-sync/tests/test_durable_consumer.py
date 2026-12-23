"""DGX-2202 C2 — telegram-sync must not lose events published while it is down.

Real life: the sync runs (and declares the `telegram` stream + its durable
consumers), goes down for a deploy, the connector keeps core-publishing, the
sync comes back. With the old core subscription the events published in the gap
were gone (at-most-once); with the durable consumers they are delivered on
return.

Needs a JetStream-enabled NATS at NATS_TEST_URL (CI starts `nats-server -js`).
Without it the test is skipped — a skip is not a pass; the CI job is the green.
"""
from __future__ import annotations

import asyncio
import json
import os

import nats
import pytest

from sync import db, nats_consumer

NATS_URL = os.environ.get("NATS_TEST_URL", "")
STREAM = "telegram"
pytestmark = pytest.mark.skipif(not NATS_URL, reason="NATS_TEST_URL not set")


def _event(n: int, account: str = "personal") -> dict:
    return {
        "eventType": "TelegramMessageReceived",
        "account": account,
        "conversationId": "-1001234567890",
        "telegramMessageId": str(1000 + n),
        "telegramTimestamp": "2026-12-12T10:00:00Z",
        "senderTelegramId": "555",
        "content": f"synthetic {n}",
        "messageType": "TEXT",
        "isForwarded": False,
        "isOutbound": False,
        "chatType": "group",
        "chatTitle": "dgx2202 test",
    }


def _edit(n: int) -> dict:
    return {
        "eventType": "TelegramMessageEdited",
        "account": "personal",
        "conversationId": "-1001234567890",
        "telegramMessageId": str(1000 + n),
        "content": f"synthetic {n} edited",
        "editedAt": "2026-12-12T10:05:00Z",
        "source": "telegram",
        "isOutbound": False,
    }


def _keyboard(n: int) -> dict:
    return {
        "eventType": "TelegramMessageKeyboardChanged",
        "account": "personal",
        "conversationId": "-1001234567890",
        "telegramMessageId": str(1000 + n),
        "inlineKeyboard": [[{"type": "callback", "text": "Siguiente", "dataB64": "bXA6Mg=="}]],
        "editDate": "2026-12-12T10:06:00Z",
        "isOutbound": False,
    }


async def _run_sync_until(cond, timeout: float = 10.0) -> None:
    task = asyncio.create_task(nats_consumer.run(None, None, "personal"))
    try:
        for _ in range(int(timeout * 10)):
            if cond():
                break
            await asyncio.sleep(0.1)
    finally:
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass


def test_events_published_while_sync_is_down_are_consumed_when_it_returns(monkeypatch):
    inserted: list[dict] = []
    edited: list[dict] = []
    keyboarded: list[dict] = []

    async def fake_insert(pool, **kwargs):
        inserted.append(kwargs)
        return (1, False)  # not new: no media/avatar side tasks

    async def fake_edit(pool, **kwargs):
        edited.append(kwargs)
        return 1

    async def fake_keyboard(pool, **kwargs):
        keyboarded.append(kwargs)
        return 1

    monkeypatch.setattr(db, "insert_message_ex", fake_insert)
    monkeypatch.setattr(db, "mark_message_edited", fake_edit)
    monkeypatch.setattr(db, "apply_keyboard_change", fake_keyboard)
    monkeypatch.setenv("NATS_URL", NATS_URL)

    async def scenario():
        # Clean slate from any previous run.
        nc = await nats.connect(NATS_URL)
        try:
            await nc.jetstream().delete_stream(STREAM)
        except Exception:
            pass
        await nc.close()

        # 1. The sync runs once (declares the stream and its durable consumers)...
        attached = asyncio.Event()

        async def probe():
            nc = await nats.connect(NATS_URL)
            js = nc.jetstream()
            for _ in range(100):
                try:
                    await js.consumer_info(STREAM, "telegram-sync-personal-edit")
                    attached.set()
                    break
                except Exception:
                    await asyncio.sleep(0.1)
            await nc.close()

        await asyncio.gather(_run_sync_until(lambda: attached.is_set()), probe())

        # 2. ...goes down; the connector keeps publishing on CORE NATS, as it does.
        nc = await nats.connect(NATS_URL)
        for i in (1, 2):
            await nc.publish(nats_consumer.SUBJECT, json.dumps(_event(i)).encode())
        await nc.publish(nats_consumer.SUBJECT,
                         json.dumps(_event(3, account="professional")).encode())
        await nc.publish(nats_consumer.EDIT_SUBJECT, json.dumps(_edit(1)).encode())
        await nc.publish(nats_consumer.KEYBOARD_SUBJECT, json.dumps(_keyboard(1)).encode())
        await nc.flush()
        await nc.close()

        # 3. The sync comes back and must get what was published in the gap.
        await _run_sync_until(
            lambda: len(inserted) >= 2 and len(edited) >= 1 and len(keyboarded) >= 1
        )

    asyncio.run(scenario())
    assert sorted(k["content"] for k in inserted) == ["synthetic 1", "synthetic 2"], inserted
    assert [k["content"] for k in edited] == ["synthetic 1 edited"], edited
    assert keyboarded == [{
        "chat_id": -1001234567890,
        "telegram_message_id": 1001,
        "inline_keyboard": [[{"type": "callback", "text": "Siguiente", "dataB64": "bXA6Mg=="}]],
        "edited_at": "2026-12-12T10:06:00.000Z",
    }]
