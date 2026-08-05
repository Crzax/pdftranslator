/**
 * A draggable divider between two panes.
 *
 * Returns the current split as a percentage plus the props for the handle. The
 * value is persisted per key, so a layout the user has adjusted survives a
 * reload — resetting it on every visit would make the control feel pointless.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

export type SplitDirection = 'horizontal' | 'vertical'

interface SplitterOptions {
  /** localStorage key; also what makes two splitters independent. */
  storageKey: string
  /** Percentage of the container taken by the first pane. */
  initial: number
  min?: number
  max?: number
  /** "horizontal" splits left/right, "vertical" splits top/bottom. */
  direction?: SplitDirection
  /**
   * Measure pointer ratios against this element instead of the returned
   * `containerRef`. Use this when the sized pane resizes during the drag:
   * measuring against the pane itself makes the denominator shift mid-drag,
   * which reads as jittery, overshooting movement. A stable parent (e.g. the
   * flex row holding both panes) keeps the math linear.
   */
  measureRef?: React.RefObject<HTMLElement | null>
  /**
   * True when the sized pane sits at the far edge of the container (e.g. a
   * right-hand drawer): the pointer at the container's right edge means 100%
   * for that pane, at the left edge 0%.
   */
  invert?: boolean
}

export interface Splitter {
  /** Size of the first pane, as a CSS percentage string. */
  size: string
  percent: number
  dragging: boolean
  reset: () => void
  containerRef: React.RefObject<HTMLDivElement>
  handleProps: {
    role: 'separator'
    tabIndex: 0
    'aria-orientation': SplitDirection
    'aria-valuenow': number
    onPointerDown: (event: React.PointerEvent) => void
    onKeyDown: (event: React.KeyboardEvent) => void
    onDoubleClick: () => void
    'data-dragging': boolean
  }
}

const KEY_STEP = 2

function readStored(key: string, fallback: number): number {
  try {
    const raw = window.localStorage.getItem(key)
    const value = raw === null ? NaN : Number(raw)
    return Number.isFinite(value) ? value : fallback
  } catch {
    // Private browsing modes can throw on access; the default is fine.
    return fallback
  }
}

export function useSplitter({
  storageKey,
  initial,
  min = 20,
  max = 80,
  direction = 'horizontal',
  measureRef,
  invert = false,
}: SplitterOptions): Splitter {
  const clamp = useCallback(
    (value: number) => Math.min(max, Math.max(min, value)),
    [max, min],
  )

  const [percent, setPercent] = useState(() => clamp(readStored(storageKey, initial)))
  const [dragging, setDragging] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, String(percent))
    } catch {
      // Persistence is a convenience, never a requirement.
    }
  }, [percent, storageKey])

  const onPointerDown = useCallback(
    (event: React.PointerEvent) => {
      event.preventDefault()
      const container = measureRef?.current ?? containerRef.current
      if (!container) return
      setDragging(true)

      // Pointer capture keeps events coming even when the cursor outruns the
      // handle, which happens constantly during a fast drag. Guarded: an
      // already-released (or synthetic) pointer id would otherwise abort the
      // whole drag before the listeners attach.
      const handle = event.currentTarget as HTMLElement
      try {
        handle.setPointerCapture(event.pointerId)
      } catch {
        // Capture is best-effort; the listeners below still track the drag.
      }

      const move = (moveEvent: PointerEvent) => {
        const bounds = container.getBoundingClientRect()
        const ratio =
          direction === 'horizontal'
            ? (moveEvent.clientX - bounds.left) / bounds.width
            : (moveEvent.clientY - bounds.top) / bounds.height
        if (Number.isFinite(ratio)) {
          setPercent(clamp((invert ? 1 - ratio : ratio) * 100))
        }
      }

      const up = () => {
        setDragging(false)
        try {
          handle.releasePointerCapture(event.pointerId)
        } catch {
          // Symmetric with the capture guard above.
        }
        handle.removeEventListener('pointermove', move)
        handle.removeEventListener('pointerup', up)
        handle.removeEventListener('pointercancel', up)
      }

      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', up)
      handle.addEventListener('pointercancel', up)
    },
    [clamp, direction, invert, measureRef],
  )

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      const decrease = direction === 'horizontal' ? 'ArrowLeft' : 'ArrowUp'
      const increase = direction === 'horizontal' ? 'ArrowRight' : 'ArrowDown'
      if (event.key === decrease) {
        event.preventDefault()
        // Inverted: the pane grows as the divider moves toward the start edge.
        setPercent((current) => clamp(invert ? current + KEY_STEP : current - KEY_STEP))
      } else if (event.key === increase) {
        event.preventDefault()
        setPercent((current) => clamp(invert ? current - KEY_STEP : current + KEY_STEP))
      } else if (event.key === 'Home') {
        event.preventDefault()
        setPercent(clamp(initial))
      }
    },
    [clamp, direction, initial, invert],
  )

  const reset = useCallback(() => setPercent(clamp(initial)), [clamp, initial])

  return {
    size: `${percent}%`,
    percent,
    dragging,
    reset,
    containerRef,
    handleProps: {
      role: 'separator',
      tabIndex: 0,
      'aria-orientation': direction,
      'aria-valuenow': Math.round(percent),
      onPointerDown,
      onKeyDown,
      onDoubleClick: reset,
      'data-dragging': dragging,
    },
  }
}
