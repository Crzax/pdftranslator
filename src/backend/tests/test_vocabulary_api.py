"""Word lookup and vocabulary book tests."""

from __future__ import annotations

import asyncio

import httpx
import pytest
import respx

from app.services.vocabulary import candidate_lemmas, is_single_word

GOOGLE_URL = "https://translate.google.com/translate_a/single"
DICT_URL = "https://api.dictionaryapi.dev/api/v2/entries/en/"


def _google(text: str = "注意力"):
    return httpx.Response(200, json=[[[text, "src", None, None, 3]], None, "en"])


def _dictionary_entry(word: str = "attention"):
    return httpx.Response(
        200,
        json=[
            {
                "word": word,
                "phonetic": "/əˈtɛnʃən/",
                "phonetics": [{"text": "/əˈtɛnʃən/"}],
                "meanings": [
                    {
                        "partOfSpeech": "noun",
                        "definitions": [
                            {
                                "definition": "Mental focus on a particular object.",
                                "example": "He turned his attention to the paper.",
                            },
                            {"definition": "Consideration or notice."},
                        ],
                    }
                ],
            }
        ],
    )


async def _ready_document(api: httpx.AsyncClient, content: bytes) -> dict:
    created = (
        await api.post("/api/documents", files={"file": ("p.pdf", content, "application/pdf")})
    ).json()
    deadline = asyncio.get_running_loop().time() + 15
    while asyncio.get_running_loop().time() < deadline:
        body = (await api.get(f"/api/documents/{created['id']}")).json()
        if body["parse_status"] == "ready":
            return body
        await asyncio.sleep(0.05)
    raise AssertionError("解析超时")


# --- helpers ---------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("attention", True),
        ("self-attention", True),
        ("don't", True),
        ("two words", False),
        ("", False),
        ("123", False),
        ("注意力", False),
    ],
)
def test_single_word_detection(text: str, expected: bool):
    assert is_single_word(text) is expected


@pytest.mark.parametrize(
    ("word", "expected"),
    [
        ("modeling", "model"),
        ("studies", "study"),
        ("established", "establish"),
        ("networks", "network"),
    ],
)
def test_lemma_candidates_include_the_base_form(word: str, expected: str):
    assert expected in candidate_lemmas(word)


# --- lookup ----------------------------------------------------------------


@respx.mock
async def test_lookup_combines_dictionary_and_gloss(api: httpx.AsyncClient):
    respx.get(url__startswith=DICT_URL).mock(return_value=_dictionary_entry())
    respx.get(GOOGLE_URL).mock(return_value=_google("注意力"))

    body = (await api.get("/api/vocabulary/lookup", params={"word": "attention"})).json()
    assert body["word"] == "attention"
    assert body["phonetic"] == "/əˈtɛnʃən/"
    assert body["translation"] == "注意力"
    assert body["source"] == "dictionaryapi"
    assert body["saved"] is False
    assert len(body["definitions"]) == 2
    assert body["definitions"][0]["pos"] == "noun"
    assert body["definitions"][0]["examples"] == ["He turned his attention to the paper."]


@respx.mock
async def test_lookup_falls_back_to_the_lemma(api: httpx.AsyncClient):
    """An inflected form absent from the dictionary should resolve via its stem."""

    def dict_handler(request: httpx.Request) -> httpx.Response:
        word = request.url.path.rsplit("/", 1)[-1]
        if word == "model":
            return _dictionary_entry("model")
        return httpx.Response(404, json={"title": "No Definitions Found"})

    respx.get(url__startswith=DICT_URL).mock(side_effect=dict_handler)
    respx.get(GOOGLE_URL).mock(return_value=_google("建模"))

    body = (await api.get("/api/vocabulary/lookup", params={"word": "modeling"})).json()
    assert body["definitions"], "应通过词根 model 找到释义"
    assert "model" in body["source"]


@respx.mock
async def test_lookup_still_works_when_dictionary_misses(api: httpx.AsyncClient):
    """No dictionary entry and no AI key: the engine gloss alone must suffice."""
    respx.get(url__startswith=DICT_URL).mock(return_value=httpx.Response(404))
    respx.get(GOOGLE_URL).mock(return_value=_google("变换器架构"))

    body = (await api.get("/api/vocabulary/lookup", params={"word": "transformerish"})).json()
    assert body["translation"] == "变换器架构"
    assert body["definitions"] == []
    assert body["source"] == "translate"


