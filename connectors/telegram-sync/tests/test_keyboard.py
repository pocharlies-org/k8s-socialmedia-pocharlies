"""DGX-2452 — inline keyboards of bot messages → messages.metadata.

Covers the storage shape (callback | url | unsupported, dataB64 only), both the
new telegram.MessageKeyboardChanged event and the additive inlineKeyboard
field of a received message, the keyboard-only write (content / is_edited /
edit_history untouched) and its guards (unchanged snapshot, removal of an
absent keyboard, older editDate, account namespace).

The SQL tests run against a throwaway Postgres named by
TELEGRAM_SYNC_TEST_DATABASE_URL (skipped without it), like test_edits.py.
"""
from __future__ import annotations

import asyncio
import json
import os

import pytest

from sync import db, mapping, nats_consumer

KEYBOARD = [
    [
        {"type": "callback", "text": "Anthropic", "dataB64": "bXA6YW50aHJvcGlj"},
        {"type": "url", "text": "Docs", "url": "https://example.org/docs"},
    ],
    [
        {"type": "unsupported", "kind": "webview", "text": "Panel"},
        {"type": "unsupported", "kind": "callback_password", "text": "2FA"},
    ],
]

EVENT = {
    "eventType": "TelegramMessageKeyboardChanged",
    "account": "personal",
    "conversationId": "-1001234567890",
    "telegramMessageId": "42",
    "inlineKeyboard": KEYBOARD,
    "editDate": "2026-12-22T10:00:00.000Z",
    "isOutbound": False,
}

MESSAGE = {
    "conversationId": "-1001234567890",
    "telegramMessageId": "42",
    "telegramTimestamp": "2026-12-22T09:59:00Z",
    "chatType": "private",
    "content": "Select a provider:",
    "messageType": "TEXT",
    "isOutbound": False,
    "inlineKeyboard": KEYBOARD,
}


def test_inline_keyboard_of_accepts_storage_and_rest_shapes():
    assert mapping.inline_keyboard_of({"inlineKeyboard": KEYBOARD}) == KEYBOARD
    # REST/history inlineButtons: raw mtcute kinds become unsupported; everything
    # else lands in the same closed set; decoded `data` is dropped.
    raw = {
        "inlineButtons": [
            [
                {"text": "Uno", "type": "callback", "dataB64": "YQ==", "data": "a"},
                {"text": "Dos", "type": "url", "url": "https://example.org"},
            ],
            [{"text": "App", "type": "webview", "url": "https://app.example.org"}],
            [{"text": "2FA", "type": "callback", "dataB64": "Yg==", "requiresPassword": True}],
        ]
    }
    assert mapping.inline_keyboard_of(raw) == [
        [
            {"type": "callback", "text": "Uno", "dataB64": "YQ=="},
            {"type": "url", "text": "Dos", "url": "https://example.org"},
        ],
        [{"type": "unsupported", "kind": "webview", "text": "App"}],
        [{"type": "unsupported", "kind": "callback_password", "text": "2FA"}],
    ]
    # Missing → None (unknown); [] → [] (removed); garbage → None, never a clear.
    assert mapping.inline_keyboard_of({}) is None
    assert mapping.inline_keyboard_of({"inlineKeyboard": []}) == []
    assert mapping.inline_keyboard_of({"inlineKeyboard": "nope"}) is None
    assert mapping.inline_keyboard_of({"inlineKeyboard": [[{"type": "url", "text": "x"}]]}) is None
    assert mapping.inline_keyboard_of({"inlineKeyboard": [[{"text": "sin tipo"}]]}) is None


def test_to_insert_kwargs_carries_inline_keyboard_only_when_present():
    kwargs = mapping.to_insert_kwargs(MESSAGE)
    assert kwargs is not None
    assert kwargs["inline_keyboard"] == KEYBOARD
    assert mapping.to_insert_kwargs({**MESSAGE, "inlineKeyboard": None})["inline_keyboard"] is None
    assert mapping.to_insert_kwargs({**MESSAGE, "inlineKeyboard": []})["inline_keyboard"] is None


def test_to_keyboard_kwargs():
    assert mapping.to_keyboard_kwargs(EVENT) == {
        "chat_id": -1001234567890,
        "telegram_message_id": 42,
        "inline_keyboard": KEYBOARD,
        "edited_at": "2026-12-22T10:00:00.000Z",
    }
    # Removal is a valid snapshot; malformed events are dropped, never a clear.
    assert mapping.to_keyboard_kwargs({**EVENT, "inlineKeyboard": []})["inline_keyboard"] == []
    assert mapping.to_keyboard_kwargs({**EVENT, "inlineKeyboard": None}) is None
    assert mapping.to_keyboard_kwargs({**EVENT, "inlineKeyboard": "x"}) is None
    assert mapping.to_keyboard_kwargs({**EVENT, "telegramMessageId": "x"}) is None
    assert mapping.to_keyboard_kwargs({**EVENT, "conversationId": None}) is None
    # Offsets normalised to UTC in toISOString() form.
    assert (
        mapping.to_keyboard_kwargs({**EVENT, "editDate": "2026-12-22T12:00:00+02:00"})["edited_at"]
        == "2026-12-22T10:00:00.000Z"
    )


