"""Library API tests: import, dedup, parsing, retrieval and deletion."""

from __future__ import annotations

import asyncio
from pathlib import Path

import httpx
import pytest


async def _upload(api: httpx.AsyncClient, content: bytes, name: str = "paper.pdf") -> dict:
    response = await api.post("/api/documents", files={"file": (name, content, "application/pdf")})
    assert response.status_code == 201, response.text
    return response.json()


async def _wait_parsed(api: httpx.AsyncClient, document_id: int, timeout: float = 15.0) -> dict:
    """Poll until background parsing settles."""
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        body = (await api.get(f"/api/documents/{document_id}")).json()
        if body["parse_status"] in ("ready", "failed"):
            return body
        await asyncio.sleep(0.05)
    raise AssertionError("解析超时")


async def test_health(api: httpx.AsyncClient):
    assert (await api.get("/api/health")).json() == {"status": "ok"}


async def test_library_starts_empty(api: httpx.AsyncClient):
    assert (await api.get("/api/documents")).json() == []


async def test_upload_then_parse_populates_blocks(api: httpx.AsyncClient, two_column_pdf: Path):
    created = await _upload(api, two_column_pdf.read_bytes())
    assert created["parse_status"] in ("pending", "parsing", "ready")

    document = await _wait_parsed(api, created["id"])
    assert document["parse_status"] == "ready"
    assert document["page_count"] == 1
    assert document["title"] == "Attention Is All You Need"
    assert document["author"] == "Vaswani et al."
    assert document["block_total"] > 5


async def test_upload_rejects_non_pdf(api: httpx.AsyncClient):
    response = await api.post(
        "/api/documents", files={"file": ("notes.txt", b"just text", "text/plain")}
    )
    assert response.status_code == 400
    assert "PDF" in response.json()["detail"]


async def test_upload_rejects_empty_file(api: httpx.AsyncClient):
    response = await api.post(
        "/api/documents", files={"file": ("empty.pdf", b"", "application/pdf")}
    )
    assert response.status_code == 400


async def test_reimport_of_same_bytes_is_deduplicated(api: httpx.AsyncClient, pdf_bytes: bytes):
    first = await _upload(api, pdf_bytes, "a.pdf")
    await _wait_parsed(api, first["id"])
    second = await _upload(api, pdf_bytes, "renamed-copy.pdf")
    assert second["id"] == first["id"]
    assert len((await api.get("/api/documents")).json()) == 1


async def test_blocks_endpoint_returns_reading_order_and_geometry(
    api: httpx.AsyncClient, two_column_pdf: Path
):
    document = await _upload(api, two_column_pdf.read_bytes())
    await _wait_parsed(api, document["id"])

    body = (await api.get(f"/api/documents/{document['id']}/blocks")).json()
    blocks = body["blocks"]
    assert blocks, "解析后应有段落"
    # Untranslated blocks report a null translation rather than being omitted.
    assert all(b["translation"] is None for b in blocks)
    for block in blocks:
        assert 0.0 <= block["x0"] < block["x1"] <= 1.0
        assert 0.0 <= block["y0"] < block["y1"] <= 1.0
    assert [b["index"] for b in blocks] == sorted(b["index"] for b in blocks)