@respx.mock
async def test_lookup_of_a_phrase_skips_the_dictionary(api: httpx.AsyncClient):
    dict_route = respx.get(url__startswith=DICT_URL).mock(return_value=_dictionary_entry())
    respx.get(GOOGLE_URL).mock(return_value=_google("序列建模"))

    body = (await api.get("/api/vocabulary/lookup", params={"word": "sequence modeling"})).json()
    assert body["translation"] == "序列建模"
    assert dict_route.call_count == 0  # multi-word input is not a headword


@respx.mock
async def test_lookup_uses_ai_when_dictionary_has_nothing(api: httpx.AsyncClient):
    await api.put(
        "/api/settings",
        json={"ai_base_url": "https://ai.example.com/v1", "ai_api_key": "k", "ai_model": "m"},
    )
    respx.get(url__startswith=DICT_URL).mock(return_value=httpx.Response(404))
    respx.get(GOOGLE_URL).mock(return_value=_google("残差连接"))
    respx.post("https://ai.example.com/v1/chat/completions").mock(
        return_value=httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": '```json\n{"phonetic": "", "definitions": '
                            '[{"pos": "名词", "meaning": "残差连接", '
                            '"examples": ["Residual connections ease training."]}]}\n```'
                        }
                    }
                ]
            },
        )
    )

    body = (
        await api.get(
            "/api/vocabulary/lookup",
            params={"word": "resnet", "context": "We use residual connections."},
        )
    ).json()
    assert body["source"] == "ai"
    assert body["definitions"][0]["meaning"] == "残差连接"
    assert body["definitions"][0]["examples"]


@respx.mock
async def test_lookup_reports_total_failure(api: httpx.AsyncClient):
    """Dictionary miss plus every translation engine down leaves nothing to show."""
    respx.get(url__startswith=DICT_URL).mock(return_value=httpx.Response(404))
    respx.get(GOOGLE_URL).mock(return_value=httpx.Response(500))
    respx.get("https://www.bing.com/translator").mock(return_value=httpx.Response(500))
    respx.get("https://api.mymemory.translated.net/get").mock(return_value=httpx.Response(500))
    response = await api.get("/api/vocabulary/lookup", params={"word": "whatever"})
    assert response.status_code == 502


# --- vocabulary book -------------------------------------------------------


