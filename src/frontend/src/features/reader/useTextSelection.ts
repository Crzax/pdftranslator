/**
 * Tracks the user's text selection inside a container.
 *
 * Reports the selected string plus its on-screen position, so the selection
 * popover can be anchored to it. Debounced, because selection events fire on
 * every mouse move during a drag.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

export interface TextSelection {
  text: string
  /** Viewport coordinates of the selection's bounding box. */
  rect: { top: number; bottom: number; left: number; right: number }
}

const DEBOUNCE_MS = 120
const MAX_SELECTION_CHARS = 5000

export function useTextSelection(
  containerRef: React.RefObject<HTMLElement>,
): [TextSelection | null, () => void] {
  const [selection, setSelection] = useState<TextSelection | null>(null)
  const timer = useRef<number>()

  const clear = useCallback(() => {
    setSelection(null)
    window.getSelection()?.removeAllRanges()
  }, [])

  useEffect(() => {
    function handleSelectionChange() {
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => {
        const active = window.getSelection()
        const text = active?.toString().trim() ?? ''

        if (!active || active.rangeCount === 0 || !text) {
          setSelection(null)
          return
        }
        // Ignore selections made outside the reader (e.g. in the sidebar).
        const container = containerRef.current
        if (container && !container.contains(active.anchorNode)) {
          return
        }
        if (text.length > MAX_SELECTION_CHARS) {
          setSelection(null)
          return
        }

        const rect = active.getRangeAt(0).getBoundingClientRect()
        setSelection({
          text,
          rect: {
            top: rect.top,
            bottom: rect.bottom,
            left: rect.left,
            right: rect.right,
          },
        })
      }, DEBOUNCE_MS)
    }

    document.addEventListener('selectionchange', handleSelectionChange)
    return () => {
      document.removeEventListener('selectionchange', handleSelectionChange)
      window.clearTimeout(timer.current)
    }
  }, [containerRef])

  return [selection, clear]
}
