/**
 * Tracks the user's text selection inside a container.
 *
 * Reports the selected string plus its on-screen position, so the selection
 * popover can be anchored to it.
 *
 * Crucially, a drag is only committed once the pointer is released. Reacting to
 * `selectionchange` directly (even debounced) captures whatever was highlighted
 * mid-drag, so the popover would look up a truncated fragment rather than the
 * words the user actually finished selecting.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import { type Box, lineBoxes, textRects, unionBox } from '../lib/selectionRects'

export interface TextSelection {
  text: string
  /** Viewport coordinates of the selection's bounding box. */
  rect: { top: number; bottom: number; left: number; right: number }
  /** 1-based page number that the selection sits in. */
  page: number | null
  /**
   * Selection rect in page-local normalized coords (0..1 from page top-left).
   * Page scale is irrelevant: same PDF, same page, same rect.
   */
  pageRect: { x0: number; y0: number; x1: number; y1: number } | null
  /** One page-normalized box per selected line; empty when off-page. */
  lineRects: Box[]
}

// Grace period after release: the browser settles the selection asynchronously.
const SETTLE_MS = 60
// Cap the length so a paste-then-select does not send a 1MB string to the server.
// Lower bound stays at 1 — a single character is enough to want a popover.
const MAX_SELECTION_CHARS = 5000
const MIN_SELECTION_CHARS = 1

export function useTextSelection(
  containerRef: React.RefObject<HTMLElement>,
): [TextSelection | null, () => void] {
  const [selection, setSelection] = useState<TextSelection | null>(null)
  const timer = useRef<number>()
  // True between pointerdown and pointerup, i.e. while a drag is in progress.
  const dragging = useRef(false)

  const clear = useCallback(() => {
    setSelection(null)
    window.getSelection()?.removeAllRanges()
  }, [])

  useEffect(() => {
    /** Read the current selection and publish it, if it is usable. */
    function commit() {
      const active = window.getSelection()
      const text = active?.toString().replace(/\s+/g, ' ').trim() ?? ''

      if (
        !active ||
        active.rangeCount === 0 ||
        !text ||
        text.length < MIN_SELECTION_CHARS ||
        text.length > MAX_SELECTION_CHARS
      ) {
        // An empty selection here is almost always the browser collapsing the
        // highlight because the user pressed a button INSIDE the popover (e.g.
        // 批注). Clearing state would unmount the popover mid-interaction, so
        // we leave it alone — dismissal is owned by pointerdown-in-PDF and the
        // popover's own outside-click handler.
        return
      }
      // A non-empty selection outside the PDF pane (e.g. the user started
      // selecting in a drawer) dismisses ours. The empty case is filtered out
      // above, so popover-button clicks never reach this branch.
      const container = containerRef.current
      if (container && !container.contains(active.anchorNode)) {
        setSelection(null)
        return
      }

      const range = active.getRangeAt(0)

      // Geometry must be measured against the page *stack* (canvas + layers),
      // the same box the overlay draws in. The outer page element is wider (it
      // spans the pane) and taller (it holds the "第 N 页" label), so
      // normalizing against it shifts saved highlights up and sideways.
      const anchorElement =
        active.anchorNode instanceof Element
          ? active.anchorNode
          : active.anchorNode?.parentElement ?? null
      const pageElement = anchorElement?.closest('[data-testid^="pdf-page-"]') ?? null
      const stack = pageElement?.querySelector('.pdf-page__stack') ?? null
      const pageNumber = pageElement
        ? Number(pageElement.getAttribute('data-testid')?.replace('pdf-page-', '')) || null
        : null

      // The range's own bounding rect includes whole element boxes (the text
      // layer, `endOfContent`) when an endpoint sits between spans, which can
      // span the full page. Only the selected glyphs count.
      const glyphs = textRects(range)
      const bounds = stack?.getBoundingClientRect()
      const lines = bounds ? lineBoxes(glyphs, bounds) : []
      const union = unionBox(lines)
      const rect = glyphs.length
        ? {
            top: Math.min(...glyphs.map((r) => r.top)),
            bottom: Math.max(...glyphs.map((r) => r.bottom)),
            left: Math.min(...glyphs.map((r) => r.left)),
            right: Math.max(...glyphs.map((r) => r.right)),
          }
        : range.getBoundingClientRect()
      // A collapsed rect means the range is not laid out yet; ignore it rather
      // than anchoring the popover to the top-left corner.
      if (rect.right <= rect.left && rect.bottom <= rect.top) return

      setSelection({
        text,
        rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
        page: pageNumber,
        pageRect: union ? { x0: union[0], y0: union[1], x1: union[2], y1: union[3] } : null,
        lineRects: lines,
      })
    }

    function onPointerDown(event: PointerEvent) {
      const container = containerRef.current
      if (container && !container.contains(event.target as Node)) return
      dragging.current = true
      // Starting a new drag invalidates the previous result immediately, so the
      // popover does not linger with a stale word while the user re-selects.
      setSelection(null)
    }

    function onPointerUp() {
      if (!dragging.current) return
      dragging.current = false
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(commit, SETTLE_MS)
    }

    function onSelectionChange() {
      // Double-click, triple-click and keyboard selection produce no drag, so
      // they are committed here. Drags are ignored until pointerup.
      if (dragging.current) return
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(commit, SETTLE_MS)
    }

    document.addEventListener('pointerdown', onPointerDown)
    // Listening on window catches a release outside the container too, which
    // would otherwise leave `dragging` stuck on and freeze all updates.
    window.addEventListener('pointerup', onPointerUp)
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerup', onPointerUp)
      document.removeEventListener('selectionchange', onSelectionChange)
      window.clearTimeout(timer.current)
    }
  }, [containerRef])

  return [selection, clear]
}
