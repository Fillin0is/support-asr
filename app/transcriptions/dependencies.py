from fastapi import File, HTTPException, UploadFile, status, Request

import os
from dataclasses import dataclass
from typing import Any


def get_asr_model(request: Request) -> Any:
    return request.app.state.asr_model


def get_s3_client(request: Request) -> Any:
    return request.app.state.s3_client


@dataclass
class ParsedFile:
    file_bytes: bytes
    filename: str
    suffix: str


async def get_parsed_audio(file: UploadFile = File(...)) -> ParsedFile:
    filename = file.filename or "audio"
    if len(filename) > 255:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Имя документа превышает длину в 255 символов"
        )
    suffix = os.path.splitext(filename)[1].lower()
    if suffix != ".mp3":
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="Неподдерживаемый формат аудио",
        )
    # Bound the extra in-memory copy (multipart has already been parsed).
    file_bytes = await file.read(50 * 1024 * 1024 + 1)
    if not file_bytes:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Аудиофайл пустой",
        )
    if len(file_bytes) > (50 * 1024 * 1024):
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail="Документ превышает допустимый размер",
        )
    
    return ParsedFile(
        file_bytes=file_bytes,
        filename=filename,
        suffix=suffix,
    )
