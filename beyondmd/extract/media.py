"""音视频抽取：faster-whisper 转写成带时间戳的分段文本。"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

_MODELS: dict[str, object] = {}


def _model(size: str):
    if size not in _MODELS:
        from faster_whisper import WhisperModel

        _MODELS[size] = WhisperModel(size, device="cpu", compute_type="int8")
    return _MODELS[size]


def _stamp(seconds: float) -> str:
    total = int(seconds)
    return f"{total // 3600:02d}:{total % 3600 // 60:02d}:{total % 60:02d}"


def has_audio(path: Path) -> bool:
    """无声视频没有转写价值，先用 ffprobe 挡掉，省掉整段 ASR。"""
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return True
    proc = subprocess.run(
        [ffprobe, "-v", "error", "-select_streams", "a", "-show_entries",
         "stream=codec_type", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, timeout=120,
    )
    return "audio" in (proc.stdout or "")


def extract(path: Path, size: str = "small") -> tuple[str, dict]:
    if not has_audio(path):
        return "", {"note": "没有音轨，跳过转写"}
    model = _model(size)
    segments, info = model.transcribe(
        str(path), vad_filter=True, beam_size=1, language="zh"
    )
    lines = [f"[{_stamp(s.start)}] {s.text.strip()}" for s in segments if s.text.strip()]
    meta = {
        "duration": round(float(info.duration), 1),
        "segments": len(lines),
        "model": size,
    }
    if not lines:
        return "", {**meta, "note": "没有检测到语音"}
    return "\n".join(lines), meta
