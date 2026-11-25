"""HTML 抽取：去脚本样式，保留标题层级与正文。"""

from __future__ import annotations

from pathlib import Path

DROP_TAGS = ("script", "style", "noscript", "svg", "nav", "footer", "form")


def extract(path: Path) -> tuple[str, dict]:
    from bs4 import BeautifulSoup

    raw = path.read_text(encoding="utf-8", errors="replace")
    soup = BeautifulSoup(raw, "html.parser")
    for tag in soup.find_all(DROP_TAGS):
        tag.decompose()

    for tag in soup.find_all(["h1", "h2", "h3", "h4", "h5", "h6"]):
        level = int(tag.name[1])
        text = tag.get_text(" ", strip=True)
        tag.replace_with(f"\n\n{'#' * level} {text}\n\n")

    for tag in soup.find_all(["p", "div", "br", "li", "tr"]):
        tag.insert_before("\n")

    text = soup.get_text("\n", strip=True)
    lines = [line.strip() for line in text.splitlines()]
    compact: list[str] = []
    for line in lines:
        if not line:
            if compact and compact[-1] != "":
                compact.append("")
            continue
        compact.append(line)
    return "\n".join(compact).strip(), {"length": len(raw)}
