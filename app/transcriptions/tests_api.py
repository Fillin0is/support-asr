"""No GPU, real recordings, DB writes or S3 operations in these tests."""
import asyncio
import copy
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.transcriptions.router import router
from app.transcriptions.dependencies import get_asr_model, get_s3_client
from app.transcriptions.schemas import CorrectionsPatch
from app.transcriptions.history import apply_corrections
from app.transcriptions import service
from app.storage.audio import parse_range

NOW = datetime.now(timezone.utc)
ORIGINAL = {v: {"text": "Привет", "segments": [{"id": 0, "start": 0.0, "end": 1.0, "text": "Привет"}]} for v in ("e2e", "raw")}


class Body:
    def __init__(self, data): self.data, self.closed = data, False
    def iter_chunks(self, **kwargs): yield self.data
    def close(self): self.closed = True


class FakeS3:
    def __init__(self): self.body = None
    def head_object(self, **kwargs): return {"ContentLength": 10}
    def get_object(self, **kwargs):
        data = b"0123456789"
        if "Range" in kwargs:
            start, end = map(int, kwargs["Range"][6:].split("-"))
            data = data[start:end + 1]
        self.body = Body(data)
        return {"Body": self.body}


class ContractTests(unittest.TestCase):
    def setUp(self):
        self.s3 = FakeS3()
        self.app = FastAPI()
        self.app.include_router(router)
        self.app.state.recognition_lock = asyncio.Lock()
        self.app.dependency_overrides[get_asr_model] = lambda: object()
        self.app.dependency_overrides[get_s3_client] = lambda: self.s3
        self.client = TestClient(self.app)
        self.addCleanup(self.client.close)

    def test_upload_keeps_txt_contract_and_returns_ids(self):
        with patch("app.transcriptions.router.service.recognize_audio", AsyncMock(return_value=service.RecognitionOutcome("=== e2e ===\nПривет", 1, 2))):
            response = self.client.post("/transcriptions/recognize_audio", files={"file": ("call.mp3", b"fixture", "audio/mpeg")})
        self.assertEqual(response.status_code, 200)
        self.assertIn("Привет", response.text)
        self.assertEqual(response.headers["x-recognition-id"], "2")

    def test_validation_and_invalid_audio(self):
        for name, data, status in [("a.mp3", b"", 422), ("a.wav", b"x", 415)]:
            self.assertEqual(self.client.post("/transcriptions/recognize_audio", files={"file": (name, data)}).status_code, status)
        with patch("app.transcriptions.router.service.recognize_audio", AsyncMock(side_effect=service.InvalidAudioError("bad mp3"))):
            self.assertEqual(self.client.post("/transcriptions/recognize_audio", files={"file": ("a.mp3", b"x")}).status_code, 400)

    def test_busy_rejected_before_registration(self):
        class Busy:
            def locked(self): return True
        self.app.state.recognition_lock = Busy()
        with patch("app.transcriptions.router.service.recognize_audio", AsyncMock()) as recognize:
            response = self.client.post("/transcriptions/recognize_audio", files={"file": ("call.mp3", b"fixture")})
        self.assertEqual(response.status_code, 429)
        recognize.assert_not_called()

    def test_model_failure_returns_error_and_saved_ids(self):
        failure = service.RecognitionFailedError(10, 20)
        with patch("app.transcriptions.router.service.recognize_audio", AsyncMock(side_effect=failure)):
            response = self.client.post("/transcriptions/recognize_audio", files={"file": ("call.mp3", b"fixture")})
        self.assertEqual(response.status_code, 500)
        self.assertEqual(response.json()["detail"]["recognition_id"], 20)
        self.assertEqual(response.json()["detail"]["record_id"], 10)
        self.assertNotIn("=== e2e ===", response.text)

    def test_history_list_and_pagination_validation(self):
        page = {"items": [{"id": 1, "filename": "call.mp3", "size_bytes": 10,
                "duration_seconds": 1.0, "created_at": NOW.isoformat(),
                "latest_recognition_id": 2, "latest_status": "failed"}],
                "total": 1, "limit": 10, "offset": 0}
        with patch("app.transcriptions.router.history.get_records", AsyncMock(return_value=page)) as listing:
            response = self.client.get("/records?limit=10&offset=0")
            listing.assert_awaited_once_with(10, 0)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["items"][0]["latest_status"], "failed")
        self.assertEqual(self.client.get("/records?limit=101").status_code, 422)
        self.assertEqual(self.client.get("/records?offset=-1").status_code, 422)

    def test_correction_conflicts_and_missing_segment(self):
        from app.transcriptions.history import EditConflictError
        body = {"expected_updated_at": NOW.isoformat(),
                "edits": [{"variant": "e2e", "segment_id": 0, "text": "Правка"}]}
        for error, status in ((LookupError("missing"), 404),
                              (EditConflictError("stale"), 409),
                              (ValueError("segment missing"), 422)):
            with patch("app.transcriptions.router.history.save_corrections", AsyncMock(side_effect=error)):
                self.assertEqual(self.client.patch("/recognitions/1/corrections", json=body).status_code, status)

    def test_audio_ranges_and_stream_close(self):
        with patch("app.transcriptions.router.history.get_audio_key", AsyncMock(return_value="fixture.mp3")):
            for header, expected in [(None, b"0123456789"), ("bytes=2-5", b"2345"), ("bytes=7-", b"789"), ("bytes=-3", b"789")]:
                response = self.client.get("/records/1/audio", headers={"Range": header} if header else {})
                self.assertEqual(response.status_code, 206 if header else 200)
                self.assertEqual(response.content, expected)
                self.assertEqual(int(response.headers["content-length"]), len(expected))
                self.assertTrue(self.s3.body.closed)
            self.s3.body = None
            head = self.client.head("/records/1/audio")
            self.assertEqual(head.status_code, 200)
            self.assertEqual(head.content, b"")
            self.assertIsNone(self.s3.body)
            for value in ("bytes=50-", "bytes=4-1", "bytes=0-1,4-5", "bytes=-0", "garbage"):
                response = self.client.get("/records/1/audio", headers={"Range": value})
                self.assertEqual(response.status_code, 416)
                self.assertEqual(response.headers["content-range"], "bytes */10")

    def test_missing_record(self):
        with patch("app.transcriptions.router.history.get_record", AsyncMock(side_effect=LookupError("not found"))):
            self.assertEqual(self.client.get("/records/999").status_code, 404)

    def test_correction_schema_rejects_duplicate_and_extra_fields(self):
        edit = {"variant": "e2e", "segment_id": 0, "text": "Правка"}
        for edits in ([edit, edit], [{**edit, "start": 12}], [{**edit, "variant": "other"}]):
            with self.assertRaises(ValidationError):
                CorrectionsPatch(edits=edits, expected_updated_at=NOW)

    def test_corrections_do_not_mutate_original_and_can_be_reset(self):
        original = copy.deepcopy(ORIGINAL)
        edit = {"variant": "e2e", "segment_id": 0, "text": "Здравствуйте"}
        patch_data = CorrectionsPatch(edits=[edit], expected_updated_at=NOW)
        corrected = apply_corrections(original, {}, patch_data)
        self.assertEqual(corrected, {"e2e": {"0": "Здравствуйте"}})
        self.assertEqual(original, ORIGINAL)
        edit["text"] = "Привет"
        self.assertEqual(apply_corrections(original, corrected, CorrectionsPatch(edits=[edit], expected_updated_at=NOW)), {})
        edit["segment_id"] = 999
        with self.assertRaises(ValueError):
            apply_corrections(original, {}, CorrectionsPatch(edits=[edit], expected_updated_at=NOW))

    def test_range_edges(self):
        self.assertEqual(parse_range("bytes=0-999", 10), (0, 9))
        self.assertEqual(parse_range("bytes=-100", 10), (0, 9))


class ServiceFailureTests(unittest.IsolatedAsyncioTestCase):
    async def test_failed_inference_is_saved_and_never_returned_as_success(self):
        context = AsyncMock()
        with (
            patch.object(service, "inspect_audio", return_value=SimpleNamespace(duration_seconds=1.0)),
            patch.object(service, "register_audio", AsyncMock(return_value=(10, 20))),
            patch.object(service, "transcribe_audio", side_effect=RuntimeError("model failure")),
            patch.object(service.AsyncSessionLocal, "begin", return_value=context),
            patch.object(service.transcriptions_repository, "finish_recognition", AsyncMock()) as finish,
            self.assertLogs(service.logger, level="ERROR"),
        ):
            with self.assertRaises(service.RecognitionFailedError) as raised:
                await service.recognize_audio(object(), object(), b"fixture", "call.mp3")
        self.assertEqual(raised.exception.recognition_id, 20)
        self.assertIsNone(finish.await_args.kwargs["result"])
        self.assertEqual(finish.await_args.kwargs["error_message"], "model failure")


if __name__ == "__main__": unittest.main()
