"""扫描源库 → 抽成 md → 落到 .data/vault。

产物路径保持源库的相对路径，只加后缀（`a.pdf` → `a.pdf.md`），
这样检索结果里的路径能直接映射回原文件。
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from pathlib import Path

from .config import KIND_SUFFIX, ExtractOptions
from .extract import extract_file
from .manifest import Manifest


@dataclass
class Stats:
    scanned: int = 0
    extracted: int = 0
    skipped: int = 0
    failed: int = 0
    chars: int = 0
    empty: int = 0
    seconds: float = 0.0


def _iter_sources(vault: Path, kinds: tuple[str, ...], excludes: tuple[str, ...]):
    suffixes: set[str] = set()
    for kind in kinds:
        suffixes.update(KIND_SUFFIX.get(kind, ()))
    if not suffixes:
        return
    blocked = {vault / name for name in excludes}
    for path in vault.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in suffixes:
            continue
        if any(parent in blocked for parent in path.parents):
            continue
        yield path


def _target_for(rel: str, options: ExtractOptions) -> Path:
    return options.out / (rel + ".md")


def _frontmatter(source_rel: str, path: Path, meta: dict) -> str:
    lines = [
        "---",
        f"title: {path.name}",
        f"source: {source_rel}",
        "type: beyondmd-extract",
        f"ext: {path.suffix.lstrip('.').lower()}",
    ]
    for key, value in meta.items():
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            lines.append(f"{key}: {value}")
    lines.append("---")
    return "\n".join(lines)


MEDIA_KINDS = {"media"}


def build(options: ExtractOptions, progress=None) -> Stats:
    stats = Stats()
    started = time.time()
    manifest = Manifest(options.out.parent / "manifest.json")
    options.out.mkdir(parents=True, exist_ok=True)

    for path in _iter_sources(options.vault, options.kinds, options.excludes):
        stats.scanned += 1
        rel = path.relative_to(options.vault).as_posix()
        target = _target_for(rel, options)
        stat = path.stat()

        if not options.force and manifest.is_fresh(rel, stat.st_size, stat.st_mtime, target):
            stats.skipped += 1
            continue

        digest = None
        if MEDIA_KINDS & set(options.kinds):
            digest = manifest.digest_of(path)
            twin = manifest.reuse_for_digest(digest, rel)
            if twin and Path(twin).exists():
                # 同一份内容的另一份拷贝已转写过，直接复制产物，省掉重复 ASR
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(Path(twin).read_text(encoding="utf-8"), encoding="utf-8")
                stats.extracted += 1
                manifest.record(
                    rel,
                    size=stat.st_size,
                    mtime=stat.st_mtime,
                    out=str(target),
                    digest=digest,
                    reused_from=twin,
                )
                if progress:
                    progress(f"  = {rel}（内容重复，复用已有转写）")
                continue

        try:
            text, meta = extract_file(path, **_kwargs_for(path))
        except Exception as exc:  # 单个文件失败不中断整批
            stats.failed += 1
            manifest.record(
                rel,
                size=stat.st_size,
                mtime=stat.st_mtime,
                out=str(target),
                error=f"{type(exc).__name__}: {exc}",
            )
            if progress:
                progress(f"  ! {rel} — {type(exc).__name__}: {exc}")
            continue

        target.parent.mkdir(parents=True, exist_ok=True)
        body = text if text else "（该文件没有可抽取的文本层）"
        target.write_text(f"{_frontmatter(rel, path, meta)}\n\n{body}\n", encoding="utf-8")

        stats.extracted += 1
        stats.chars += len(text)
        if not text.strip():
            stats.empty += 1
        manifest.record(
            rel,
            size=stat.st_size,
            mtime=stat.st_mtime,
            out=str(target),
            chars=len(text),
            digest=digest,
        )
        if progress and text.strip():
            progress(f"  + {rel} ({len(text):,} 字符)")

    manifest.save()
    stats.seconds = time.time() - started
    return stats


def _kwargs_for(path: Path) -> dict:
    return {}


def prune(options: ExtractOptions, progress=None) -> list[str]:
    """删掉源文件已不存在的产物。"""
    removed: list[str] = []
    if not options.out.exists():
        return removed
    for produced in options.out.rglob("*.md"):
        rel = produced.relative_to(options.out).as_posix()
        if not rel.endswith(".md"):
            continue
        source_rel = rel[:-3]
        if not (options.vault / source_rel).exists():
            produced.unlink()
            removed.append(source_rel)
            if progress:
                progress(f"  - {source_rel}")
    return removed
