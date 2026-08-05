/**
 * The annotation card: what appears when the user clicks an existing
 * highlight or note on the page.
 *
 * Shows the annotated text (and the note, if any) plus a single destructive
 * action — 取消高亮 / 删除批注. Anchored at the click point, dismissed by
 * Escape or an outside click, same contract as SelectionPopover.
 */

import { useEffect, useRef, useState } from 'react'

import * as api from '@/api/client'

interface AnnotationPopoverProps {
  annotation: api.Annotation
  /** Viewport coordinates of the click that opened the card. */
  anchor: { x: number; y: number }
  documentId: number
  onClose: () => void
  /** Called after the annotation is deleted so the parent drops the overlay. */
  onDeleted: (annotationId: number) => void
}

const CARD_WIDTH = 300

export function AnnotationPopover({
  annotation,
  anchor,
  documentId,
  onClose,
  onDeleted,
}: AnnotationPopoverProps) {
  const [error, setError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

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

  async function remove() {
    setDeleting(true)
    setError(null)
    try {
      await api.deleteAnnotation(documentId, annotation.id)
      onDeleted(annotation.id)
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除失败')
      setDeleting(false)
    }
  }

  const left = Math.min(Math.max(8, anchor.x), Math.max(8, window.innerWidth - CARD_WIDTH - 8))
  const top = Math.min(anchor.y + 8, Math.max(8, window.innerHeight - 160))

  return (
    <div
      ref={ref}
      className="selection-popover annotation-popover"
      style={{ position: 'fixed', left, top, width: CARD_WIDTH }}
      role="dialog"
      aria-label="批注操作"
      data-testid="annotation-popover"
    >
      <header className="selection-popover__header">
        <strong className="selection-popover__word" title={annotation.text}>
          {annotation.kind === 'note' ? '批注' : '高亮'}
        </strong>
        <button type="button" onClick={onClose} aria-label="关闭" className="icon-button">
          ×
        </button>
      </header>
      <div className="selection-popover__body">
        <p className="annotation-popover__text">{annotation.text}</p>
        {annotation.kind === 'note' && annotation.note && (
          <p className="annotation-popover__note">{annotation.note}</p>
        )}
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <div className="selection-popover__menu">
          <button type="button" onClick={() => void remove()} disabled={deleting}>
            {deleting ? '删除中…' : annotation.kind === 'note' ? '删除批注' : '取消高亮'}
          </button>
        </div>
      </div>
    </div>
  )
}
