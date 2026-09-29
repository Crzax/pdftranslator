"""Highlights and notes pinned to a document page."""

from __future__ import annotations

import httpx
from conftest import register_with_captcha


async def _upload(api: httpx.AsyncClient, pdf_bytes: bytes) -> dict:
    return (
        await api.post("/api/documents", files={"file": ("a.pdf", pdf_bytes, "application/pdf")})
    ).json()


async def test_annotation_crud(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _upload(api, pdf_bytes)
    payload = {
        "page": 1,
        "kind": "highlight",
        "color": "yellow",
        "x0": 0.1,
        "y0": 0.2,
        "x1": 0.5,
        "y1": 0.3,
        "text": "highlighted phrase",
        "note": "",
    }

    created = (await api.post(f"/api/documents/{document['id']}/annotations", json=payload)).json()
    assert created["id"] > 0
    assert created["text"] == "highlighted phrase"

    listed = (await api.get(f"/api/documents/{document['id']}/annotations")).json()
    assert len(listed) == 1
    assert listed[0]["id"] == created["id"]

    deleted = await api.delete(f"/api/documents/{document['id']}/annotations/{created['id']}")
    assert deleted.status_code == 204
    assert (await api.get(f"/api/documents/{document['id']}/annotations")).json() == []


async def test_note_annotation_keeps_text_and_note(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _upload(api, pdf_bytes)
    payload = {
        "page": 1,
        "kind": "note",
        "x0": 0,
        "y0": 0,
        "x1": 0,
        "y1": 0,
        "text": "the text I was reading",
        "note": "this is a great paragraph",
    }
    resp = await api.post(f"/api/documents/{document['id']}/annotations", json=payload)
    assert resp.status_code == 201
    assert resp.json()["kind"] == "note"
    assert resp.json()["note"] == "this is a great paragraph"


async def test_annotations_are_user_scoped(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _upload(api, pdf_bytes)
    payload = {"page": 1, "x0": 0, "y0": 0, "x1": 0, "y1": 0, "text": "x"}
    created = (await api.post(f"/api/documents/{document['id']}/annotations", json=payload)).json()
    assert created["id"] > 0

    # A different user can't see this document at all, so the annotation
    # endpoint returns 404 for them.
    other_client = _fresh(api)
    try:
        await register_with_captcha(other_client, "u2")
        listed = await other_client.get(f"/api/documents/{document['id']}/annotations")
        assert listed.status_code == 404
        deleted = await other_client.delete(
            f"/api/documents/{document['id']}/annotations/{created['id']}"
        )
        assert deleted.status_code == 404
    finally:
        await other_client.aclose()


def _fresh(api: httpx.AsyncClient) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=api._transport, base_url=api.base_url)


async def test_invalid_kind_rejected(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _upload(api, pdf_bytes)
    payload = {"page": 1, "kind": "sticker", "x0": 0, "y0": 0, "x1": 0, "y1": 0}
    resp = await api.post(f"/api/documents/{document['id']}/annotations", json=payload)
    assert resp.status_code == 422


async def test_line_rects_round_trip(api: httpx.AsyncClient, pdf_bytes: bytes):
    # A multi-line highlight must keep one box per line, not only their union.
    document = await _upload(api, pdf_bytes)
    rects = [[0.1, 0.2, 0.9, 0.22], [0.1, 0.22, 0.4, 0.24]]
    payload = {"page": 1, "x0": 0.1, "y0": 0.2, "x1": 0.9, "y1": 0.24, "rects": rects}
    url = f"/api/documents/{document['id']}/annotations"
    assert (await api.post(url, json=payload)).json()["rects"] == rects
    assert (await api.get(url)).json()[0]["rects"] == rects

    bad = {**payload, "rects": [[0.1, 0.2, 0.3]]}
    assert (await api.post(url, json=bad)).status_code == 422


async def test_legacy_annotation_has_no_rects(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _upload(api, pdf_bytes)
    payload = {"page": 1, "x0": 0, "y0": 0, "x1": 0.5, "y1": 0.5}
    created = (await api.post(f"/api/documents/{document['id']}/annotations", json=payload)).json()
    assert created["rects"] == []