def test_handle_keyboard_filters_the_account(monkeypatch):
    calls = []

    async def fake_apply(pool, **kwargs):
        calls.append(kwargs)
        return 7

    monkeypatch.setattr(db, "apply_keyboard_change", fake_apply)
    asyncio.run(nats_consumer._handle_keyboard({**EVENT, "account": "professional"}, None, "personal"))
    assert calls == []
    asyncio.run(nats_consumer._handle_keyboard({k: v for k, v in EVENT.items() if k != "account"}, None, "personal"))
    asyncio.run(nats_consumer._handle_keyboard({**EVENT, "account": "professional"}, None, "professional"))
    assert len(calls) == 2
    asyncio.run(nats_consumer._handle_keyboard({"account": "personal"}, None, "personal"))
    assert len(calls) == 2


# ── SQL against a real Postgres ─────────────────────────────────────────────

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


async def _with_db(fn):
    import asyncpg

    pool = await asyncpg.create_pool(DSN, min_size=1, max_size=2)
    try:
        async with pool.acquire() as conn:
            await conn.execute(SCHEMA)
            await conn.executemany(
                "INSERT INTO messages (wa_message_id, account_id, platform, message_type, content, metadata) "
                "VALUES ($1, $2, 'telegram', $3, $4, $5::jsonb)",
                [
                    ("tg_-1001234567890_42", "telegram:personal", "TEXT", "Select a provider:",
                     json.dumps({"telegram_message_id": 42, "sender_name": "Hermes"})),
                    ("tg_-1001234567890_43", "telegram:personal", "TEXT", "sin teclado", None),
                    ("professional:tg_-1001234567890_42", "telegram:professional", "TEXT", "de pro", None),
                ],
            )
        return await fn(pool)
    finally:
        await pool.close()


async def _row(pool, wa_id):
    row = await pool.fetchrow(
        "SELECT content, is_edited, metadata FROM messages WHERE wa_message_id = $1", wa_id
    )
    return row["content"], row["is_edited"], json.loads(row["metadata"]) if row["metadata"] else {}


@needs_db
def test_apply_keyboard_change_shape_idempotency_and_removal(monkeypatch):
    monkeypatch.setattr(db, "ACCOUNT", "personal")

    async def scenario(pool):
        first = await db.apply_keyboard_change(
            pool, -1001234567890, 42, KEYBOARD, "2026-12-22T10:00:00.000Z"
        )
        assert first is not None
        content, edited, meta = await _row(pool, "tg_-1001234567890_42")
        # Keyboard-only write: text, is_edited and the rest of metadata intact.
        assert (content, edited) == ("Select a provider:", False)
        assert meta["sender_name"] == "Hermes"
        assert meta["inline_keyboard"] == KEYBOARD
        assert meta["inline_keyboard_at"] == "2026-12-22T10:00:00.000Z"
        assert "edit_history" not in meta and "edited_at" not in meta

        # Same snapshot again → nothing to write.
        assert await db.apply_keyboard_change(
            pool, -1001234567890, 42, KEYBOARD, "2026-12-22T10:01:00.000Z"
        ) is None
        assert (await _row(pool, "tg_-1001234567890_42"))[2]["inline_keyboard_at"] == "2026-12-22T10:00:00.000Z"

        # Menu step: same text, new buttons. An older editDate never overwrites.
        next_rows = [[{"type": "callback", "text": "Siguiente", "dataB64": "bXA6Mg=="}]]
        assert await db.apply_keyboard_change(
            pool, -1001234567890, 42, next_rows, "2026-12-22T09:59:00.000Z"
        ) is None
        assert await db.apply_keyboard_change(
            pool, -1001234567890, 42, next_rows, "2026-12-22T10:05:00.000Z"
        ) is not None
        _, _, meta = await _row(pool, "tg_-1001234567890_42")
        assert meta["inline_keyboard"] == next_rows
        assert meta["inline_keyboard_at"] == "2026-12-22T10:05:00.000Z"

        # Removal: [] clears a recorded keyboard.
        assert await db.apply_keyboard_change(
            pool, -1001234567890, 42, [], "2026-12-22T10:06:00.000Z"
        ) is not None
        _, _, meta = await _row(pool, "tg_-1001234567890_42")
        assert meta["inline_keyboard"] == []

        # [] on a row that never had a keyboard recorded: not written.
        assert await db.apply_keyboard_change(
            pool, -1001234567890, 43, [], "2026-12-22T10:00:00.000Z"
        ) is None
        _, _, meta = await _row(pool, "tg_-1001234567890_43")
        assert "inline_keyboard" not in meta

        # Unknown row and the other account are untouched.
        assert await db.apply_keyboard_change(
            pool, -1001234567890, 999, KEYBOARD, "2026-12-22T10:00:00.000Z"
        ) is None
        assert "inline_keyboard" not in (await _row(pool, "professional:tg_-1001234567890_42"))[2]

    asyncio.run(_with_db(scenario))


@needs_db
def test_apply_keyboard_change_professional_namespace(monkeypatch):
    monkeypatch.setattr(db, "ACCOUNT", "professional")

    async def scenario(pool):
        assert await db.apply_keyboard_change(
            pool, -1001234567890, 42, KEYBOARD, "2026-12-22T10:00:00.000Z"
        ) is not None
        assert (await _row(pool, "professional:tg_-1001234567890_42"))[2]["inline_keyboard"] == KEYBOARD
        assert "inline_keyboard" not in (await _row(pool, "tg_-1001234567890_42"))[2]

    asyncio.run(_with_db(scenario))
