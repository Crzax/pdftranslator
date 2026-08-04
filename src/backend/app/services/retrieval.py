"""Okapi BM25 retrieval over a document's paragraphs.

The assistant needs the few paragraphs most relevant to a question, without
shipping the whole paper to the model. BM25 is a good fit here: no embedding
service to run, no index to persist, and a single document's paragraph count is
small enough to score in memory on demand.

Chinese questions are handled by splitting CJK text into characters and bigrams,
so a question in Chinese can still retrieve English paragraphs when it shares
technical terms — and Chinese translations are indexed alongside the source.
"""

from __future__ import annotations

import math
import re
from collections import Counter
from dataclasses import dataclass

# Standard Okapi BM25 parameters.
_K1 = 1.5
_B = 0.75

_LATIN_TOKEN = re.compile(r"[a-z0-9]+(?:[-'][a-z0-9]+)*")
_CJK_CHAR = re.compile(r"[一-鿿]")

# Words too common to discriminate between paragraphs. Kept as prose for
# readability; SIM905 would rather see a list literal, which is far less legible.
_STOPWORDS = frozenset(
    """
    a an the and or but if then than that this these those of in on at to for from by with
    as is are was were be been being it its they them their he she his her we our you your
    i not no do does did have has had can could would should may might must will shall
    there here what which who whom whose when where why how all any both each few more most
    other some such only own same so too very s t don now use used using also however
    """.split()  # noqa: SIM905
)  # fmt: skip


def tokenize(text: str) -> list[str]:
    """Split text into comparable terms.

    Latin words are lowercased and stop-filtered; CJK runs contribute both single
    characters and bigrams, which is the usual cheap substitute for segmentation.
    """
    lowered = text.lower()
    tokens = [t for t in _LATIN_TOKEN.findall(lowered) if t not in _STOPWORDS and len(t) > 1]
    chars = _CJK_CHAR.findall(lowered)
    tokens.extend(chars)
    tokens.extend(a + b for a, b in zip(chars, chars[1:], strict=False))
    return tokens


@dataclass
class Passage:
    """A retrievable paragraph."""

    block_id: int
    page: int
    text: str
    #: Translation, indexed too so Chinese questions can match English paragraphs.
    translation: str = ""

    @property
    def searchable(self) -> str:
        return f"{self.text}\n{self.translation}" if self.translation else self.text


@dataclass
class ScoredPassage:
    passage: Passage
    score: float


class BM25Index:
    """In-memory BM25 index over one document's passages."""

    def __init__(self, passages: list[Passage]) -> None:
        self._passages = passages
        self._term_frequencies: list[Counter[str]] = []
        self._lengths: list[int] = []
        document_frequency: Counter[str] = Counter()

        for passage in passages:
            tokens = tokenize(passage.searchable)
            counts = Counter(tokens)
            self._term_frequencies.append(counts)
            self._lengths.append(len(tokens))
            document_frequency.update(counts.keys())

        self._count = len(passages)
        self._average_length = (sum(self._lengths) / self._count) if self._count else 0.0
        # BM25's IDF, using the variant that stays positive for very common terms.
        self._idf = {
            term: math.log(1 + (self._count - freq + 0.5) / (freq + 0.5))
            for term, freq in document_frequency.items()
        }

    def __len__(self) -> int:
        return self._count

    def search(self, query: str, top_k: int = 6) -> list[ScoredPassage]:
        """Return the top-k passages, best first. Empty when nothing matches."""
        if not self._count:
            return []
        query_terms = tokenize(query)
        if not query_terms:
            return []

        scored: list[ScoredPassage] = []
        for index, counts in enumerate(self._term_frequencies):
            score = 0.0
            length = self._lengths[index] or 1
            for term in query_terms:
                frequency = counts.get(term)
                if not frequency:
                    continue
                idf = self._idf.get(term, 0.0)
                denominator = frequency + _K1 * (1 - _B + _B * length / (self._average_length or 1))
                score += idf * frequency * (_K1 + 1) / denominator
            if score > 0:
                scored.append(ScoredPassage(self._passages[index], score))

        scored.sort(key=lambda s: (-s.score, s.passage.page, s.passage.block_id))
        return scored[:top_k]
