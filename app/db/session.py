import sqlalchemy.ext.asyncio as sa_async

from app.core.config import settings


# Use existing configuration values with fallbacks
engine_kwargs = {
    # Connection timeout - how long to wait for a connection from the pool
    "pool_timeout": settings.postgres.ENGINE_POOL_TIMEOUT,
    # Recycle connections after this many seconds
    "pool_recycle": settings.postgres.ENGINE_POOL_RECYCLE,
    # Maximum number of connections to keep in the pool
    "pool_size": settings.postgres.ENGINE_POOL_SIZE,
    # Maximum overflow connections allowed beyond pool_size
    "max_overflow": settings.postgres.ENGINE_MAX_OVERFLOW,
    # Connection pre-ping to verify connection is still alive
    "pool_pre_ping": settings.postgres.ENGINE_POOL_PING,
}

engine = sa_async.create_async_engine(
    settings.postgres.DATABASE_URL,
    **engine_kwargs,
)

AsyncSessionLocal = sa_async.async_sessionmaker(
    bind=engine,
    class_=sa_async.AsyncSession,
    autocommit=False,
    autoflush=False,
    expire_on_commit=False,
)
