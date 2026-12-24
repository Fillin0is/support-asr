import sqlalchemy as sa
from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.dependencies import get_db, get_storage
from app.core.schemas import HealthStatusRead
from app.core.storage import Storage


router = APIRouter(prefix="/health", tags=["health"])

@router.get("/live", response_model=HealthStatusRead)
async def get_liveness() -> HealthStatusRead:
    return HealthStatusRead()

@router.get("/ready", response_model=HealthStatusRead)
async def get_readiness(
    db: AsyncSession = Depends(get_db),
    storage: Storage = Depends(get_storage)
) -> HealthStatusRead:
    try:
        await db.execute(sa.text("SELECT 1;"))
        await storage.check_bucket_access()
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Сервисные зависимости сейчас не работают"
        ) from e
    return HealthStatusRead()