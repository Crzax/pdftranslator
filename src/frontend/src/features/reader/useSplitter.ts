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
      const container = containerRef.current
      if (!container) return
      setDragging(true)

      // Pointer capture keeps events coming even when the cursor outruns the
      // handle, which happens constantly during a fast drag.
      const handle = event.currentTarget as HTMLElement
      handle.setPointerCapture(event.pointerId)

      const move = (moveEvent: PointerEvent) => {
        const bounds = container.getBoundingClientRect()
        const ratio =
          direction === 'horizontal'
            ? (moveEvent.clientX - bounds.left) / bounds.width
            : (moveEvent.clientY - bounds.top) / bounds.height
        if (Number.isFinite(ratio)) setPercent(clamp(ratio * 100))
      }

      const up = () => {
        setDragging(false)
        handle.releasePointerCapture(event.pointerId)
        handle.removeEventListener('pointermove', move)
        handle.removeEventListener('pointerup', up)
        handle.removeEventListener('pointercancel', up)
      }

      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', up)
      handle.addEventListener('pointercancel', up)
    },
    [clamp, direction],
  )

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      const decrease = direction === 'horizontal' ? 'ArrowLeft' : 'ArrowUp'
      const increase = direction === 'horizontal' ? 'ArrowRight' : 'ArrowDown'
      if (event.key === decrease) {
        event.preventDefault()
        setPercent((current) => clamp(current - KEY_STEP))
      } else if (event.key === increase) {
        event.preventDefault()
        setPercent((current) => clamp(current + KEY_STEP))
      } else if (event.key === 'Home') {
        event.preventDefault()
        setPercent(clamp(initial))
      }
    },
    [clamp, direction, initial],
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
