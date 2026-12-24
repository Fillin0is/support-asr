"""Byte ranges for the audio player; S3 credentials stay on the server."""

import re

from app.core.config import settings


def parse_range(header: str | None, size: int) -> tuple[int, int] | None:
    if header is None:
        return None
    match = re.fullmatch(r"bytes=(\d*)-(\d*)", header.strip())
    if not match or size <= 0 or not any(match.groups()):
        raise ValueError("Некорректный Range")
    first, last = match.groups()
    if not first:
        length = int(last)
        if length <= 0:
            raise ValueError("Некорректный Range")
        return max(0, size - length), size - 1
    start = int(first)
    end = min(int(last), size - 1) if last else size - 1
    if start >= size or end < start:
        raise ValueError("Range за пределами файла")
    return start, end


def head_audio(client, key: str):
    return client.head_object(Bucket=settings.s3.BUCKET, Key=key)


def open_audio(client, key: str, byte_range):
    options = {"Bucket": settings.s3.BUCKET, "Key": key}
    if byte_range is not None:
        options["Range"] = f"bytes={byte_range[0]}-{byte_range[1]}"
    return client.get_object(**options)["Body"]


def audio_chunks(body):
    try:
        yield from body.iter_chunks(chunk_size=64 * 1024)
    finally:
        body.close()
