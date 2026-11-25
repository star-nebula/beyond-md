"""命令行入口。"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from . import __version__, engine, index
from .config import DEFAULT_EXCLUDES, VANILLA_VAULT, ExtractOptions, db_path


def _options(args) -> ExtractOptions:
    kinds = tuple(args.kinds) if args.kinds else ("pdf", "docx", "pptx", "xlsx", "html")
    excludes = DEFAULT_EXCLUDES + tuple(args.exclude or ())
    return ExtractOptions(
        vault=Path(args.vault).resolve(),
        kinds=kinds,
        excludes=excludes,
        force=args.force,
        out=VANILLA_VAULT,
    )


def _print(text: str) -> None:
    # Windows 控制台默认 GBK，抽取出的文本常含 • § 等字符
    sys.stdout.write(text + "\n")


def _setup_stdout() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass


def cmd_build(args) -> int:
    options = _options(args)
    if not options.vault.exists():
        _print(f"源库不存在: {options.vault}")
        return 2
    stats = index.build(options, progress=_print if args.verbose else None)
    removed = index.prune(options, progress=_print if args.verbose else None) if args.prune else []
    _print(
        f"扫描 {stats.scanned}｜抽取 {stats.extracted}｜跳过 {stats.skipped}"
        f"｜失败 {stats.failed}｜空文本 {stats.empty}"
        f"｜{stats.chars:,} 字符｜{stats.seconds:.1f}s"
    )
    if removed:
        _print(f"清理失效产物 {len(removed)} 个")
    return 1 if stats.failed else 0


def cmd_reindex(args) -> int:
    _print(engine.reindex(full=args.full, timeout=args.timeout))
    return 0


def cmd_status(args) -> int:
    info = engine.status()
    keys = ("vault", "total", "indexed", "pending", "chunks", "failed_indexing",
            "last_indexed", "db_size_mb", "active_model")
    for key in keys:
        if key in info:
            _print(f"{key:14} {info[key]}")
    return 0


def cmd_search(args) -> int:
    results = engine.search(
        args.query,
        limit=args.limit,
        mode=args.mode,
        path=args.path,
        graph=args.graph,
        depth=args.depth,
        folder=args.folder,
        as_json=args.json,
    )
    if not results:
        _print("没有命中")
        return 0
    if args.json:
        import json as _json

        _print(_json.dumps(results, ensure_ascii=False, indent=1))
        return 0
    for item in results:
        score = item.get("score")
        rel = item.get("path", "")
        source = engine.source_of(rel).as_posix()
        head = f"{score:.3f}  {source}" if isinstance(score, (int, float)) else f"    -  {source}"
        _print(head)
        if args.snippet and item.get("snippet"):
            snippet = " ".join(str(item["snippet"]).split())
            _print(f"       {snippet[:args.snippet]}")
    return 0


def cmd_similar(args) -> int:
    results = engine.search(
        "",
        limit=args.limit,
        mode=args.mode,
        path=args.path,
        graph=False,
        folder=args.folder,
        as_json=args.json,
    )
    if not results:
        _print("没有相近条目")
        return 0
    self_rel = args.path if args.path.endswith(".md") else f"{args.path}.md"
    for item in results:
        rel = item.get("path", "")
        score = item.get("score")
        if rel == self_rel:
            continue
        source = engine.source_of(rel).as_posix()
        prefix = f"{score:.3f}" if isinstance(score, (int, float)) else "    -"
        _print(f"{prefix}  {source}")
    return 0


def cmd_read(args) -> int:
    # 用户给的是源文件路径，镜像 vault 里的产物名是「源路径 + .md」
    rel = args.path if args.path.endswith(".md") else f"{args.path}.md"
    _print(engine.read(rel, snippet=args.snippet))
    return 0


def cmd_doctor(args) -> int:
    binary = engine.engine_binary()
    _print(f"engine   {binary} {'OK' if binary.exists() else '缺失'}")
    _print(f"db       {db_path()} {'OK' if db_path().exists() else '未建'}")
    _print(f"vault    {VANILLA_VAULT}")
    try:
        info = engine.status()
        _print(f"indexed  {info.get('indexed')}/{info.get('total')}  chunks={info.get('chunks')}")
    except engine.EngineError as exc:
        _print(f"status   {exc}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="beyondmd",
        description="把库里非 markdown 的内容抽成可检索文本，由 hybrid search 索引",
    )
    parser.add_argument("--version", action="version", version=f"beyondmd {__version__}")
    subs = parser.add_subparsers(dest="command", required=True)

    build = subs.add_parser("build", help="抽取非 md 文件并生成旁路文档")
    build.add_argument("--vault", required=True, help="源库根目录")
    build.add_argument("--kinds", nargs="*", help="pdf docx pptx xlsx html media")
    build.add_argument("--exclude", nargs="*", help="额外排除的目录名")
    build.add_argument("--force", action="store_true", help="忽略指纹全量重抽")
    build.add_argument("--prune", action="store_true", help="删除源文件已不存在的产物")
    build.add_argument("-v", "--verbose", action="store_true")
    build.set_defaults(func=cmd_build)

    reindex = subs.add_parser("reindex", help="重建索引")
    reindex.add_argument("--full", action="store_true", help="强制全量重建")
    reindex.add_argument("--timeout", type=int, default=None)
    reindex.set_defaults(func=cmd_reindex)

    status = subs.add_parser("status", help="查看索引状态")
    status.set_defaults(func=cmd_status)

    search = subs.add_parser("search", help="检索")
    search.add_argument("query", nargs="?", default="", help="缺省时配合 --path 做相似/图检索")
    search.add_argument("--limit", type=int, default=8)
    search.add_argument("--mode", choices=("hybrid", "semantic", "fulltext", "title"))
    search.add_argument("--path", help="以某篇产物为查询找语义相近的条目")
    search.add_argument("--graph", action="store_true", help="改用链接图遍历（需 --path）")
    search.add_argument("--depth", type=int, default=1)
    search.add_argument("--folder", help="限定目录")
    search.add_argument("--snippet", type=int, default=0, help="附加摘录长度")
    search.add_argument("--json", action="store_true")
    search.set_defaults(func=cmd_search)

    similar = subs.add_parser("similar", help="找与某个产物语义相近的条目")
    similar.add_argument("path", help="产物相对路径（.pdf.md 那种）")
    similar.add_argument("--limit", type=int, default=8)
    similar.add_argument("--mode", choices=("semantic", "hybrid"))
    similar.add_argument("--folder")
    similar.add_argument("--json", action="store_true")
    similar.set_defaults(func=cmd_similar)

    read = subs.add_parser("read", help="读取已抽取的正文")
    read.add_argument("path")
    read.add_argument("--snippet", type=int, default=None)
    read.set_defaults(func=cmd_read)

    doctor = subs.add_parser("doctor", help="自检")
    doctor.set_defaults(func=cmd_doctor)

    return parser


def main(argv: list[str] | None = None) -> int:
    _setup_stdout()
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except engine.EngineError as exc:
        _print(f"引擎错误: {exc}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
