"""扩展名 → 抽取器。加格式只改这里。"""

from __future__ import annotations

from pathlib import Path

from . import media as media_mod
from . import office, pdf, web

EXT_MAP = {
    ".pdf": pdf.extract,
    ".docx": office.extract_docx,
    ".pptx": office.extract_pptx,
    ".xlsx": office.extract_xlsx,
    ".html": web.extract,
    ".htm": web.extract,
    ".mp4": media_mod.extract,
    ".mp3": media_mod.extract,
    ".wav": media_mod.extract,
    ".m4a": media_mod.extract,
}

EXTRACTORS = EXT_MAP


def extract_file(path: Path, **kwargs) -> tuple[str, dict]:
    handler = EXT_MAP.get(path.suffix.lower())
    if handler is None:
        raise RuntimeError(f"不支持的格式: {path.suffix}")
    return handler(path, **kwargs)
