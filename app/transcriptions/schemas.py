"""Public API contracts. Storage keys and credentials never leave the backend."""

from datetime import datetime
from typing import Any, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator


class RecordSummary(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    filename: str
    size_bytes: int
    duration_seconds: float
    created_at: datetime
    latest_recognition_id: int | None = None
    latest_status: str | None = None


class RecordPage(BaseModel):
    items: list[RecordSummary]
    total: int
    limit: int
    offset: int


class RecognitionSummary(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    record_id: int
    status: str
    model_name: str
    created_at: datetime
    updated_at: datetime
    processing_seconds: float | None
    error_message: str | None


class RecordDetail(RecordSummary):
    recognitions: list[RecognitionSummary]


class RecognitionDetail(RecognitionSummary):
    parameters: dict[str, Any]
    result: dict[str, Any] | None
    corrections: dict[str, Any]


class SegmentCorrection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    variant: Literal["e2e", "raw"]
    segment_id: int = Field(ge=0)
    text: str = Field(max_length=20000)


class CorrectionsPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    edits: list[SegmentCorrection] = Field(min_length=1, max_length=2000)
    expected_updated_at: datetime

    @model_validator(mode="after")
    def unique_segments(self) -> Self:
        keys = [(edit.variant, edit.segment_id) for edit in self.edits]
        if len(keys) != len(set(keys)):
            raise ValueError("Один сегмент нельзя передать дважды")
        if self.expected_updated_at.tzinfo is None:
            raise ValueError("expected_updated_at должен содержать часовой пояс")
        return self
