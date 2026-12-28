"""Service mode: con STT_TURBO_URL el sync POSTea al servicio (LiteLLM, alias `stt`) y no carga modelo local."""
import asyncio

import httpx

from sync import media_storage, transcriber


class _Resp:
    status_code = 200

    def __init__(self, text):
        self._text = text

    def raise_for_status(self):
        pass

    def json(self):
        return {"text": self._text}


def test_transcribe_uses_service(tmp_path, monkeypatch):
    audio = tmp_path / "a.oga"
    audio.write_bytes(b"ogg")
    seen = {}

    def fake_post(url, **kw):
        seen["url"] = url
        seen["data"] = kw["data"]
        seen["headers"] = kw["headers"]
        return _Resp("  hola  ")

    monkeypatch.setattr(transcriber, "STT_TURBO_URL", "http://litellm:4000")
    monkeypatch.setattr(transcriber, "STT_KEY", "k-telegram")
    monkeypatch.setattr(httpx, "post", fake_post)
    assert transcriber._transcribe(None, str(audio)) == "hola"
    assert seen["url"] == "http://litellm:4000/v1/audio/transcriptions"
    assert seen["data"] == {"model": "stt"}
    assert seen["headers"] == {"Authorization": "Bearer k-telegram"}


def test_load_model_skips_whisper_in_service_mode(monkeypatch):
    monkeypatch.setattr(transcriber, "STT_TURBO_URL", "http://stt-turbo:8000")
    assert transcriber._load_model() is None


def test_download_audio_prefers_stored_media_and_skips_connector(tmp_path, monkeypatch):
    seen = {}

    class _Connector:
        async def download_media(self, chat_id, msg_id):
            raise AssertionError("connector must not be called when media is stored")

    monkeypatch.setattr(transcriber, "DOWNLOADS_DIR", str(tmp_path))
    monkeypatch.setattr(media_storage, "download_media", lambda ref: seen.setdefault("ref", ref) and b"ogg")
    path = asyncio.run(transcriber._download_audio(_Connector(), 7, 42, "s3://bucket/attachments/1/a.oga"))
    assert seen["ref"] == "s3://bucket/attachments/1/a.oga"
    assert path is not None and open(path, "rb").read() == b"ogg"


def test_download_audio_falls_back_to_connector_if_stored_media_fails(tmp_path, monkeypatch):
    class _Connector:
        async def download_media(self, chat_id, msg_id):
            return b"from-connector"

    def boom(ref):
        raise RuntimeError("s3 down")

    monkeypatch.setattr(transcriber, "DOWNLOADS_DIR", str(tmp_path))
    monkeypatch.setattr(media_storage, "download_media", boom)
    path = asyncio.run(transcriber._download_audio(_Connector(), 7, 42, "s3://bucket/attachments/1/a.oga"))
    assert open(path, "rb").read() == b"from-connector"
