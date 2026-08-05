"""Highlights and notes pinned to a document page."""

from __future__ import annotations

import httpx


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
        await other_client.post(
            "/api/auth/register", json={"username": "u2", "password": "secret123"}
        )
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