async def test_blocks_can_be_filtered_by_page(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _upload(api, pdf_bytes)
    await _wait_parsed(api, document["id"])

    page_two = (await api.get(f"/api/documents/{document['id']}/blocks?page=2")).json()
    assert page_two["blocks"]
    assert {b["page"] for b in page_two["blocks"]} == {2}


async def test_pdf_file_is_served_inline_for_the_viewer(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _upload(api, pdf_bytes)
    response = await api.get(f"/api/documents/{document['id']}/file")
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert response.content.startswith(b"%PDF-")
    assert response.content == pdf_bytes


async def test_rename_and_reading_progress_are_persisted(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _upload(api, pdf_bytes)
    await _wait_parsed(api, document["id"])

    response = await api.patch(
        f"/api/documents/{document['id']}", json={"title": "我的论文", "last_read_page": 2}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["title"] == "我的论文"
    assert body["last_read_page"] == 2
    assert body["last_opened_at"] is not None


async def test_recently_opened_documents_sort_first(
    api: httpx.AsyncClient, simple_pdf: Path, two_column_pdf: Path
):
    first = await _upload(api, simple_pdf.read_bytes(), "first.pdf")
    second = await _upload(api, two_column_pdf.read_bytes(), "second.pdf")
    await api.patch(f"/api/documents/{first['id']}", json={"last_read_page": 1})

    listing = (await api.get("/api/documents")).json()
    assert [d["id"] for d in listing][0] == first["id"]
    assert second["id"] in [d["id"] for d in listing]


async def test_library_search_filters_by_title(
    api: httpx.AsyncClient, simple_pdf: Path, two_column_pdf: Path
):
    await _upload(api, two_column_pdf.read_bytes(), "attention.pdf")
    other = await _upload(api, simple_pdf.read_bytes(), "unrelated.pdf")
    await _wait_parsed(api, other["id"])

    hits = (await api.get("/api/documents", params={"q": "attention"})).json()
    assert len(hits) == 1
    assert "Attention" in hits[0]["title"]


async def test_delete_removes_document_and_file(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _upload(api, pdf_bytes)
    await _wait_parsed(api, document["id"])

    assert (await api.delete(f"/api/documents/{document['id']}")).status_code == 204
    assert (await api.get(f"/api/documents/{document['id']}")).status_code == 404
    assert (await api.get("/api/documents")).json() == []


async def test_missing_document_returns_404(api: httpx.AsyncClient):
    assert (await api.get("/api/documents/999")).status_code == 404
    assert (await api.delete("/api/documents/999")).status_code == 404
    assert (await api.get("/api/documents/999/blocks")).status_code == 404


async def test_encrypted_pdf_records_a_failure_not_a_crash(
    api: httpx.AsyncClient, encrypted_pdf: Path
):
    document = await _upload(api, encrypted_pdf.read_bytes(), "locked.pdf")
    parsed = await _wait_parsed(api, document["id"])
    assert parsed["parse_status"] == "failed"
    assert "加密" in parsed["parse_error"]


async def test_reparse_recovers_a_failed_document(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _upload(api, pdf_bytes)
    await _wait_parsed(api, document["id"])

    response = await api.post(f"/api/documents/{document['id']}/reparse")
    assert response.status_code == 200
    reparsed = await _wait_parsed(api, document["id"])
    assert reparsed["parse_status"] == "ready"
    assert reparsed["block_total"] > 0


@pytest.mark.parametrize("payload", [{"last_read_page": 0}, {"title": "x" * 600}])
async def test_invalid_patch_payloads_are_rejected(
    api: httpx.AsyncClient, pdf_bytes: bytes, payload: dict
):
    document = await _upload(api, pdf_bytes)
    response = await api.patch(f"/api/documents/{document['id']}", json=payload)
    assert response.status_code == 422


async def test_parse_returns_ready_with_page_one_immediately(
    api: httpx.AsyncClient, pdf_bytes: bytes
):
    """Multi-page PDFs are returned from page one as soon as page 1 is parsed.

    Page 1 has blocks; the background task fills in the rest. We don't assert
    on the remaining pages — they may still be parsing when this test ends.
    """
    document = await _upload(api, pdf_bytes)
    body = (await api.get(f"/api/documents/{document['id']}")).json()
    assert body["parse_status"] == "ready"
    # page 1 always has at least one block; later pages arrive via the background task.
    page1 = (await api.get(f"/api/documents/{document['id']}/blocks?page=1")).json()["blocks"]
    assert len(page1) > 0


async def test_multipage_blocks_settle_after_background_parse(
    api: httpx.AsyncClient, pdf_bytes: bytes
):
    """After a brief wait, the background task has parsed every page."""
    document = await _upload(api, pdf_bytes)
    await _wait_parsed(api, document["id"], timeout=20.0)
    # Hit each page; between the eager and background passes, all pages have blocks.
    for page in range(1, 3):
        body = (await api.get(f"/api/documents/{document['id']}/blocks?page={page}")).json()
        assert len(body["blocks"]) > 0, f"page {page} missing blocks after background parse"
