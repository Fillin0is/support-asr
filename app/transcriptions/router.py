"""HTTP API for recognition and persistent recording history."""

import asyncio
from typing import Annotated, Any

from botocore.exceptions import ClientError
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import PlainTextResponse, Response, StreamingResponse
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from app.transcriptions import service, history
from app.transcriptions.dependencies import ParsedFile, get_parsed_audio, get_asr_model, get_s3_client
from app.transcriptions.engine import ModelBusyError
from app.transcriptions.schemas import RecordPage, RecordDetail, RecognitionDetail, CorrectionsPatch
from app.storage.audio import head_audio, open_audio, parse_range, audio_chunks

router = APIRouter()
S3Client = Annotated[Any, Depends(get_s3_client)]


@router.post("/transcriptions/recognize_audio", response_class=PlainTextResponse)
async def recognize_audio(
    request: Request,
    parsed: Annotated[ParsedFile, Depends(get_parsed_audio)],
    model: Annotated[Any, Depends(get_asr_model)],
    s3_client: S3Client,
) -> PlainTextResponse:
    # Admission happens before S3 and DB writes. Single process, no task queue.
    lock: asyncio.Lock = request.app.state.recognition_lock
    if lock.locked():
        raise HTTPException(429, "Модель занята обработкой другой записи")
    async with lock:
        try:
            outcome = await service.recognize_audio(
                model, s3_client, parsed.file_bytes, parsed.filename,
            )
        except ModelBusyError as error:
            raise HTTPException(429, str(error)) from error
        except service.InvalidAudioError as error:
            raise HTTPException(400, str(error)) from error
        except service.RecognitionFailedError as error:
            raise HTTPException(500, {
                "message": str(error),
                "record_id": error.record_id,
                "recognition_id": error.recognition_id,
            }) from error
    return PlainTextResponse(
        content=outcome.text,
        headers={
            "Content-Disposition": 'attachment; filename="transcription.txt"',
            "X-Record-ID": str(outcome.record_id),
            "X-Recognition-ID": str(outcome.recognition_id),
        },
    )


@router.get("/records", response_model=RecordPage)
async def list_records(
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> RecordPage:
    return await history.get_records(limit, offset)


@router.get("/records/{record_id}", response_model=RecordDetail)
async def record_detail(record_id: int) -> RecordDetail:
    try:
        return await history.get_record(record_id)
    except LookupError as error:
        raise HTTPException(404, str(error)) from error


@router.get("/recognitions/{recognition_id}", response_model=RecognitionDetail)
async def recognition_detail(recognition_id: int) -> RecognitionDetail:
    try:
        return await history.get_recognition(recognition_id)
    except LookupError as error:
        raise HTTPException(404, str(error)) from error


@router.patch("/recognitions/{recognition_id}/corrections", response_model=RecognitionDetail)
async def save_corrections(recognition_id: int, patch: CorrectionsPatch) -> RecognitionDetail:
    try:
        return await history.save_corrections(recognition_id, patch)
    except LookupError as error:
        raise HTTPException(404, str(error)) from error
    except history.EditConflictError as error:
        raise HTTPException(409, str(error)) from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.get("/records/{record_id}/audio", response_class=StreamingResponse)
@router.head("/records/{record_id}/audio", include_in_schema=False)
async def audio(record_id: int, request: Request, s3_client: S3Client) -> Response:
    try:
        key = await history.get_audio_key(record_id)
    except LookupError as error:
        raise HTTPException(404, str(error)) from error
    try:
        metadata = await run_in_threadpool(head_audio, s3_client, key)
        size = metadata["ContentLength"]
        try:
            byte_range = parse_range(request.headers.get("range"), size)
        except ValueError:
            return Response(status_code=416, headers={
                "Content-Range": f"bytes */{size}", "Accept-Ranges": "bytes",
            })
        length = byte_range[1] - byte_range[0] + 1 if byte_range else size
        headers = {
            "Accept-Ranges": "bytes", "Content-Length": str(length),
            "Cache-Control": "private, no-store",
            "Content-Disposition": 'inline; filename="recording.mp3"',
        }
        if byte_range:
            headers["Content-Range"] = f"bytes {byte_range[0]}-{byte_range[1]}/{size}"
        status_code = 206 if byte_range else 200
        if request.method == "HEAD":
            return Response(status_code=status_code, headers=headers, media_type="audio/mpeg")
        body = await run_in_threadpool(open_audio, s3_client, key, byte_range)
    except ClientError as error:
        if str(error.response.get("Error", {}).get("Code")) in ("404", "NoSuchKey", "NotFound"):
            raise HTTPException(404, "Аудио отсутствует в хранилище") from error
        raise
    return StreamingResponse(
        audio_chunks(body), status_code=status_code, media_type="audio/mpeg",
        headers=headers, background=BackgroundTask(body.close),
    )
