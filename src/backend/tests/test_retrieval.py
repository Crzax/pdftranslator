"""BM25 retrieval tests — what the assistant's grounding quality rests on."""

from __future__ import annotations

import pytest

from app.services.retrieval import BM25Index, Passage, tokenize


def _index(*texts: str) -> BM25Index:
    return BM25Index([Passage(block_id=i, page=1, text=t) for i, t in enumerate(texts, 1)])


# --- tokenizer -------------------------------------------------------------


def test_tokenizer_lowercases_and_drops_stopwords():
    assert tokenize("The Transformer is a Model") == ["transformer", "model"]


def test_tokenizer_keeps_hyphenated_terms_whole():
    assert "self-attention" in tokenize("We use self-attention layers")


def test_tokenizer_indexes_cjk_as_chars_and_bigrams():
    tokens = tokenize("注意力机制")
    assert "注" in tokens  # single characters
    assert "注意" in tokens  # bigrams give phrase-level matching
    assert "意力" in tokens


def test_tokenizer_handles_mixed_scripts():
    tokens = tokenize("使用 Transformer 架构")
    assert "transformer" in tokens
    assert "架构" in tokens


# --- ranking ---------------------------------------------------------------


def test_search_ranks_the_relevant_passage_first():
    index = _index(
        "The weather in Paris is mild during spring months.",
        "Multi-head attention allows the model to jointly attend to information "
        "from different representation subspaces.",
        "We trained on eight NVIDIA P100 GPUs for twelve hours.",
    )
    hits = index.search("how does multi-head attention work", top_k=2)
    assert hits
    assert "Multi-head attention" in hits[0].passage.text
    assert hits[0].score > 0


def test_search_respects_top_k():
    index = _index(*[f"attention mechanism variant number {i}" for i in range(10)])
    assert len(index.search("attention", top_k=3)) == 3


def test_search_returns_nothing_when_no_term_matches():
    index = _index("Recurrent networks process sequences step by step.")
    assert index.search("quantum chromodynamics gluon") == []


def test_search_of_an_all_stopword_query_is_empty():
    index = _index("Attention is all you need.")
    assert index.search("the and of") == []


def test_empty_index_is_safe_to_query():
    assert BM25Index([]).search("anything") == []
    assert len(BM25Index([])) == 0


def test_rarer_terms_outrank_common_ones():
    """IDF must favour the discriminating term, not the ubiquitous one."""
    index = _index(
        "The model is a model of models used for modeling.",
        "The model uses byte-pair encoding for tokenization.",
    )
    hits = index.search("byte-pair encoding", top_k=1)
    assert "byte-pair" in hits[0].passage.text


def test_shorter_passages_are_favoured_at_equal_term_frequency():
    """BM25's length normalisation should prefer the more focused passage."""
    index = _index(
        "Attention.",
        "Attention " + " ".join(f"filler{i}" for i in range(200)),
    )
    hits = index.search("attention", top_k=2)
    assert hits[0].passage.text == "Attention."


def test_translations_are_searchable():
    """A Chinese question should retrieve an English paragraph via its translation."""
    index = BM25Index(
        [
            Passage(
                block_id=1,
                page=1,
                text="We trained on eight GPUs.",
                translation="我们在八块 GPU 上训练。",
            ),
            Passage(
                block_id=2,
                page=2,
                text="The dataset contains 4.5M sentence pairs.",
                translation="数据集包含 450 万句对。",
            ),
        ]
    )
    hits = index.search("数据集有多大", top_k=1)
    assert hits[0].passage.block_id == 2


def test_results_are_deterministic_for_tied_scores():
    index = _index("attention model", "attention model")
    first = [h.passage.block_id for h in index.search("attention model", top_k=2)]
    second = [h.passage.block_id for h in index.search("attention model", top_k=2)]
    assert first == second == [1, 2]


@pytest.mark.parametrize("query", ["", "   ", "!!!"])
def test_degenerate_queries_return_nothing(query: str):
    assert _index("some content here").search(query) == []
