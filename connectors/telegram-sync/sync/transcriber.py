"""Transcription worker — faster-whisper audio transcription (pass 2).

Session-less: audio bytes are fetched from the connector
(GET /api/v1/messages/media/:chatId/:msgId) instead of being re-downloaded via
Telethon. The whisper core is unchanged.
"""
from __future__ import annotations

import asyncio
import logging
import os
import shutil

import asyncpg
import httpx

from sync import db, media_storage
from sync.connector_client import ConnectorClient

logger = logging.getLogger(__name__)

POLL_INTERVAL = 30  # seconds
DOWNLOADS_DIR = os.environ.get(
    "DOWNLOADS_DIR",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "downloads"),
)
os.makedirs(DOWNLOADS_DIR, exist_ok=True)
MIN_DISK_MB = 500

# Transient errors that should not burn retry attempts.
TRANSIENT_ERRORS = (ConnectionError, OSError, TimeoutError, asyncpg.PostgresError, httpx.HTTPError)


# 29-11 (Dani): con STT_TURBO_URL el audio se transcribe en el servicio — el `small` local
# fallaba en español coloquial. Sin la variable, modelo local como siempre.
# DGX-2023: el servicio es LiteLLM con el alias de papel `stt` (hoy Whisper large-v3-turbo:
# una nota de voz no es audio en directo) y la key `telegram-sync` (STT_LITELLM_KEY).
STT_TURBO_URL = os.environ.get("STT_TURBO_URL", "").rstrip("/")
STT_MODEL = os.environ.get("STT_MODEL", "stt")
STT_KEY = os.environ.get("STT_LITELLM_KEY", "")


def _load_model():
    """Load faster-whisper model (called once at startup). None ⇒ service mode."""
    if STT_TURBO_URL:
        logger.info(f"Transcribing via service: {STT_TURBO_URL}")
        return None

    from faster_whisper import WhisperModel

    model_name = os.environ.get("WHISPER_MODEL", "small")
    device = os.environ.get("WHISPER_DEVICE", "cpu")
    compute_type = os.environ.get("WHISPER_COMPUTE_TYPE", "int8")

    logger.info(f"Loading Whisper model: {model_name} (device={device}, compute={compute_type})")
    model = WhisperModel(model_name, device=device, compute_type=compute_type)
    logger.info("Whisper model loaded")
    return model


def _check_disk_space() -> bool:
    stat = shutil.disk_usage(DOWNLOADS_DIR)
    free_mb = stat.free / (1024 * 1024)
    return free_mb >= MIN_DISK_MB


def _transcribe(model, file_path: str) -> str:
    if model is None:
        # Service mode: sin language ⇒ autodetección, como language=None local.
        with open(file_path, "rb") as f:
            resp = httpx.post(
                f"{STT_TURBO_URL}/v1/audio/transcriptions",
                headers={"Authorization": f"Bearer {STT_KEY}"} if STT_KEY else {},
                files={"file": (os.path.basename(file_path), f)},
                data={"model": STT_MODEL},
                timeout=120,
            )
        resp.raise_for_status()
        text = (resp.json().get("text") or "").strip()
        logger.info(f"Transcribed {os.path.basename(file_path)} via service: {len(text)} chars")
        return text
    segments, info = model.transcribe(file_path, language=None)
    texts = [seg.text.strip() for seg in segments if seg.text.strip()]
    full_text = " ".join(texts)
    logger.info(
        f"Transcribed {os.path.basename(file_path)}: {info.language} "
        f"({info.language_probability:.0%}), {len(full_text)} chars"
    )
    return full_text


