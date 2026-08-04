/**
 * The vocabulary book: browse saved words, review them, jump back to the source.
 *
 * Review mode hides the meaning until revealed, then records familiarity — the
 * point of collecting words is coming back to them.
 */

import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'

import * as api from '@/api/client'
import type { VocabularyEntry } from '@/api/types'

type Mode = 'browse' | 'review'

export function VocabularyPage() {
  const [entries, setEntries] = useState<VocabularyEntry[]>([])
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<Mode>('browse')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setEntries(
        await api.listVocabulary({
          q: query || undefined,
          maxFamiliarity: mode === 'review' ? 4 : undefined,
        }),
      )
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载单词本失败')
    } finally {
      setLoading(false)
    }
  }, [mode, query])

  useEffect(() => {
    void load()
  }, [load])

  async function remove(entry: VocabularyEntry) {
    await api.deleteWord(entry.id)
    setEntries((prev) => prev.filter((item) => item.id !== entry.id))
  }

  async function review(entry: VocabularyEntry, known: boolean) {
    const updated = await api.updateWord(entry.id, {
      mark_reviewed: true,
      familiarity: known ? Math.min(5, entry.familiarity + 1) : 0,
    })
    setEntries((prev) => prev.map((item) => (item.id === entry.id ? updated : item)))
  }

  return (
    <div className="vocabulary">
      <header className="vocabulary__header">
        <div>
          <h1>单词本</h1>
          <p className="muted small">共 {entries.length} 个词条</p>
        </div>
        <nav>
          <Link to="/">图书馆</Link>
        </nav>
      </header>

      <div className="vocabulary__toolbar">
        <input
          type="search"
          value={query}
          placeholder="搜索单词…"
          onChange={(event) => setQuery(event.target.value)}
          aria-label="搜索单词"
        />
        <div className="vocabulary__modes">
          <button
            type="button"
            className={mode === 'browse' ? 'active' : ''}
            onClick={() => setMode('browse')}
          >
            浏览
          </button>
          <button
            type="button"
            className={mode === 'review' ? 'active' : ''}
            onClick={() => setMode('review')}
          >
            复习（未掌握）
          </button>
        </div>
      </div>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {loading ? (
        <p className="page-state">加载中…</p>
      ) : entries.length === 0 ? (
        <p className="page-state">
          {mode === 'review' ? '没有待复习的单词，全部掌握了 🎉' : '还没有收藏单词。阅读时选中单词即可加入。'}
        </p>
      ) : (
        <ul className="vocabulary__list">
          {entries.map((entry) => (
            <WordCard
              key={entry.id}
              entry={entry}
              mode={mode}
              onRemove={() => void remove(entry)}
              onReview={(known) => void review(entry, known)}
            />
          ))}
        </ul>
      )}
    </div>
  )
}

function WordCard({
  entry,
  mode,
  onRemove,
  onReview,
}: {
  entry: VocabularyEntry
  mode: Mode
  onRemove: () => void
  onReview: (known: boolean) => void
}) {
  const [revealed, setRevealed] = useState(mode === 'browse')

  useEffect(() => {
    setRevealed(mode === 'browse')
  }, [mode, entry.id])

  return (
    <li className="word-card" data-testid={`word-card-${entry.id}`}>
      <header className="word-card__header">
        <div>
          <strong className="word-card__word">{entry.word}</strong>
          {entry.phonetic && <span className="word-card__phonetic">{entry.phonetic}</span>}
        </div>
        <span className="word-card__familiarity" title={`复习 ${entry.review_count} 次`}>
          {'●'.repeat(entry.familiarity)}
          {'○'.repeat(5 - entry.familiarity)}
        </span>
      </header>

      {revealed ? (
        <div className="word-card__body">
          {entry.translation && <p className="word-card__translation">{entry.translation}</p>}
          {entry.definitions.length > 0 && (
            <ol className="word-card__definitions">
              {entry.definitions.map((definition, index) => (
                <li key={index}>
                  {definition.pos && <em className="pos">{definition.pos}</em>}
                  <span>{definition.meaning}</span>
                  {definition.examples.map((example) => (
                    <blockquote key={example}>{example}</blockquote>
                  ))}
                </li>
              ))}
            </ol>
          )}
          {entry.context && (
            <p className="word-card__context">
              <span className="muted small">原文语境：</span>
              {entry.context}
            </p>
          )}
          {entry.note && <p className="word-card__note">笔记：{entry.note}</p>}
        </div>
      ) : (
        <button type="button" className="word-card__reveal" onClick={() => setRevealed(true)}>
          点击显示释义
        </button>
      )}

      <footer className="word-card__footer">
        {entry.document_id ? (
          <Link to={`/read/${entry.document_id}`} className="chip">
            {entry.document_title}
            {entry.page ? ` · 第 ${entry.page} 页` : ''}
          </Link>
        ) : (
          <span className="muted small">来源文档已删除</span>
        )}

        <div className="row">
          {mode === 'review' && revealed && (
            <>
              <button type="button" onClick={() => onReview(false)}>
                没记住
              </button>
              <button type="button" onClick={() => onReview(true)}>
                记住了
              </button>
            </>
          )}
          <button type="button" className="danger" onClick={onRemove}>
            删除
          </button>
        </div>
      </footer>
    </li>
  )
}
