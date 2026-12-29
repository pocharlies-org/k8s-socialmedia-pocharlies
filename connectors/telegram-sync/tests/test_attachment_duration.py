"""DGX-2263: audio/voice attachment duration flows from the connector event into
attachment_meta (and from there into attachments.duration_seconds).

Run: python3 -m unittest discover -s connectors/telegram-sync/tests
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sync import mapping  # noqa: E402


def voice_event(attachment):
    return {"messageType": "VOICE", "attachments": [attachment]}


class AttachmentDurationTest(unittest.TestCase):
    def test_voice_attachment_carries_duration_seconds(self):
        meta = mapping.attachment_meta(voice_event(
            {"type": "voice", "fileId": "f1", "mimeType": "audio/ogg", "durationSeconds": 7}
        ))
        self.assertEqual(meta["duration"], 7)

    def test_audio_attachment_carries_duration_seconds(self):
        meta = mapping.attachment_meta({
            "messageType": "AUDIO",
            "attachments": [{"type": "audio", "fileId": "f2", "mimeType": "audio/mpeg", "durationSeconds": 185}],
        })
        self.assertEqual(meta["duration"], 185)

    def test_attachment_without_duration_is_none(self):
        for event in (
            {"messageType": "PHOTO", "attachments": [{"type": "photo", "fileId": "f3"}]},
            {"messageType": "DOCUMENT", "attachments": [
                {"type": "document", "fileId": "f4", "fileName": "a.pdf", "mimeType": "application/pdf", "size": 10}
            ]},
            # Event from a connector version that did not emit durationSeconds yet.
            voice_event({"type": "voice", "fileId": "f5", "mimeType": "audio/ogg"}),
        ):
            with self.subTest(event=event["messageType"]):
                self.assertIsNone(mapping.attachment_meta(event)["duration"])

    def test_existing_fields_keep_their_names(self):
        meta = mapping.attachment_meta(voice_event(
            {"type": "voice", "fileId": "f1", "mimeType": "audio/ogg", "durationSeconds": 7}
        ))
        self.assertEqual(meta["mime_type"], "audio/ogg")
        self.assertIn("file_name", meta)
        self.assertIn("file_size", meta)


if __name__ == "__main__":
    unittest.main()