async def _download_audio(connector: ConnectorClient, chat_id: int, message_id: int,
                           stored_ref: str | None = None) -> str | None:
    """Fetch audio bytes — from the stored media when the attachment already has
    file_url (retries do not re-download it), else from the connector — and write
    to a temp file. Returns None if the message has no downloadable media."""
    data = None
    if stored_ref:
        try:
            data = await asyncio.to_thread(media_storage.download_media, stored_ref)
            if data:
                logger.info(f"Transcribing msg {message_id} from stored media")
        except Exception as e:
            logger.warning(f"Stored media for {message_id} unavailable ({e}); trying connector")
            data = None
    if not data:
        data = await connector.download_media(str(chat_id), message_id)
    if not data:
        return None
    os.makedirs(DOWNLOADS_DIR, exist_ok=True)
    path = os.path.join(DOWNLOADS_DIR, f"{chat_id}_{message_id}.oga")
    with open(path, "wb") as f:
        f.write(data)
    return path


def _log_failure(tg_msg_id: int, attempts: int, reason: str):
    if attempts >= db.MAX_TRANSCRIPTION_ATTEMPTS:
        logger.error(
            f"Transcription abandoned for {tg_msg_id} after {attempts} attempts: {reason}"
        )
    else:
        logger.warning(
            f"Transcription attempt {attempts}/{db.MAX_TRANSCRIPTION_ATTEMPTS} failed "
            f"for {tg_msg_id} ({reason}); retry scheduled"
        )


async def run(pool: asyncpg.Pool, connector: ConnectorClient):
    """Main transcription loop — poll for pending audio, fetch, transcribe, save."""
    await asyncio.sleep(10)  # let realtime/history populate the queue first

    model = await asyncio.get_event_loop().run_in_executor(None, _load_model)

    while True:
        try:
            row = await db.get_pending_transcription(pool, connector.account)
            if row is None:
                await asyncio.sleep(POLL_INTERVAL)
                continue

            msg_id = row["id"]
            tg_msg_id = row["telegram_message_id"]
            chat_id = row["chat_id"]
            chat_title = row.get("chat_title", "unknown")
            attempts = int(row.get("attempts", 0)) + 1

            logger.info(f"Transcribing msg {tg_msg_id} from {chat_title} (attempt {attempts})")
            await db.mark_transcription_processing(pool, msg_id)

            if not _check_disk_space():
                logger.warning("Low disk space — pausing transcription")
                await db.fail_transcription(pool, msg_id, "low_disk_space", increment_attempts=False)
                await asyncio.sleep(POLL_INTERVAL * 10)
                continue

            file_path = None
            try:
                stored_ref = await db.transcription_audio_ref(pool, msg_id)
                file_path = await _download_audio(connector, chat_id, tg_msg_id, stored_ref)
            except TRANSIENT_ERRORS as e:
                # Some chats' media consistently 500s from the connector; the
                # attempt counter plus the sweep's schedule stop it blocking the queue.
                _log_failure(tg_msg_id, await db.fail_transcription(
                    pool, msg_id, f"download:{e}", increment_attempts=True), f"download:{e}")
                continue

            if file_path is None:
                _log_failure(tg_msg_id, await db.fail_transcription(
                    pool, msg_id, "message_deleted", increment_attempts=True), "message_deleted")
                continue

            try:
                text = await asyncio.get_event_loop().run_in_executor(
                    None, _transcribe, model, file_path
                )
                if text:
                    await db.complete_transcription(pool, msg_id, text)
                    logger.info(
                        f"Transcription complete for {tg_msg_id}: {len(text)} chars "
                        f"(attempt {attempts}/{db.MAX_TRANSCRIPTION_ATTEMPTS})"
                    )
                else:
                    _log_failure(tg_msg_id, await db.fail_transcription(
                        pool, msg_id, "empty_transcription", increment_attempts=True), "empty_transcription")
            except Exception as e:
                logger.error(f"Transcription failed for {tg_msg_id}: {e}")
                _log_failure(tg_msg_id, await db.fail_transcription(
                    pool, msg_id, str(e)[:500], increment_attempts=True), str(e)[:500])
            finally:
                if file_path and os.path.exists(file_path):
                    try:
                        os.remove(file_path)
                    except OSError:
                        pass

        except Exception as e:
            logger.error(f"Transcription worker error: {e}")
            await asyncio.sleep(POLL_INTERVAL)
