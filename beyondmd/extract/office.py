"""Office 抽取：docx / pptx / xlsx。缺失依赖时降级为跳过并给出原因。"""

from __future__ import annotations

from pathlib import Path


def extract_docx(path: Path) -> tuple[str, dict]:
    import docx

    document = docx.Document(str(path))
    lines: list[str] = []
    for paragraph in document.paragraphs:
        text = (paragraph.text or "").strip()
        if not text:
            continue
        style = (paragraph.style.name or "") if paragraph.style else ""
        level = 0
        if style.lower().startswith("heading"):
            digits = "".join(ch for ch in style if ch.isdigit())
            level = int(digits) if digits else 2
        lines.append(("#" * min(level, 4) + " " + text) if level else text)

    for table in document.tables:
        for row in table.rows:
            cells = [(cell.text or "").strip().replace("\n", " ") for cell in row.cells]
            if any(cells):
                lines.append(" | ".join(cells))

    return "\n\n".join(lines).strip(), {"paragraphs": len(document.paragraphs)}


def extract_pptx(path: Path) -> tuple[str, dict]:
    try:
        from pptx import Presentation
    except ImportError as exc:
        raise RuntimeError("python-pptx 未安装（pip install python-pptx）") from exc

    presentation = Presentation(str(path))
    blocks: list[str] = []
    for index, slide in enumerate(presentation.slides, 1):
        parts = [f"<!-- slide {index} -->"]
        for shape in slide.shapes:
            if not getattr(shape, "has_text_frame", False):
                continue
            text = (shape.text_frame.text or "").strip()
            if text:
                parts.append(text)
        blocks.append("\n\n".join(parts))
    return "\n\n".join(blocks).strip(), {"slides": len(presentation.slides)}


def extract_xlsx(path: Path) -> tuple[str, dict]:
    import openpyxl

    workbook = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
    blocks: list[str] = []
    for sheet in workbook.worksheets:
        rows: list[str] = []
        for row in sheet.iter_rows(values_only=True):
            cells = ["" if cell is None else str(cell).strip() for cell in row]
            if any(cells):
                rows.append(" | ".join(cells))
            if len(rows) >= 4000:
                rows.append("…（超过 4000 行已截断）")
                break
        blocks.append(f"## {sheet.title}\n\n" + "\n".join(rows))
    workbook.close()
    return "\n\n".join(blocks).strip(), {"sheets": len(blocks)}
