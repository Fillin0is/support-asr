"""Загрузка GigaAM и распознавание аудио без зависимости от HTTP и БД."""

from transformers import AutoModel
import torch

from threading import Lock
from pathlib import Path


_inference_lock = Lock()


class ModelBusyError(RuntimeError):
    pass


def load_model(model_dir: Path):
    if not model_dir.is_dir():
        raise FileNotFoundError(f"Каталог модели не найден {model_dir}")
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA недоступна")

    return AutoModel.from_pretrained(
        str(model_dir),
        trust_remote_code=True,
        local_files_only=True,
        device="cuda",
        fp16_encoder=True,
    ).eval()


def transcribe_audio(model, audio_path: Path):
    if not audio_path.is_file():
        raise FileNotFoundError(f"Запись не найдена: {audio_path}")

    if not _inference_lock.acquire(blocking=False):
        raise ModelBusyError("Модель занята обработкой другой записи")

    try:
        return model.transcribe_longform(
            str(audio_path),
            fr_batch_size=1,
            vad_batch_size=1,
        )
    finally:
        _inference_lock.release()
