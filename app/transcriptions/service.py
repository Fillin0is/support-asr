"""Сценарии обработки: хранилище, задания, распознавание и сохранение результатов."""


from sqlalchemy.exc import IntegrityError
from starlette.concurrency import run_in_threadpool

from tempfile import TemporaryDirectory
from pathlib import Path
from typing import Any
import hashlib
from uuid import uuid4
from dataclasses import asdict
from dataclasses import dataclass
from time import perf_counter
import logging
import subprocess

from app.db.session import AsyncSessionLocal
from app.storage.client import upload_bytes, delete_object
from app.transcriptions import repository as transcriptions_repository
from app.transcriptions.engine import ModelBusyError, transcribe_audio
from app.transcriptions.audio import inspect_audio

logger = logging.getLogger(__name__)


class InvalidAudioError(ValueError):
    pass


class RecognitionFailedError(RuntimeError):
    def __init__(self, record_id: int, recognition_id: int):
        super().__init__("Не удалось распознать запись. Аудио сохранено")
        self.record_id = record_id
        self.recognition_id = recognition_id


@dataclass(frozen=True)
class RecognitionOutcome:
    text: str
    record_id: int
    recognition_id: int


async def recognize_audio(
    model: Any,
    s3_client: Any,
    file_bytes: bytes,
    filename: str,
) -> RecognitionOutcome:
    with TemporaryDirectory(prefix="asr-") as directory:
        audio_path = Path(directory) / "input.mp3"

        await run_in_threadpool(audio_path.write_bytes, file_bytes)
        try:
            audio_info = await run_in_threadpool(inspect_audio, audio_path)
        except (ValueError, KeyError, TypeError, IndexError, subprocess.SubprocessError) as error:
            raise InvalidAudioError("Не удалось прочитать MP3 или определить длительность") from error
        sha256 = hashlib.sha256(file_bytes).hexdigest()

        record_id, recognition_id = await register_audio(
            s3_client,
            file_bytes=file_bytes,
            filename=filename,
            sha256=sha256,
            duration_seconds=audio_info.duration_seconds,
        )

        started = perf_counter()

        try:
            model_result = await run_in_threadpool(
                transcribe_audio,
                model,
                audio_path,
            )

            result = {
                variant: {
                    "text": model_result[variant].text,
                    "segments": [
                        {"id": index, **asdict(segment)}
                        for index, segment in enumerate(
                            model_result[variant].segments
                        )
                    ],
                }
                for variant in ("e2e", "raw")
            }

            lines = [f"Исходная запись: {filename}", ""]

            for variant in ("e2e", "raw"):
                lines.extend([f"=== {variant} ===", ""])

                for segment in result[variant]["segments"]:
                    lines.append(
                        f"[{segment['start']:.2f}–"
                        f"{segment['end']:.2f}] {segment['text']}"
                    )
                lines.append("")
            text = "\n".join(lines)

        except Exception as error:
            logger.exception("Ошибка распознавания %s", recognition_id)
            try:
                async with AsyncSessionLocal.begin() as session:
                    await transcriptions_repository.finish_recognition(
                        session,
                        recognition_id=recognition_id,
                        processing_seconds=perf_counter() - started,
                        result=None,
                        error_message=str(error),
                    )
            except Exception:
                logger.exception("Не удалось сохранить ошибку запуска %s", recognition_id)
            if isinstance(error, ModelBusyError):
                raise
            raise RecognitionFailedError(record_id, recognition_id) from error

        async with AsyncSessionLocal.begin() as session:
            await transcriptions_repository.finish_recognition(
                session,
                recognition_id=recognition_id,
                processing_seconds=perf_counter() - started,
                result=result,
            )

    return RecognitionOutcome(text, record_id, recognition_id)


async def register_audio(
    s3_client: Any,
    *,
    file_bytes: bytes,
    filename: str,
    sha256: str,
    duration_seconds: float,
) -> tuple[int, int]:
    parameters = {
        "fr_batch_size": 1,
        "vad_batch_size": 1,
    }

    async with AsyncSessionLocal.begin() as session:
        record = await transcriptions_repository.get_record_by_sha256(
            session,
            sha256,
        )

        if record is not None:
            recognition = await transcriptions_repository.create_recognition(
                session,
                record_id=record.id,
                model_name="GigaAM-v4",
                parameters=parameters,
            )
            return record.id, recognition.id

    storage_key = f"recordings/{uuid4().hex}/original.mp3"

    await run_in_threadpool(
        upload_bytes,
        s3_client,
        storage_key,
        file_bytes,
    )

    try:
        async with AsyncSessionLocal.begin() as session:
            record = await transcriptions_repository.create_record(
                session,
                filename=filename,
                size_bytes=len(file_bytes),
                duration_seconds=duration_seconds,
                storage_key=storage_key,
                sha256=sha256,
            )

            recognition = await transcriptions_repository.create_recognition(
                session,
                record_id=record.id,
                model_name="GigaAM-v4",
                parameters=parameters,
            )

            identifiers = record.id, recognition.id

    except IntegrityError:
        try:
            await run_in_threadpool(
                delete_object,
                s3_client,
                storage_key,
            )
        except Exception:
            logger.exception("Не удалось удалить лишний объект %s после отката", storage_key)
        # A concurrent upload may have committed the same SHA while we uploaded.
        async with AsyncSessionLocal.begin() as session:
            existing = await transcriptions_repository.get_record_by_sha256(session, sha256)
            if existing is None:
                raise
            recognition = await transcriptions_repository.create_recognition(
                session, record_id=existing.id, model_name="GigaAM-v4", parameters=parameters,
            )
            return existing.id, recognition.id
    except Exception:
        # Commit outcome can be unknown after a connection failure. Do not delete
        # an object that might already be referenced by a committed Record.
        logger.exception("Ошибка регистрации; объект %s оставлен для проверки", storage_key)
        raise

    return identifiers
