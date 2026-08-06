"""PDF structure extraction.

PyMuPDF hands back text as blocks -> lines -> spans. Raw blocks are too granular
(a paragraph split across a column break becomes two blocks) and their reading
order is unreliable in multi-column layouts. This module:

  1. reads spans and rebuilds lines with de-hyphenation,
  2. sorts blocks into column-aware reading order,
  3. merges blocks that continue the same sentence,
  4. classifies each result as heading / paragraph / caption / formula / reference.

Coordinates are normalised to 0..1 so the frontend can overlay them at any zoom.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

import fitz

# A block shorter than this is treated as a label or page artefact, not prose.
_MIN_BLOCK_CHARS = 2
# How many pages `body_font_size` samples. Body text size stabilises within the
# first few pages, and scanning the whole document just to measure it would
# defeat the first-page-is-ready fast path for large PDFs.
_BODY_FONT_SAMPLE_PAGES = 20
# Fraction of page height within which a block is considered header/footer noise.
_MARGIN_BAND = 0.04
# A gap between two blocks wider than this (relative to font size) breaks a merge.
_MERGE_GAP_RATIO = 1.8

_HYPHEN_BREAK = re.compile(r"(\w)-\s*\n\s*(\w)")
_WHITESPACE = re.compile(r"[ \t ]+")
_PAGE_NUMBER = re.compile(r"^\s*(?:page\s*)?[ivxlcdm\d]{1,7}\s*$", re.IGNORECASE)
_SENTENCE_END = re.compile(r"[.!?。！？:;”\"')\]]\s*$")
_FORMULA_CHARS = set("∑∫∂√≈≠≤≥±×÷→←↔⇒⇔∈∀∃∇⊕⊗αβγδεθλμνπρσςτφχψωΓΔΘΛΞΠΣΦΨΩ")
_REFERENCE_HEAD = re.compile(
    r"^\s*\d*\.?\s*(references|bibliography|works cited|参考文献)\s*$", re.IGNORECASE
)
# A citation entry: "[12] ...", "(3) ...", "1. Author..." or "Author, A. ...".
_CITATION_ENTRY = re.compile(r"^\s*(?:\[\d+\]|\(\d+\)|\d{1,3}[.)]\s|[A-Z][\w'’-]+,\s*[A-Z])")
_CAPTION_HEAD = re.compile(
    r"^\s*(fig(?:ure)?|tab(?:le)?|alg(?:orithm)?|listing|eq(?:uation)?|图|表)"
    r"[\s.]*\d+[.:)\s]",
    re.IGNORECASE,
)
_LIST_ITEM = re.compile(r"^\s*(?:[-•*‣◦]|\(?\d{1,2}[.)]|[a-z][.)])\s+")


@dataclass
class ParsedBlock:
    """One paragraph-level unit with page-normalised coordinates."""

    page: int
    index: int
    text: str
    kind: str
    x0: float
    y0: float
    x1: float
    y1: float
    font_size: float

    @property
    def char_count(self) -> int:
        return len(self.text)


@dataclass
class ParsedDocument:
    page_count: int
    title: str
    author: str | None
    blocks: list[ParsedBlock] = field(default_factory=list)


@dataclass
class _RawBlock:
    """Intermediate block in absolute page coordinates."""

    text: str
    x0: float
    y0: float
    x1: float
    y1: float
    font_size: float
    bold_ratio: float
    line_count: int


def _clean(text: str) -> str:
    """Join wrapped lines into flowing text, undoing hyphenation."""
    text = _HYPHEN_BREAK.sub(r"\1\2", text)
    text = text.replace("\n", " ")
    text = _WHITESPACE.sub(" ", text)
    return text.strip()


def _is_noise(raw: _RawBlock, page_height: float) -> bool:
    """Drop page numbers and running heads sitting in the top/bottom margin."""
    if len(raw.text) < _MIN_BLOCK_CHARS:
        return True
    band = page_height * _MARGIN_BAND
    in_margin = raw.y1 <= band or raw.y0 >= page_height - band
    return in_margin and (_PAGE_NUMBER.match(raw.text) or len(raw.text) < 40)


def _extract_raw_blocks(page: fitz.Page) -> list[_RawBlock]:
    """Rebuild blocks from spans so font size and weight survive extraction."""
    data = page.get_text("dict")
    out: list[_RawBlock] = []

    for block in data.get("blocks", []):
        if block.get("type") != 0:  # 0 = text; images carry no translatable text
            continue
        lines: list[str] = []
        sizes: list[float] = []
        bold_chars = 0
        total_chars = 0

        for line in block.get("lines", []):
            parts = []
            for span in line.get("spans", []):
                span_text = span.get("text", "")
                if not span_text.strip():
                    continue
                parts.append(span_text)
                size = float(span.get("size", 0.0))
                n = len(span_text)
                sizes.extend([size] * n)
                total_chars += n
                # Bit 4 of the span flags marks a bold face.
                if span.get("flags", 0) & 16:
                    bold_chars += n
            if parts:
                lines.append("".join(parts))

        text = _clean("\n".join(lines))
        if not text:
            continue

        x0, y0, x1, y1 = block["bbox"]
        # Median font size resists outliers like a single superscript.
        sizes.sort()
        median = sizes[len(sizes) // 2] if sizes else 0.0
        out.append(
            _RawBlock(
                text=text,
                x0=x0,
                y0=y0,
                x1=x1,
                y1=y1,
                font_size=median,
                bold_ratio=(bold_chars / total_chars) if total_chars else 0.0,
                line_count=len(lines),
            )
        )
    return out


def _detect_columns(blocks: list[_RawBlock], page_width: float) -> int:
    """Return 1 or 2 — whether the page reads as a single or double column.

    A two-column page has most blocks confined to one half of the width and
    blocks present on both sides. Full-width blocks (titles, wide figures) are
    ignored for the vote but still placed correctly by the sort below.
    """
    mid = page_width / 2
    left = right = 0
    for b in blocks:
        width = b.x1 - b.x0
        if width > page_width * 0.62:  # spans the page — not a column member
            continue
        if b.x1 <= mid + page_width * 0.06:
            left += 1
        elif b.x0 >= mid - page_width * 0.06:
            right += 1
    return 2 if left >= 2 and right >= 2 else 1


def _sort_reading_order(blocks: list[_RawBlock], page_width: float) -> list[_RawBlock]:
    """Order blocks the way a human reads them, honouring two-column layouts."""
    if len(blocks) < 2:
        return blocks
    if _detect_columns(blocks, page_width) == 1:
        return sorted(blocks, key=lambda b: (round(b.y0, 1), b.x0))

    mid = page_width / 2
    full_width, left, right = [], [], []
    for b in blocks:
        if (b.x1 - b.x0) > page_width * 0.62:
            full_width.append(b)
        elif (b.x0 + b.x1) / 2 < mid:
            left.append(b)
        else:
            right.append(b)

    # Full-width blocks split the page into horizontal bands; within each band the
    # left column is read before the right one.
    full_width.sort(key=lambda b: b.y0)
    ordered: list[_RawBlock] = []
    boundaries = [0.0, *[b.y0 for b in full_width], float("inf")]

    for i in range(len(boundaries) - 1):
        top, bottom = boundaries[i], boundaries[i + 1]
        band = [b for col in (left, right) for b in col if top <= b.y0 < bottom]
        band.sort(key=lambda b: ((b.x0 + b.x1) / 2 >= mid, round(b.y0, 1), b.x0))
        ordered.extend(band)
        if i < len(full_width):
            ordered.append(full_width[i])
    return ordered


def _should_merge(prev: _RawBlock, cur: _RawBlock, page_width: float) -> bool:
    """True when `cur` continues the paragraph started in `prev`."""
    if abs(prev.font_size - cur.font_size) > 0.6:
        return False
    if _LIST_ITEM.match(cur.text) or _CAPTION_HEAD.match(cur.text):
        return False
    # A word split across the block boundary is unambiguous — merge regardless
    # of how far apart the boxes are (column and page breaks land here).
    if prev.text.endswith("-") and cur.text[:1].islower():
        return True
    if _SENTENCE_END.search(prev.text):
        return False
    # Otherwise a continuation starts lowercase or with a connector, never a
    # fresh capital.
    if not (cur.text[:1].islower() or cur.text[:1] in ",;"):
        return False
    same_column = abs(prev.x0 - cur.x0) < page_width * 0.05
    vertical_gap = cur.y0 - prev.y1
    if same_column and 0 <= vertical_gap <= prev.font_size * _MERGE_GAP_RATIO:
        return True
    # Column break: the text flows on even though the boxes are far apart.
    return vertical_gap < 0 and not same_column


def _merge_blocks(blocks: list[_RawBlock], page_width: float) -> list[_RawBlock]:
    merged: list[_RawBlock] = []
    for cur in blocks:
        if merged and _should_merge(merged[-1], cur, page_width):
            prev = merged[-1]
            if prev.text.endswith("-"):
                prev.text = prev.text[:-1] + cur.text  # rejoin the split word
            else:
                prev.text = f"{prev.text} {cur.text}".strip()
            prev.x0, prev.y0 = min(prev.x0, cur.x0), min(prev.y0, cur.y0)
            prev.x1, prev.y1 = max(prev.x1, cur.x1), max(prev.y1, cur.y1)
            prev.line_count += cur.line_count
            continue
        merged.append(cur)
    return merged


def _classify(raw: _RawBlock, body_size: float, in_references: bool) -> str:
    if _CAPTION_HEAD.match(raw.text):
        return "caption"
    is_short = len(raw.text) <= 120 and raw.line_count <= 2
    looks_prominent = raw.font_size > body_size * 1.12 or raw.bold_ratio > 0.6
    is_heading = is_short and looks_prominent and not _SENTENCE_END.search(raw.text)
    # Only citation-shaped blocks count as references. Reading order can place a
    # column that precedes the bibliography after it, so the latch alone would
    # mislabel ordinary prose.
    if in_references and not is_heading and _CITATION_ENTRY.match(raw.text):
        return "reference"
    symbol_ratio = sum(c in _FORMULA_CHARS for c in raw.text) / max(len(raw.text), 1)
    if symbol_ratio > 0.08 and raw.line_count <= 3:
        return "formula"
    return "heading" if is_heading else "paragraph"


def _body_font_size(blocks: list[_RawBlock]) -> float:
    """Most common font size weighted by text volume — i.e. the body text size."""
    if not blocks:
        return 10.0
    weights: dict[float, int] = {}
    for b in blocks:
        key = round(b.font_size, 1)
        weights[key] = weights.get(key, 0) + len(b.text)
    return max(weights.items(), key=lambda kv: kv[1])[0] or 10.0


def _read_doc_meta(
    path: str | Path, fallback_title: str
) -> tuple[fitz.Document, str, str | None, int]:
    """Open the PDF once and pull metadata used by both the eager and the
    background pass. The caller is responsible for closing the document."""
    doc = fitz.open(path)
    if doc.needs_pass:
        doc.close()
        raise ValueError("PDF 已加密，请先解除密码保护后再导入")
    meta = doc.metadata or {}
    title = (meta.get("title") or "").strip() or fallback_title
    author = (meta.get("author") or "").strip() or None
    return doc, title, author, doc.page_count


def body_font_size(path: str | Path) -> float:
    """Measure the body font size from a sample of the first pages.

    Used as the baseline for classifying headings vs body text. Only the first
    `_BODY_FONT_SAMPLE_PAGES` pages are scanned — enough for the size to
    stabilise — so a large PDF does not pay for a full pass just to measure it.
    """
    doc = fitz.open(path)
    try:
        if doc.needs_pass:
            raise ValueError("PDF 已加密，请先解除密码保护后再导入")
        all_blocks: list[_RawBlock] = []
        for page in doc:
            if page.number >= _BODY_FONT_SAMPLE_PAGES:
                break
            for b in _extract_raw_blocks(page):
                if not _is_noise(b, page.rect.height):
                    all_blocks.append(b)
        return _body_font_size(all_blocks)
    finally:
        doc.close()


def parse_pdf_pages(
    path: str | Path,
    fallback_title: str,
    page_numbers: list[int],
    body_size: float,
) -> list[ParsedBlock]:
    """Extract blocks for a subset of pages (1-based), reusing a precomputed
    body font size. The caller supplies `page_numbers` from the background
    scheduler; missing pages are skipped silently."""
    if not page_numbers:
        return []
    doc = fitz.open(path)
    try:
        if doc.needs_pass:
            raise ValueError("PDF 已加密，请先解除密码保护后再导入")
        requested = set(page_numbers)
        out: list[ParsedBlock] = []
        in_references = False
        for page in doc:
            if (page.number + 1) not in requested:
                continue
            raw = _extract_raw_blocks(page)
            raw = [b for b in raw if not _is_noise(b, page.rect.height)]
            raw = _sort_reading_order(raw, page.rect.width)
            raw = _merge_blocks(raw, page.rect.width)
            width = page.rect.width or 1.0
            height = page.rect.height or 1.0
            for idx, raw_block in enumerate(raw):
                if _REFERENCE_HEAD.match(raw_block.text):
                    in_references = True
                out.append(
                    ParsedBlock(
                        page=page.number + 1,
                        index=idx,
                        text=raw_block.text,
                        kind=_classify(raw_block, body_size, in_references),
                        x0=max(0.0, min(1.0, raw_block.x0 / width)),
                        y0=max(0.0, min(1.0, raw_block.y0 / height)),
                        x1=max(0.0, min(1.0, raw_block.x1 / width)),
                        y1=max(0.0, min(1.0, raw_block.y1 / height)),
                        font_size=raw_block.font_size,
                    )
                )
        return out
    finally:
        doc.close()


def parse_pdf(path: str | Path, fallback_title: str = "") -> ParsedDocument:
    """Extract paragraph blocks from a PDF file.

    Equivalent to `body_font_size` + `parse_pdf_pages` over the whole document;
    kept for callers that want the full document in one shot.

    Raises:
        ValueError: the file is encrypted or not a readable PDF.
    """
    try:
        doc, title, author, page_count = _read_doc_meta(path, fallback_title)
    except Exception as exc:  # noqa: BLE001 — surfaced to the caller as a parse error
        raise ValueError(f"无法打开 PDF：{exc}") from exc
    with doc:
        size = body_font_size(path)
        blocks = parse_pdf_pages(path, fallback_title, list(range(1, page_count + 1)), size)
        return ParsedDocument(
            page_count=page_count,
            title=title or "未命名文档",
            author=author,
            blocks=blocks,
        )
