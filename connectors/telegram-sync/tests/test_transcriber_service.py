"""Service mode: con STT_TURBO_URL el sync POSTea al servicio (LiteLLM, alias `stt`) y no carga modelo local."""
import httpx

from sync import transcriber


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
