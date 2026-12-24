"""ORM-модели записей, заданий распознавания и сегментов."""


from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship
import sqlalchemy as sa

from datetime import datetime
from typing import Any

from app.db.base import Base


class Record(Base):
    __tablename__ = "records"

    id: Mapped[int] = mapped_column(primary_key=True)

    filename: Mapped[str] = mapped_column(sa.String(255))
    size_bytes: Mapped[int] = mapped_column(sa.BigInteger)
    duration_seconds: Mapped[float] = mapped_column(sa.Float)

    storage_key: Mapped[str] = mapped_column(
        sa.String(255),
        unique=True,
    )
    sha256: Mapped[str] = mapped_column(
        sa.String(64),
        unique=True,
    )

    created_at: Mapped[datetime] = mapped_column(
        sa.DateTime(timezone=True),
        server_default=sa.func.now(),
    )

    recognitions: Mapped[list["Recognition"]] = relationship(
        back_populates="record",
        lazy="raise",
    )


class Recognition(Base):
    __tablename__ = "recognitions"

    id: Mapped[int] = mapped_column(primary_key=True)

    record_id: Mapped[int] = mapped_column(
        sa.ForeignKey("records.id"),
        index=True,
    )

    status: Mapped[str] = mapped_column(sa.String(20))
    model_name: Mapped[str] = mapped_column(sa.String(100))

    parameters: Mapped[dict[str, Any]] = mapped_column(
        JSONB,
        default=dict,
    )

    result: Mapped[dict[str, Any] | None] = mapped_column(
        JSONB(none_as_null=True),
    )
    corrections: Mapped[dict[str, Any]] = mapped_column(
        JSONB,
        default=dict,
    )

    processing_seconds: Mapped[float | None]
    error_message: Mapped[str | None] = mapped_column(sa.String(512))

    created_at: Mapped[datetime] = mapped_column(
        sa.DateTime(timezone=True),
        server_default=sa.func.now(),
    )
    updated_at: Mapped[datetime] = mapped_column(
        sa.DateTime(timezone=True),
        server_default=sa.func.now(),
        onupdate=sa.func.now(),
    )

    record: Mapped[Record] = relationship(
        back_populates="recognitions",
        lazy="raise",
    )
