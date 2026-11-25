"""PDF 抽取：正文 + 书签目录转成章节标题。

书签是 PDF 里唯一自带的结构信息，把它落到真正的 `##` 标题上，
后端的 title 通道和 chunk 边界才能用上；只把目录堆在文首是没用的。
"""

from __future__ import annotations

from pathlib import Path

MAX_HEADING = 4


def _outline_entries(reader) -> list[tuple[int, int, str]]:
    entries: list[tuple[int, int, str]] = []

    def walk(items, level: int) -> None:
        for item in items:
            if isinstance(item, list):
                walk(item, level + 1)
                continue
            try:
                page = reader.get_destination_page_number(item)
            except Exception:
                page = None
            title = str(getattr(item, "title", "") or "").strip()
            if page is None or page < 0 or not title:
                continue
            entries.append((page, level, title))

    try:
        walk(reader.outline or [], 0)
    except Exception:
        return []
    return entries


def extract(path: Path) -> tuple[str, dict]:
    from pypdf import PdfReader

    reader = PdfReader(str(path))
    pages: list[str] = []
    for page in reader.pages:
        try:
            pages.append((page.extract_text() or "").strip())
        except Exception:
            pages.append("")

    by_page: dict[int, list[tuple[int, str]]] = {}
    seen: set[tuple[int, str]] = set()
    for page, level, title in _outline_entries(reader):
        key = (page, title)
        if key in seen or page >= len(pages):
            continue
        seen.add(key)
        by_page.setdefault(page, []).append((level, title))

    chunks: list[str] = []
    blank_pages = 0
    for index, text in enumerate(pages, 1):
        headings = [
            "#" * min(level + 2, MAX_HEADING) + " " + title
            for level, title in by_page.get(index, [])
        ]
        if not text and not headings:
            blank_pages += 1
            continue
        body = [*headings]
        if text:
            body.append(text)
        chunks.append("\n\n".join(body))

    meta = {
        "pages": len(pages),
        "text_pages": len(pages) - blank_pages,
        "toc_entries": sum(len(v) for v in by_page.values()),
    }
    return "\n\n".join(chunks).strip(), meta
