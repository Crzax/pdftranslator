/**
 * The selection popover: three actions on the selected phrase.
 *
 * The popover starts as a small menu with three buttons:
 *   - 高亮: save a highlight on this page rect
 *   - 批注: open an inline note editor, save highlight + note
 *   - 翻译: look up a single word or translate a phrase
 *
 * Anchored to the selection, flipped above it when there is no room below.
 */

import { useEffect, useRef, useState } from 'react'

import * as api from '@/api/client'
import type { Lookup, TranslateTextResult } from '@/api/types'
import { isWordSelection } from '../lib/alignment'
import type { TextSelection } from '../hooks/useTextSelection'

interface SelectionPopoverProps {
  selection: TextSelection
  documentId: number
  /** Sentence the selection sits in, stored as vocabulary context. */
  context: string
  /** Engine picked in the reader toolbar, so selections match the full text. */
  engine?: string
  /** Engine display label for the translation footer (e.g. "Google 翻译"). */
  engineLabel?: string
  onClose: () => void
  /** Called after a highlight/note is saved so the parent can re-render the overlay. */
  onAnnotationSaved?: (annotation: api.Annotation) => void
  /** Called after an annotation is removed so the parent can drop the overlay. */
  onAnnotationDeleted?: (annotationId: number) => void
}

const POPOVER_WIDTH = 360
const POPOVER_MAX_HEIGHT = 360
const GAP = 8

type Mode = 'menu' | 'translating' | 'highlighted' | 'noted'

export function SelectionPopover({
  selection,
  documentId,
  context,
  engine,
  engineLabel,
  onClose,
  onAnnotationSaved,
  onAnnotationDeleted,
}: SelectionPopoverProps) {
  const [mode, setMode] = useState<Mode>('menu')
  const [translation, setTranslation] = useState<TranslateTextResult | null>(null)
  const [lookup, setLookup] = useState<Lookup | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [noteDraft, setNoteDraft] = useState('')
  // The annotation this popover just created, so it can be undone in place.
  const [savedAnnotation, setSavedAnnotation] = useState<api.Annotation | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  const isWord = isWordSelection(selection.text)
  const canAnnotate = selection.page != null && selection.pageRect != null

  // Dismiss on Escape or a click outside the popover.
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

  async function saveHighlight(note = '') {
    if (!canAnnotate) return
    setError(null)
    try {
      const created = await api.createAnnotation(documentId, {
        page: selection.page!,
        kind: note ? 'note' : 'highlight',
        x0: selection.pageRect!.x0,
        y0: selection.pageRect!.y0,
        x1: selection.pageRect!.x1,
        y1: selection.pageRect!.y1,
        rects: selection.lineRects,
        text: selection.text,
        note,
      })
      setSavedAnnotation(created)
      onAnnotationSaved?.(created)
      setMode(note ? 'noted' : 'highlighted')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败')
    }
  }

  /** Undo the highlight/note this popover just created. */
  async function undoAnnotation() {
    if (!savedAnnotation) return
    setError(null)
    try {
      await api.deleteAnnotation(documentId, savedAnnotation.id)
      onAnnotationDeleted?.(savedAnnotation.id)
      setSavedAnnotation(null)
      setMode('menu')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '取消失败')
    }
  }

  async function runTranslate() {
    setMode('translating')
    setLoading(true)
    setError(null)
    try {
      if (isWord) {
        const result = await api.lookupWord(selection.text, context, engine)
        setLookup(result)
      } else {
        const result = await api.translateText({ text: selection.text, engine })
        setTranslation(result)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '查询失败')
    } finally {
      setLoading(false)
    }
  }

  async function saveWord() {
    try {
      await api.saveWord({
        word: selection.text.trim(),
        translation: lookup?.translation ?? translation?.translated_text ?? '',
        phonetic: lookup?.phonetic ?? null,
        definitions: lookup?.definitions ?? [],
        context,
        document_id: documentId,
        page: selection.page ?? 1,
      })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存到单词本失败')
    }
  }

  return (
    <div
      ref={ref}
      className="selection-popover"
      style={popoverPosition(selection)}
      role="dialog"
      aria-label="划词操作"
      data-testid="selection-popover"
    >
      <header className="selection-popover__header">
        <strong className="selection-popover__word" title={selection.text}>
          {truncate(selection.text, 32)}
        </strong>
        <button type="button" onClick={onClose} aria-label="关闭" className="icon-button">
          ×
        </button>
      </header>

      <div className="selection-popover__body">
        {error && <p className="error small" role="alert">{error}</p>}

        {mode === 'menu' && (
          <div className="selection-popover__menu">
            <button
              type="button"
              onClick={() => void saveHighlight('')}
              disabled={!canAnnotate}
              title={canAnnotate ? '保存为高亮' : '该选择不与某一页对应'}
            >
              高亮
            </button>
            <button
              type="button"
              onClick={() => setMode('noted')}
              disabled={!canAnnotate}
            >
              批注
            </button>
            <button type="button" onClick={() => void runTranslate()}>
              翻译
            </button>
          </div>
        )}

        {mode === 'translating' && (
          <>
            {loading && <p className="muted">查询中…</p>}
            {translation && <p className="selection-popover__translation">{translation.translated_text}</p>}
            {lookup && (
              <>
                {lookup.translation && (
                  <p className="selection-popover__translation">{lookup.translation}</p>
                )}
                {lookup.definitions.length > 0 ? (
                  <ol className="selection-popover__definitions">
                    {lookup.definitions.map((definition, index) => (
                      <li key={index}>
                        {definition.pos && <em className="pos">{definition.pos}</em>}
                        <span>{definition.meaning}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="muted">词典无收录，仅显示机器翻译结果。</p>
                )}
              </>
            )}
            <div className="selection-popover__menu">
              <button type="button" onClick={() => void saveWord()}>
                加入单词本
              </button>
            </div>
          </>
        )}

        {mode === 'noted' && !savedAnnotation && (
          <form
            className="selection-popover__form"
            onSubmit={(event) => {
              event.preventDefault()
              void saveHighlight(noteDraft.trim())
            }}
          >
            <textarea
              autoFocus
              rows={3}
              placeholder="写下你的批注…"
              value={noteDraft}
              onChange={(event) => setNoteDraft(event.target.value)}
            />
            <div className="selection-popover__menu">
              <button type="button" onClick={() => setMode('menu')}>
                取消
              </button>
              <button type="submit" disabled={!noteDraft.trim()}>
                保存批注
              </button>
            </div>
          </form>
        )}

        {(mode === 'highlighted' || (mode === 'noted' && savedAnnotation)) && (
          <div className="selection-popover__menu">
            <span className="success small">
              {mode === 'noted' ? '✓ 批注已保存' : '✓ 已高亮'}
            </span>
            <button type="button" onClick={() => void undoAnnotation()}>
              {mode === 'noted' ? '删除批注' : '取消高亮'}
            </button>
          </div>
        )}
      </div>

      {/* Where the answer came from. Word lookups name the dictionary, phrase
          translations name the engine — users learn which source to trust. */}
      {mode === 'translating' && (translation || lookup) && (
        <footer className="selection-popover__footer">
          <span className="selection-popover__source">
            {lookup ? lookup.source : `${engineLabel ?? translation?.engine ?? ''} 翻译`}
          </span>
        </footer>
      )}
    </div>
  )
}

function truncate(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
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
