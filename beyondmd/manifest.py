"""增量清单：记录源文件指纹，避免每次全量重抽。"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path


class Manifest:
    def __init__(self, path: Path):
        self.path = path
        self.entries: dict[str, dict] = {}
        if path.exists():
            try:
                self.entries = json.loads(path.read_text(encoding="utf-8"))
            except (json.JSONDecodeError, OSError):
                self.entries = {}

    def is_fresh(self, rel: str, size: int, mtime: float, target: Path) -> bool:
        old = self.entries.get(rel)
        if not old:
            return False
        if abs(old.get("mtime", 0) - mtime) >= 1e-6 or old.get("size") != size:
            return False
        # 空 out 表示这份拷贝与别处内容相同、已并入主产物，自身不再产出文件
        if old.get("out") == "":
            alias = old.get("alias_of")
            if alias:
                return Path(alias).exists()
            # 或者抽不出文本，本来就不产出文件
            return bool(old.get("empty"))
        if not target.exists():
            return False
        return old.get("out") == str(target)

    def record(self, rel: str, **info) -> None:
        self.entries[rel] = info

    def drop(self, rel: str) -> None:
        self.entries.pop(rel, None)

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(
            json.dumps(self.entries, ensure_ascii=False, indent=1, sort_keys=True),
            encoding="utf-8",
        )

    # ---- 内容寻址：同一份文件在库里存三份时只转写一次 ----

    def digest_of(self, path: Path) -> str:
        hasher = hashlib.blake2b(digest_size=16)
        with path.open("rb") as handle:
            for block in iter(lambda: handle.read(1024 * 1024), b""):
                hasher.update(block)
        return hasher.hexdigest()

    def reuse_for_digest(self, digest: str, exclude: str) -> str | None:
        for rel, info in self.entries.items():
            if rel == exclude or info.get("digest") != digest:
                continue
            out = info.get("out")
            if out and Path(out).exists():
                return out
        return None
