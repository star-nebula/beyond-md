"""路径与默认配置。

设计约束：
- 只读源库，产物一律写到本项目 .data/ 下，绝不往源库里写文件。
- 索引引擎用外部的 obsidian-hybrid-search CLI（ohs），安装位与原始安装隔离。
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_ROOT = PROJECT_ROOT / ".data"
VANILLA_VAULT = DATA_ROOT / "vault"
MANIFEST_PATH = DATA_ROOT / "manifest.json"

DB_NAME = ".obsidian-hybrid-search.db"
DEFAULT_ENGINE = Path(r"D:\AIPrograms\beyond-md\engine\ohs.cmd")

# 源库里这些目录一律不抽（本身就是噪声或不可读）
DEFAULT_EXCLUDES = (
    ".git",
    ".obsidian",
    ".trash",
    ".raw_sessions",
    ".sync_temp_dir",
    ".agent_scripts",
    "node_modules",
    "__pycache__",
)


def engine_binary() -> Path:
    raw = os.environ.get("BEYONDMD_ENGINE")
    return Path(raw) if raw else DEFAULT_ENGINE


def db_path() -> Path:
    return VANILLA_VAULT / DB_NAME


@dataclass
class ExtractOptions:
    vault: Path
    kinds: tuple[str, ...] = ("pdf", "docx", "pptx", "xlsx", "html")
    excludes: tuple[str, ...] = DEFAULT_EXCLUDES
    force: bool = False
    out: Path = VANILLA_VAULT
    extra: dict = field(default_factory=dict)


KIND_SUFFIX = {
    "pdf": (".pdf",),
    "docx": (".docx",),
    "pptx": (".pptx",),
    "xlsx": (".xlsx",),
    "html": (".html", ".htm"),
    "media": (".mp4", ".mp3", ".wav", ".m4a"),
}
