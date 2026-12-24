from fastapi import FastAPI

from contextlib import asynccontextmanager
from collections.abc import AsyncGenerator
from pathlib import Path
import asyncio
import logging

from botocore.exceptions import BotoCoreError, ClientError
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError, IntegrityError

from app.db.session import engine, AsyncSessionLocal
from app.transcriptions.repository import fail_interrupted

from app.transcriptions.engine import load_model
from app.transcriptions.router import router as transcriptions_router
from app.storage.client import create_s3_client


MODEL_DIR = (
    Path(__file__).resolve().parents[1] / "models" / "GigaAM-v4"
)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None, None]:
    try:
        # One backend owner per DB. A second process must not mark another
        # worker's in-flight recognitions as interrupted at startup.
        async with engine.connect() as owner:
            acquired = await owner.scalar(text("SELECT pg_try_advisory_lock(6033112026)"))
            await owner.commit()
            if not acquired:
                raise RuntimeError("Для этой БД уже запущен backend. Используй один worker")
            client = None
            try:
                async with AsyncSessionLocal.begin() as session:
                    count = await fail_interrupted(session)
                if count:
                    logging.getLogger(__name__).warning("Прерванных запусков восстановлено: %s", count)
                app.state.asr_model = load_model(MODEL_DIR)
                client = create_s3_client()
                app.state.s3_client = client
                app.state.recognition_lock = asyncio.Lock()
                yield
            finally:
                if client is not None:
                    client.close()
                if hasattr(app.state, "asr_model"):
                    del app.state.asr_model
                await owner.execute(text("SELECT pg_advisory_unlock(6033112026)"))
                await owner.commit()
    finally:
        await engine.dispose()


app = FastAPI(lifespan=lifespan)
app.include_router(transcriptions_router)


@app.exception_handler(SQLAlchemyError)
async def database_error(request, error):
    logging.getLogger(__name__).error("Ошибка БД", exc_info=(type(error), error, error.__traceback__))
    code = 409 if isinstance(error, IntegrityError) else 503
    return JSONResponse(status_code=code, content={"detail": "Конфликт сохранения данных" if code == 409 else "База данных временно недоступна"})


@app.exception_handler(BotoCoreError)
@app.exception_handler(ClientError)
async def storage_error(request, error):
    logging.getLogger(__name__).error("Ошибка S3", exc_info=(type(error), error, error.__traceback__))
    return JSONResponse(status_code=503, content={"detail": "Хранилище временно недоступно"})
