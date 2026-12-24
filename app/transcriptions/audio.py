import json
import math
import subprocess
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class AudioInfo:
    duration_seconds: float
    channels: int


def inspect_audio(audio_path: Path) -> AudioInfo:
    completed = subprocess.run(
        [
            "ffprobe",
            "-v", "error",
            "-select_streams", "a:0",
            "-show_entries",
            "format=duration:stream=codec_name,channels",
            "-of", "json",
            str(audio_path),
        ],
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )

    metadata = json.loads(completed.stdout)
    streams = metadata.get("streams", [])

    if not streams or streams[0].get("codec_name") != "mp3":
        raise ValueError("В файле не найден аудиопоток MP3")

    duration = float(metadata["format"]["duration"])
    channels = int(streams[0]["channels"])

    if not math.isfinite(duration) or duration <= 0 or channels <= 0:
        raise ValueError("Некорректная длительность или число каналов")

    return AudioInfo(
        duration_seconds=duration,
        channels=channels,
    )
