/**
 * The selection popover: translate a highlighted phrase, or look up a word and
 * save it to the vocabulary book.
 *
 * Single words get the dictionary treatment (phonetics, definitions, examples);
 * longer selections get a plain translation. Anchored to the selection, flipped
 * above it when there is no room below.
 */

import { useEffect, useRef, useState } from 'react'

import * as api from '@/api/client'
import type { Lookup, TranslateTextResult } from '@/api/types'
import { isWordSelection } from './alignment'
import type { TextSelection } from './useTextSelection'

interface SelectionPopoverProps {
  selection: TextSelection
  documentId: number
  /** Sentence the selection sits in, stored as vocabulary context. */
  context: string
  page: number
  /** Engine picked in the reader toolbar, so selections match the full text. */
  engine?: string
  onClose: () => void
  onSaved?: (word: string) => void
}

const POPOVER_WIDTH = 380
const POPOVER_MAX_HEIGHT = 420
const GAP = 12

export function SelectionPopover({
  selection,
  documentId,
  context,
  page,
  engine,
  onClose,
  onSaved,
}: SelectionPopoverProps) {
  const [translation, setTranslation] = useState<TranslateTextResult | null>(null)
  const [lookup, setLookup] = useState<Lookup | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  const isWord = isWordSelection(selection.text)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setTranslation(null)
    setLookup(null)
    setSaved(false)

    async function run() {
      try {
        if (isWord) {
          const result = await api.lookupWord(selection.text, context, engine)
          if (!cancelled) {
            setLookup(result)
            setSaved(result.saved)
          }
        } else {
          const result = await api.translateText({ text: selection.text, engine })
          if (!cancelled) setTranslation(result)
        }
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '查询失败')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void run()
    return () => {
      cancelled = true
    }
  }, [selection.text, context, engine, isWord])

  // Dismiss on Escape or a click elsewhere, the usual popover contract.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }
    function onPointerDown(event: PointerEvent) {
      if (!ref.current?.contains(event.target as Node)) onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [onClose])

  async function handleSave() {
    try {
      await api.saveWord({
        word: selection.text.trim(),
        translation: lookup?.translation ?? translation?.translated_text ?? '',
        phonetic: lookup?.phonetic ?? null,
        definitions: lookup?.definitions ?? [],
        context,
        document_id: documentId,
        page,
      })
      setSaved(true)
      onSaved?.(selection.text.trim())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败')
    }
  }

  return (
    <div
      ref={ref}
      className="selection-popover"
      style={popoverPosition(selection)}
      role="dialog"
      aria-label="划词翻译"
      data-testid="selection-popover"
    >
      <header className="selection-popover__header">
        <div>
          <strong className="selection-popover__word">{selection.text}</strong>
          {lookup?.phonetic && <span className="selection-popover__phonetic">{lookup.phonetic}</span>}
        </div>
        <button type="button" onClick={onClose} aria-label="关闭" className="icon-button">
          ×
        </button>
      </header>

      <div className="selection-popover__body">
        {loading && <p className="muted">查询中…</p>}
        {error && <p className="error" role="alert">{error}</p>}

        {translation && <p className="selection-popover__translation">{translation.translated_text}</p>}

        {lookup && (
          <>
            {lookup.translation && (
              <p className="selection-popover__translation">{lookup.translation}</p>
            )}
            {lookup.definitions.length > 0 && (
              <ol className="selection-popover__definitions">
                {lookup.definitions.map((definition, index) => (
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
            {!loading && !lookup.definitions.length && (
              <p className="muted">词典无收录，仅显示机器翻译结果。</p>
            )}
          </>
        )}
      </div>

      <footer className="selection-popover__footer">
        <button type="button" onClick={handleSave} disabled={loading || saved}>
          {saved ? '✓ 已在单词本' : '加入单词本'}
        </button>
        {(lookup?.source || translation?.engine) && (
          <span className="muted small">
            来源：{lookup?.source ?? translation?.engine}
            {translation?.cached && '（缓存）'}
          </span>
        )}
      </footer>
    </div>
  )
}

/** Place the popover under the selection, flipping up when it would overflow. */
function popoverPosition(selection: TextSelection): React.CSSProperties {
  const { top, bottom, left } = selection.rect
  const spaceBelow = window.innerHeight - bottom
  const flipUp = spaceBelow < POPOVER_MAX_HEIGHT && top > spaceBelow

  return {
    position: 'fixed',
    width: POPOVER_WIDTH,
    maxHeight: POPOVER_MAX_HEIGHT,
    left: Math.min(Math.max(GAP, left), Math.max(GAP, window.innerWidth - POPOVER_WIDTH - GAP)),
    ...(flipUp
      ? { bottom: Math.max(GAP, window.innerHeight - top + GAP) }
      : { top: bottom + GAP }),
  }
}