@respx.mock
async def test_save_word_with_document_provenance(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _ready_document(api, pdf_bytes)
    response = await api.post(
        "/api/vocabulary",
        json={
            "word": "attention",
            "translation": "注意力",
            "phonetic": "/əˈtɛnʃən/",
            "definitions": [{"pos": "noun", "meaning": "专注", "examples": ["He paid attention."]}],
            "context": "Attention mechanisms have become integral.",
            "document_id": document["id"],
            "page": 1,
        },
    )
    assert response.status_code == 201
    body = response.json()
    assert body["word"] == "attention"
    assert body["context"] == "Attention mechanisms have become integral."
    assert body["document_id"] == document["id"]
    assert body["document_title"] == document["title"]
    assert body["page"] == 1
    assert body["definitions"][0]["examples"] == ["He paid attention."]
    assert body["familiarity"] == 0


async def test_saving_the_same_word_twice_enriches_it(api: httpx.AsyncClient):
    first = await api.post("/api/vocabulary", json={"word": "transformer", "translation": "变换器"})
    assert first.status_code == 201
    second = await api.post(
        "/api/vocabulary",
        json={"word": "transformer", "note": "论文核心架构", "context": "The Transformer."},
    )
    assert second.status_code == 201
    body = second.json()
    assert body["id"] == first.json()["id"]
    assert body["translation"] == "变换器"  # preserved
    assert body["note"] == "论文核心架构"  # added
    assert len((await api.get("/api/vocabulary")).json()) == 1


async def test_save_word_rejects_unknown_document(api: httpx.AsyncClient):
    response = await api.post("/api/vocabulary", json={"word": "x", "document_id": 999})
    assert response.status_code == 400
    assert "文档" in response.json()["detail"]


@respx.mock
async def test_lookup_reports_a_saved_word(api: httpx.AsyncClient):
    respx.get(url__startswith=DICT_URL).mock(return_value=httpx.Response(404))
    respx.get(GOOGLE_URL).mock(return_value=_google("变换器"))
    await api.post("/api/vocabulary", json={"word": "transformer", "translation": "变换器"})

    body = (await api.get("/api/vocabulary/lookup", params={"word": "transformer"})).json()
    assert body["saved"] is True


async def test_list_search_and_filter(api: httpx.AsyncClient, pdf_bytes: bytes):
    document = await _ready_document(api, pdf_bytes)
    await api.post("/api/vocabulary", json={"word": "attention", "document_id": document["id"]})
    await api.post("/api/vocabulary", json={"word": "recurrent"})

    assert len((await api.get("/api/vocabulary")).json()) == 2
    assert len((await api.get("/api/vocabulary", params={"q": "atten"})).json()) == 1
    from_doc = (await api.get("/api/vocabulary", params={"document_id": document["id"]})).json()
    assert [e["word"] for e in from_doc] == ["attention"]


async def test_review_advances_familiarity(api: httpx.AsyncClient):
    entry = (await api.post("/api/vocabulary", json={"word": "gradient"})).json()

    first = (await api.patch(f"/api/vocabulary/{entry['id']}", json={"mark_reviewed": True})).json()
    assert first["review_count"] == 1
    assert first["familiarity"] == 1
    assert first["last_reviewed_at"] is not None

    second = (
        await api.patch(f"/api/vocabulary/{entry['id']}", json={"mark_reviewed": True})
    ).json()
    assert second["review_count"] == 2
    assert second["familiarity"] == 2


async def test_familiarity_is_capped_at_five(api: httpx.AsyncClient):
    entry = (await api.post("/api/vocabulary", json={"word": "tensor"})).json()
    for _ in range(8):
        body = (
            await api.patch(f"/api/vocabulary/{entry['id']}", json={"mark_reviewed": True})
        ).json()
    assert body["familiarity"] == 5
    assert body["review_count"] == 8


async def test_review_filter_selects_unfamiliar_words(api: httpx.AsyncClient):
    known = (await api.post("/api/vocabulary", json={"word": "known"})).json()
    await api.post("/api/vocabulary", json={"word": "unknown"})
    await api.patch(f"/api/vocabulary/{known['id']}", json={"familiarity": 5})

    due = (await api.get("/api/vocabulary", params={"max_familiarity": 2})).json()
    assert [e["word"] for e in due] == ["unknown"]


async def test_edit_note_and_translation(api: httpx.AsyncClient):
    entry = (await api.post("/api/vocabulary", json={"word": "embedding"})).json()
    body = (
        await api.patch(
            f"/api/vocabulary/{entry['id']}", json={"translation": "嵌入", "note": "自定义笔记"}
        )
    ).json()
    assert body["translation"] == "嵌入"
    assert body["note"] == "自定义笔记"


async def test_delete_word(api: httpx.AsyncClient):
    entry = (await api.post("/api/vocabulary", json={"word": "dropout"})).json()
    assert (await api.delete(f"/api/vocabulary/{entry['id']}")).status_code == 204
    assert (await api.get("/api/vocabulary")).json() == []
    assert (await api.delete(f"/api/vocabulary/{entry['id']}")).status_code == 404


async def test_deleting_a_document_keeps_its_words(api: httpx.AsyncClient, pdf_bytes: bytes):
    """Vocabulary must outlive the document it came from."""
    document = await _ready_document(api, pdf_bytes)
    await api.post(
        "/api/vocabulary",
        json={"word": "attention", "translation": "注意力", "document_id": document["id"]},
    )
    await api.delete(f"/api/documents/{document['id']}")

    words = (await api.get("/api/vocabulary")).json()
    assert len(words) == 1
    assert words[0]["word"] == "attention"
    assert words[0]["document_id"] is None


@pytest.mark.parametrize("payload", [{"word": ""}, {"word": "x" * 200}])
async def test_invalid_save_payloads_are_rejected(api: httpx.AsyncClient, payload: dict):
    assert (await api.post("/api/vocabulary", json=payload)).status_code == 422


async def test_invalid_familiarity_is_rejected(api: httpx.AsyncClient):
    entry = (await api.post("/api/vocabulary", json={"word": "batchnorm"})).json()
    response = await api.patch(f"/api/vocabulary/{entry['id']}", json={"familiarity": 9})
    assert response.status_code == 422
