"""Tests for paragraph extraction — the foundation of side-by-side alignment."""

from pathlib import Path

import fitz
import pytest

from app.pdf.parser import body_font_size, parse_pdf


@pytest.fixture(scope="module")
def parsed(two_column_pdf: Path):
    return parse_pdf(two_column_pdf, fallback_title="ignored")


def _find(parsed, needle: str):
    return next(b for b in parsed.blocks if needle in b.text)


def test_reads_metadata(parsed):
    assert parsed.title == "Attention Is All You Need"
    assert parsed.author == "Vaswani et al."
    assert parsed.page_count == 1


def test_falls_back_to_supplied_title(simple_pdf: Path):
    # The fixture carries no /Title, so the filename-derived title is used.
    assert parse_pdf(simple_pdf, fallback_title="my-upload").title == "my-upload"


def test_dehyphenates_word_split_across_blocks(parsed):
    """ "transduc-" + "tion" must rejoin, or the translation input is garbage."""
    body = _find(parsed, "Recurrent neural networks")
    assert "transduction problems" in body.text
    assert "transduc- tion" not in body.text
    assert "transduc-tion" not in body.text


def test_two_column_reading_order(parsed):
    """The whole left column is read before the right one."""
    order = {b.text[:24]: b.index for b in parsed.blocks}
    left_last = order["[2] Cho, K. Learning phr"]
    right_first = order["Attention mechanisms hav"]
    assert left_last < right_first


def test_left_and_right_columns_are_horizontally_separated(parsed):
    left = _find(parsed, "Recurrent neural networks")
    right = _find(parsed, "Attention mechanisms")
    assert left.x1 < right.x0


@pytest.mark.parametrize(
    ("needle", "kind"),
    [
        ("Attention Is All You Need", "heading"),
        ("1 Introduction", "heading"),
        ("Recurrent neural networks", "paragraph"),
        ("Figure 1:", "caption"),
        ("[1] Bahdanau", "reference"),
        ("[2] Cho, K.", "reference"),
    ],
)
def test_block_classification(parsed, needle: str, kind: str):
    assert _find(parsed, needle).kind == kind


def test_prose_reordered_after_references_is_not_a_citation(parsed):
    """Reading order puts the right column after the bibliography; a naive
    "everything after References is a reference" latch would mislabel it."""
    assert _find(parsed, "Attention mechanisms").kind == "paragraph"
    assert _find(parsed, "2 Background").kind == "heading"


def test_page_number_artefact_is_dropped(parsed):
    assert all(b.text.strip() != "3" for b in parsed.blocks)


def test_coordinates_are_normalised(parsed):
    for b in parsed.blocks:
        assert 0.0 <= b.x0 < b.x1 <= 1.0, b.text
        assert 0.0 <= b.y0 < b.y1 <= 1.0, b.text


def test_indexes_are_contiguous_per_page(simple_pdf: Path):
    doc = parse_pdf(simple_pdf)
    pages = {}
    for b in doc.blocks:
        pages.setdefault(b.page, []).append(b.index)
    assert set(pages) == {1, 2}
    for indexes in pages.values():
        assert indexes == list(range(len(indexes)))


def test_encrypted_pdf_reports_a_readable_error(encrypted_pdf: Path):
    with pytest.raises(ValueError, match="加密"):
        parse_pdf(encrypted_pdf)


def test_corrupt_file_reports_a_readable_error(tmp_path: Path):
    broken = tmp_path / "broken.pdf"
    broken.write_bytes(b"not a pdf at all")
    with pytest.raises(ValueError):
        parse_pdf(broken)


def _build_multi_page_pdf(path: Path, pages: int = 30) -> None:
    """A document longer than the font-size sampling window, uniform body size."""
    doc = fitz.open()
    for n in range(pages):
        page = doc.new_page(width=595, height=842)
        page.insert_text((72, 90), f"Chapter {n + 1}", fontsize=16)
        page.insert_text(
            (72, 130),
            "Body text with a machine learning method and its evaluation.",
            fontsize=11,
        )
    doc.save(str(path))
    doc.close()


def test_body_font_size_samples_only_the_first_pages(tmp_path: Path, monkeypatch):
    """Measuring body size must not scan the whole document — that would make
    the first-page-ready fast path crawl for large PDFs."""
    pdf = tmp_path / "big.pdf"
    _build_multi_page_pdf(pdf)

    extracted: list[int] = []

    import app.pdf.parser as parser

    original = parser._extract_raw_blocks

    def spy(page):
        extracted.append(page.number)
        return original(page)

    monkeypatch.setattr(parser, "_extract_raw_blocks", spy)
    assert body_font_size(pdf) == 11.0
    assert max(extracted) < parser._BODY_FONT_SAMPLE_PAGES
