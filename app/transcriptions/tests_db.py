"""Opt-in PostgreSQL tests in a new isolated schema, removed after each test."""
import os
import unittest
from uuid import uuid4
from unittest.mock import patch, AsyncMock

import sqlalchemy as sa
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker

from app.core.config import settings
from app.db.base import Base
from app.transcriptions import repository, history, service
from app.transcriptions.schemas import CorrectionsPatch
from app.transcriptions.tests_api import ORIGINAL


@unittest.skipUnless(os.getenv("ASR_TEST_DATABASE") == "1", "Set ASR_TEST_DATABASE=1 for isolated PostgreSQL tests")
class PostgreSQLTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.schema = "asr_test_" + uuid4().hex
        self.engine = create_async_engine(settings.postgres.DATABASE_URL, execution_options={"schema_translate_map": {None: self.schema}})
        async with self.engine.begin() as conn:
            await conn.execute(sa.schema.CreateSchema(self.schema))
            await conn.run_sync(Base.metadata.create_all)
        self.factory = async_sessionmaker(self.engine, expire_on_commit=False)
        self.patches = [patch.object(history, "AsyncSessionLocal", self.factory), patch.object(service, "AsyncSessionLocal", self.factory)]
        for item in self.patches: item.start()
        async with self.factory.begin() as session:
            record = await repository.create_record(session, filename="test.mp3", size_bytes=4, duration_seconds=1.0, storage_key="test/" + uuid4().hex, sha256="a" * 64)
            run = await repository.create_recognition(session, record_id=record.id, model_name="test", parameters={})
            await repository.finish_recognition(session, recognition_id=run.id, processing_seconds=0.1, result=ORIGINAL)
            self.record_id, self.run_id = record.id, run.id

    async def asyncTearDown(self):
        for item in self.patches: item.stop()
        try:
            async with self.engine.begin() as conn:
                await conn.run_sync(Base.metadata.drop_all)
                await conn.execute(sa.schema.DropSchema(self.schema))
        finally:
            await self.engine.dispose()

    async def test_list_details_patch_conflict_and_persistence(self):
        page = await history.get_records(10, 0)
        self.assertEqual(page.total, 1)
        self.assertEqual(page.items[0].latest_status, "completed")
        detail = await history.get_record(self.record_id)
        self.assertEqual(len(detail.recognitions), 1)
        original = await history.get_recognition(self.run_id)
        patch_data = CorrectionsPatch(expected_updated_at=original.updated_at, edits=[{"variant": "e2e", "segment_id": 0, "text": "Исправлено"}])
        saved = await history.save_corrections(self.run_id, patch_data)
        self.assertEqual(saved.result, original.result)
        self.assertEqual(saved.corrections, {"e2e": {"0": "Исправлено"}})
        # A fresh DB session must see the changes.
        self.assertEqual((await history.get_recognition(self.run_id)).corrections, saved.corrections)
        with self.assertRaises(history.EditConflictError):
            await history.save_corrections(self.run_id, patch_data)

    async def test_duplicate_upload_reuses_record_without_s3_write(self):
        with patch.object(service, "upload_bytes") as upload:
            record_id, run_id = await service.register_audio(object(), file_bytes=b"test", filename="renamed.mp3", sha256="a" * 64, duration_seconds=1.0)
        self.assertEqual(record_id, self.record_id)
        self.assertNotEqual(run_id, self.run_id)
        upload.assert_not_called()
        self.assertEqual((await history.get_records(10, 0)).total, 1)

    async def test_interrupted_recovery(self):
        async with self.factory.begin() as session:
            pending = await repository.create_recognition(session, record_id=self.record_id, model_name="test", parameters={})
            pending_id = pending.id
        async with self.factory.begin() as session:
            self.assertEqual(await repository.fail_interrupted(session), 1)
        recovered = await history.get_recognition(pending_id)
        self.assertEqual(recovered.status, "failed")
        self.assertEqual((await history.get_recognition(self.run_id)).status, "completed")


if __name__ == "__main__": unittest.main()
