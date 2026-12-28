"""Real-time capture via NATS — replaces the Telethon events handler.

Subscribes to the connector's flat subject `telegram.MessageReceived` and keeps
only the events tagged with THIS instance's account (event.account, added to the
connector publisher). Because each connector (personal / professional) stamps its
own account, a shared-group message — which both connectors publish — is processed
exactly once per sync instance, under the correct account namespace. No second
Telegram session is opened here.

Text edits arrive on `telegram.MessageEdited` (our own through the connector's
POST /messages/edit, and the ones Telegram dispatches) and are recorded on the
row like the WhatsApp connector does: content = new text, is_edited = true, the
replaced text appended to metadata.edit_history, metadata.edited_at.

Delivery (DGX-2202): both subjects are captured by the JetStream stream
`telegram` (declared here, idempotent; a stream also stores the connector's
plain core publishes, so the publisher and its other core subscribers are
untouched) and read through one durable consumer per account and subject. What
the connector publishes while this process is down is delivered when it comes
back; history.run's 30-min backfill stays as the safety net. Without JetStream
the old core subscription (at-most-once) is used and logged.

`telegram.MessageDeleted` flags rows deleted (no backfill; a connector with
persisted state replays missed ones through catchUp). Reaction events are not
published.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import ssl

import asyncpg
import nats
from nats.js.api import ConsumerConfig, DiscardPolicy, RetentionPolicy, StorageType

from sync import db, mapping, media_download, avatar_sync
from sync.connector_client import ConnectorClient

logger = logging.getLogger(__name__)

SUBJECT = "telegram.MessageReceived"
# CONTRACT: nats.telegram-connector.message-edited.v1
EDIT_SUBJECT = "telegram.MessageEdited"
# CONTRACT: nats.telegram-connector.message-keyboard-changed.v1
KEYBOARD_SUBJECT = "telegram.MessageKeyboardChanged"
# CONTRACT: nats.telegram.message-deleted.v1
DELETED_SUBJECT = "telegram.MessageDeleted"
STREAM_SUBJECTS = [SUBJECT, EDIT_SUBJECT, KEYBOARD_SUBJECT, DELETED_SUBJECT]
# CONTRACT: nats.telegram-sync.jetstream-stream.v1
STREAM = "telegram"
# 72 h / 256 MiB: a sync down for a weekend still catches up; older is the backfill's.
STREAM_MAX_AGE_S = 72 * 3600
STREAM_MAX_BYTES = 256 * 1024 * 1024
# A payload that keeps raising is dropped after this many tries instead of looping.
MAX_DELIVER = 5


def _tls_context(nats_url: str) -> ssl.SSLContext | None:
    if not nats_url.startswith("tls://"):
        return None
    ca = os.environ.get("NATS_CA_CERT")
    ctx = ssl.create_default_context()
    if ca and os.path.exists(ca):
        ctx.load_verify_locations(ca)
    return ctx


async def _handle_event(event: dict, pool: asyncpg.Pool, connector: ConnectorClient,
                        account: str) -> None:
    # Account filter — drop events that belong to the other Telegram account.
    # `or 'personal'` (not a default arg) so a null/empty account is treated as
    # personal too: during the phased rollout (connector not yet emitting the
    # account field) the personal sync keeps ingesting while the professional one
    # waits for account-tagged events.
    if (event.get("account") or "personal") != account:
        return

    kwargs = mapping.to_insert_kwargs(event)
    if kwargs is None:
        return

    try:
        message_id, is_new = await db.insert_message_ex(pool, **kwargs)
    except Exception as e:
        logger.error("insert failed for tg msg %s: %s", event.get("telegramMessageId"), e)
        return
    if message_id is None:
        return

    mt = kwargs["message_type"]
    chat_id = kwargs["chat_id"]

    logger.info(
        "Message: dir=%s type=%s text=%s chat=%s new=%s",
        kwargs["direction"], mt, bool(kwargs["content"]), chat_id, is_new,
    )

    if mt in mapping.DOWNLOADABLE_TYPES:
        asyncio.create_task(
            media_download.download_and_store_media(connector, pool, event, message_id, mt)
        )

    if not is_new:
        return

    # Lazy avatars for the conversation and the sender.
    asyncio.create_task(
        avatar_sync.ensure_conversation_avatar(
            connector, pool, str(chat_id), chat_title=kwargs["chat_title"]
        )
    )
    if kwargs["sender_id"]:
        asyncio.create_task(
            avatar_sync.ensure_participant_avatar(
                connector, pool, str(kwargs["sender_id"]),
                name=kwargs["sender_name"], username=event.get("senderUsername"),
            )
        )


async def _handle_edit(event: dict, pool: asyncpg.Pool, account: str) -> None:
    # Same account filter as messages: each sync records only its own account.
    if (event.get("account") or "personal") != account:
        return
    kwargs = mapping.to_edit_kwargs(event)
    if kwargs is None:
        return
    try:
        row_id = await db.mark_message_edited(pool, **kwargs)
    except Exception as e:
        logger.error("edit failed for tg msg %s/%s: %s",
                     kwargs["chat_id"], kwargs["telegram_message_id"], e)
        return
    logger.info(
        "Edit: chat=%s msg=%s source=%s recorded=%s",
        kwargs["chat_id"], kwargs["telegram_message_id"], kwargs["source"], row_id is not None,
    )


async def _handle_keyboard(event: dict, pool: asyncpg.Pool, account: str) -> None:
    # Same account filter as messages and edits.
    if (event.get("account") or "personal") != account:
        return
    kwargs = mapping.to_keyboard_kwargs(event)
    if kwargs is None:
        return
    try:
        row_id = await db.apply_keyboard_change(pool, **kwargs)
    except Exception as e:
        logger.error("keyboard change failed for tg msg %s/%s: %s",
                     kwargs["chat_id"], kwargs["telegram_message_id"], e)
        return
    logger.info(
        "Keyboard: chat=%s msg=%s recorded=%s",
        kwargs["chat_id"], kwargs["telegram_message_id"], row_id is not None,
    )


async def _handle_deleted(event: dict, pool: asyncpg.Pool, account: str) -> None:
    if (event.get("account") or "personal") != account:
        return
    # A raise is redelivered by JetStream.
    await db.mark_deleted(pool, event["messageIds"], event.get("channelId"))


async def run(pool: asyncpg.Pool, connector: ConnectorClient, account: str) -> None:
    """Connect to NATS and stream realtime events until cancelled. nats-py
    auto-reconnects; we only retry the INITIAL connect."""
    nats_url = os.environ.get("NATS_URL", "nats://localhost:4222")
    tls = _tls_context(nats_url)

    while True:
        try:
            nc = await nats.connect(
                servers=[nats_url],
                user=os.environ.get("NATS_USER"),
                password=os.environ.get("NATS_PASSWORD"),
                tls=tls,
                name=f"telegram-sync-{account}",
                max_reconnect_attempts=-1,
                reconnect_time_wait=2,
            )
            break
        except Exception as e:
            logger.error("NATS connect failed (%s) — retrying in 5s", e)
            await asyncio.sleep(5)

    logger.info("NATS connected (%s); subscribing to %s for account=%s",
                nats_url, ", ".join(STREAM_SUBJECTS), account)

    async def _cb(msg):
        try:
            event = json.loads(msg.data)
        except Exception as e:
            logger.warning("bad NATS payload: %s", e)
            return
        await _handle_event(event, pool, connector, account)

    async def _edit_cb(msg):
        try:
            event = json.loads(msg.data)
        except Exception as e:
            logger.warning("bad NATS edit payload: %s", e)
            return
        await _handle_edit(event, pool, account)

    async def _keyboard_cb(msg):
        try:
            event = json.loads(msg.data)
        except Exception as e:
            logger.warning("bad NATS keyboard payload: %s", e)
            return
        await _handle_keyboard(event, pool, account)

    async def _deleted_cb(msg):
        try:
            event = json.loads(msg.data)
        except Exception as e:
            logger.warning("bad NATS delete payload: %s", e)
            return
        await _handle_deleted(event, pool, account)

    try:
        js = nc.jetstream()
        try:
            await js.add_stream(
                name=STREAM, subjects=STREAM_SUBJECTS,
                storage=StorageType.FILE, retention=RetentionPolicy.LIMITS,
                discard=DiscardPolicy.OLD, max_age=STREAM_MAX_AGE_S,
                max_bytes=STREAM_MAX_BYTES,
            )
        except Exception as e:
            # Exists with another config (the other account's sync wins the race,
            # an operator tuned it, or a stream created before DGX-2452): keep
            # its config, but make sure every subject we consume is captured —
            # a subject outside the stream is dropped without a trace.
            info = await js.stream_info(STREAM)
            existing = list(getattr(info.config, "subjects", None) or [])
            missing = [subj for subj in STREAM_SUBJECTS if subj not in existing]
            if missing:
                cfg = info.config
                cfg.subjects = existing + missing
                try:
                    await js.update_stream(config=cfg)
                    logger.info("JetStream stream %s updated with subjects %s", STREAM, missing)
                except Exception as ue:
                    logger.warning(
                        "JetStream stream %s could not add subjects %s (%s): those events will be dropped",
                        STREAM, missing, ue,
                    )
            logger.info("JetStream stream %s already present (%s)", STREAM, e)
        # Auto-ack after the callback returns; a raise is redelivered (max MAX_DELIVER).
        # One config per call: nats-py fills filter/deliver subject into the object.
        await js.subscribe(SUBJECT, durable=f"telegram-sync-{account}", stream=STREAM,
                           cb=_cb, config=ConsumerConfig(max_deliver=MAX_DELIVER))
        await js.subscribe(EDIT_SUBJECT, durable=f"telegram-sync-{account}-edit",
                           stream=STREAM, cb=_edit_cb,
                           config=ConsumerConfig(max_deliver=MAX_DELIVER))
        await js.subscribe(KEYBOARD_SUBJECT, durable=f"telegram-sync-{account}-keyboard",
                           stream=STREAM, cb=_keyboard_cb,
                           config=ConsumerConfig(max_deliver=MAX_DELIVER))
        await js.subscribe(DELETED_SUBJECT, durable=f"telegram-sync-{account}-deleted",
                           stream=STREAM, cb=_deleted_cb,
                           config=ConsumerConfig(max_deliver=MAX_DELIVER))
        logger.info("JetStream durable consumers attached for account=%s", account)
    except Exception as e:
        logger.warning("JetStream unavailable (%s): core subscribe, at-most-once", e)
        await nc.subscribe(SUBJECT, cb=_cb)
        await nc.subscribe(EDIT_SUBJECT, cb=_edit_cb)
        await nc.subscribe(KEYBOARD_SUBJECT, cb=_keyboard_cb)
        await nc.subscribe(DELETED_SUBJECT, cb=_deleted_cb)

    async def _deleted_cb(msg):
        try:
            event = json.loads(msg.data)
            if (event.get("account") or "personal") != account:
                return
            await db.mark_deleted(pool, event["messageIds"], event.get("channelId"))
        except Exception as e:
            logger.error("delete event failed: %s (%s)", e, msg.data)

    await nc.subscribe(DELETED_SUBJECT, cb=_deleted_cb)

    # Keep the task alive forever; nats-py handles reconnects under the hood.
    try:
        await asyncio.Event().wait()
    finally:
        try:
            await nc.drain()
        except Exception:
            pass
