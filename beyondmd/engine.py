"""ohs 引擎调用。

索引库固定在项目 .data/ 下，靠 --db 传入，不依赖、也不改写
OBSIDIAN_VAULT_PATH 之类的全局环境变量。
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

from .config import VANILLA_VAULT, db_path, engine_binary


class EngineError(RuntimeError):
    pass


def _run(args: list[str], timeout: int | None = None) -> subprocess.CompletedProcess:
    binary = engine_binary()
    if not binary.exists():
        raise EngineError(f"找不到索引引擎: {binary}（可用 BEYONDMD_ENGINE 覆盖）")
    command = [str(binary), "--db", str(db_path()), *args]
    # 只对子进程生效：不读写用户级环境变量，也不影响主库索引。
    env = {
        **os.environ,
        "OBSIDIAN_VAULT_PATH": str(VANILLA_VAULT),
        "OBSIDIAN_IGNORE_PATTERNS": "",
        # 项目仓库的 .gitignore 忽略了 .data/，从 vault 上溯会被误判为整库被忽略
        "OBSIDIAN_RESPECT_GITIGNORE": "false",
    }
    return subprocess.run(
        command,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        # 引擎按 cwd 解析 --path 的相对路径，必须落在 vault 根上
        cwd=str(VANILLA_VAULT),
        env=env,
    )


def reindex(full: bool = False, timeout: int | None = None) -> str:
    VANILLA_VAULT.mkdir(parents=True, exist_ok=True)
    args = ["reindex", "--force"] if full else ["reindex"]
    proc = _run(args, timeout=timeout)
    output = (proc.stdout or "") + (proc.stderr or "")
    if "Done in" not in output and "indexed" not in output:
        raise EngineError(output.strip() or "reindex 没有输出")
    return output.strip()


def status() -> dict:
    proc = _run(["status"], timeout=120)
    raw = (proc.stdout or "").strip()
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise EngineError(raw or "status 输出无法解析") from exc


def search(
    query: str,
    limit: int = 8,
    mode: str | None = None,
    path: str | None = None,
    graph: bool = False,
    depth: int = 1,
    folder: str | None = None,
    as_json: bool = False,
) -> list[dict]:
    args: list[str] = []
    if mode:
        args += ["--mode", mode]
    # 只给 --path 是「以文档为查询找语义相近」；加 --related 才是走链接图
    if path:
        if not path.endswith(".md"):
            path = f"{path}.md"
        args += ["--path", path]
        if graph:
            args += ["--related", "--depth", str(depth), "--direction", "both"]
    if query:
        args.append(query)
    if folder:
        args += ["--folder", folder]
    args += ["--limit", str(limit), "--json"]
    proc = _run(args, timeout=300)
    raw = (proc.stdout or "").strip()
    if not raw:
        payload = (proc.stderr or "").strip()
        if payload:
            raise EngineError(payload)
        return []

    if raw.startswith("["):
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            pass

    # 兼容一条一行的 NDJSON 输出
    results: list[dict] = []
    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            results.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    if not results:
        raise EngineError(raw)
    return results


def read(rel: str, snippet: int | None = None) -> str:
    args = ["read", rel]
    if snippet:
        args += ["--snippet-length", str(snippet)]
    proc = _run(args, timeout=120)
    return (proc.stdout or "").strip()


def source_of(rel: str) -> Path:
    """产物相对路径 → 源文件相对路径（去掉尾部 .md）。"""
    return Path(rel[:-3] if rel.endswith(".md") else rel)
