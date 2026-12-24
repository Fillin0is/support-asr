"""Запросы к БД для записей, заданий распознавания и сегментов."""


from typing import Any
from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.engine import RowMapping

from app.transcriptions.models import Record, Recognition


async def get_record_by_sha256(
    session: AsyncSession,
    sha256: str,
) -> Record | None:
    query = sa.select(Record).where(Record.sha256 == sha256)
    return await session.scalar(query)


async def create_record(
    session: AsyncSession,
    *,
    filename: str,
    size_bytes: int,
    duration_seconds: float,
    storage_key: str,
    sha256: str,
) -> Record:
    record = Record(
        filename=filename,
        size_bytes=size_bytes,
        duration_seconds=duration_seconds,
        storage_key=storage_key,
        sha256=sha256,
    )

    session.add(record)
    await session.flush()
    return record


async def list_records(
    session: AsyncSession, limit: int, offset: int,
) -> tuple[Sequence[RowMapping], int]:
    latest = sa.select(Recognition.id).where(Recognition.record_id == Record.id).order_by(
        Recognition.created_at.desc(), Recognition.id.desc()
    ).limit(1).correlate(Record).scalar_subquery()
    latest_status = sa.select(Recognition.status).where(Recognition.record_id == Record.id).order_by(
        Recognition.created_at.desc(), Recognition.id.desc()
    ).limit(1).correlate(Record).scalar_subquery()
    query = sa.select(
        Record.id, Record.filename, Record.size_bytes, Record.duration_seconds,
        Record.created_at, latest.label("latest_recognition_id"),
        latest_status.label("latest_status"),
    ).order_by(Record.created_at.desc(), Record.id.desc()).limit(limit).offset(offset)
    items = (await session.execute(query)).mappings().all()
    total = await session.scalar(sa.select(sa.func.count()).select_from(Record))
    return items, int(total or 0)


async def get_record(session: AsyncSession, record_id: int) -> Record | None:
    return await session.get(Record, record_id)


async def get_recognition(
    session: AsyncSession, recognition_id: int, *, for_update: bool = False,
) -> Recognition | None:
    query = sa.select(Recognition).where(Recognition.id == recognition_id)
    if for_update:
        query = query.with_for_update()
    return await session.scalar(query)


async def list_recognitions(session: AsyncSession, record_id: int) -> Sequence[Recognition]:
    query = sa.select(Recognition).where(Recognition.record_id == record_id).order_by(
        Recognition.created_at.desc(), Recognition.id.desc()
    )
    return (await session.scalars(query)).all()


async def fail_interrupted(session: AsyncSession) -> int:
    result = await session.execute(
        sa.update(Recognition).where(Recognition.status == "processing").values(
            status="failed", error_message="Обработка прервана перезапуском backend",
            updated_at=sa.func.now(),
        )
    )
    return result.rowcount


async def create_recognition(
    session: AsyncSession,
    *,
    record_id: int,
    model_name: str,
    parameters: dict[str, Any],
) -> Recognition:
    recognition = Recognition(
        record_id=record_id,
        status="processing",
        model_name=model_name,
        parameters=parameters,
    )

    session.add(recognition)
    await session.flush()

    return recognition


async def finish_recognition(
    session: AsyncSession,
    *,
    recognition_id: int,
    processing_seconds: float,
    result: dict[str, Any] | None,
    error_message: str | None = None,
) -> None:
    recognition = await session.get(Recognition, recognition_id)

    if recognition is None:
        raise LookupError(f"Распознавание {recognition_id} не найдено")

    if error_message is None and result is None:
        raise ValueError("Для успешного распознавания нужен результат")

    recognition.status = (
        "failed" if error_message is not None else "completed"
    )
    recognition.result = result
    recognition.processing_seconds = processing_seconds
    recognition.error_message = (
        error_message[:512] if error_message is not None else None
    )

    await session.flush()
