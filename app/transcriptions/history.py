"""Read saved data and update corrections, never original model output."""

from copy import deepcopy

from sqlalchemy import func

from app.db.session import AsyncSessionLocal
from app.transcriptions import repository
from app.transcriptions.schemas import (
    RecordDetail, RecordPage, RecordSummary, RecognitionDetail, RecognitionSummary,
    CorrectionsPatch,
)


class EditConflictError(ValueError):
    pass


async def get_records(limit: int, offset: int) -> RecordPage:
    async with AsyncSessionLocal() as session:
        items, total = await repository.list_records(session, limit, offset)
        return RecordPage(items=[RecordSummary.model_validate(item) for item in items],
                          total=total, limit=limit, offset=offset)


async def get_record(record_id: int) -> RecordDetail:
    async with AsyncSessionLocal() as session:
        record = await repository.get_record(session, record_id)
        if record is None:
            raise LookupError("Запись не найдена")
        runs = await repository.list_recognitions(session, record_id)
        data = RecordSummary.model_validate(record).model_dump()
        if runs:
            data.update(latest_recognition_id=runs[0].id, latest_status=runs[0].status)
        return RecordDetail(**data, recognitions=[RecognitionSummary.model_validate(run) for run in runs])


async def get_recognition(recognition_id: int) -> RecognitionDetail:
    async with AsyncSessionLocal() as session:
        run = await repository.get_recognition(session, recognition_id)
        if run is None:
            raise LookupError("Распознавание не найдено")
        return RecognitionDetail.model_validate(run)


async def get_audio_key(record_id: int) -> str:
    async with AsyncSessionLocal() as session:
        record = await repository.get_record(session, record_id)
        if record is None:
            raise LookupError("Запись не найдена")
        return record.storage_key


async def save_corrections(recognition_id: int, patch: CorrectionsPatch) -> RecognitionDetail:
    async with AsyncSessionLocal.begin() as session:
        run = await repository.get_recognition(session, recognition_id, for_update=True)
        if run is None:
            raise LookupError("Распознавание не найдено")
        if run.status != "completed" or run.result is None:
            raise EditConflictError("Редактировать можно только завершённое распознавание")
        if run.updated_at != patch.expected_updated_at:
            raise EditConflictError("Расшифровка уже изменена. Получи актуальную версию и повтори правки")
        corrections = apply_corrections(run.result, run.corrections, patch)
        run.corrections = corrections
        run.updated_at = func.clock_timestamp()
        await session.flush()
        await session.refresh(run)
        result = RecognitionDetail.model_validate(run)
    return result


def apply_corrections(original: dict, existing: dict, patch: CorrectionsPatch) -> dict:
    corrections = deepcopy(existing or {})
    for edit in patch.edits:
        segments = original.get(edit.variant, {}).get("segments", [])
        segment = next((item for index, item in enumerate(segments)
                        if item.get("id", index) == edit.segment_id), None)
        if segment is None:
            raise ValueError(f"Сегмент {edit.variant}/{edit.segment_id} не найден")
        key = str(edit.segment_id)
        values = corrections.setdefault(edit.variant, {})
        if edit.text == segment["text"]:
            values.pop(key, None)
        else:
            values[key] = edit.text
        if not values:
            corrections.pop(edit.variant, None)
    return corrections
