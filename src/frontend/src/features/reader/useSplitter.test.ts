import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSplitter } from './useSplitter'

const KEY = 'pdft:test-split'

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** A container of known size, so ratios map to predictable percentages. */
function stubContainer(result: { current: { containerRef: { current: unknown } } }) {
  const element = document.createElement('div')
  element.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 1000, height: 500 }) as DOMRect
  result.current.containerRef.current = element
}

/** A handle that records listeners, standing in for a real pointer capture. */
function fakeHandle() {
  const listeners = new Map<string, (event: PointerEvent) => void>()
  return {
    listeners,
    element: {
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      addEventListener: (type: string, fn: (event: PointerEvent) => void) =>
        listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    },
  }
}

function startDrag(
  result: { current: ReturnType<typeof useSplitter> },
  handle: ReturnType<typeof fakeHandle>,
) {
  act(() => {
    result.current.handleProps.onPointerDown({
      preventDefault: () => {},
      currentTarget: handle.element,
      pointerId: 1,
    } as unknown as React.PointerEvent)
  })
}

describe('useSplitter', () => {
  it('starts at the initial percentage', () => {
    const { result } = renderHook(() => useSplitter({ storageKey: KEY, initial: 56 }))
    expect(result.current.percent).toBe(56)
    expect(result.current.size).toBe('56%')
  })

  it('restores a previously stored split', () => {
    window.localStorage.setItem(KEY, '70')
    const { result } = renderHook(() => useSplitter({ storageKey: KEY, initial: 56 }))
    expect(result.current.percent).toBe(70)
  })

  it('clamps a stored value that falls outside the allowed range', () => {
    window.localStorage.setItem(KEY, '95')
    const { result } = renderHook(() =>
      useSplitter({ storageKey: KEY, initial: 56, min: 25, max: 80 }),
    )
    expect(result.current.percent).toBe(80)
  })

  it('ignores a corrupt stored value', () => {
    window.localStorage.setItem(KEY, 'not-a-number')
    const { result } = renderHook(() => useSplitter({ storageKey: KEY, initial: 40 }))
    expect(result.current.percent).toBe(40)
  })

  it('persists the split so an adjusted layout survives a reload', () => {
    const { result } = renderHook(() => useSplitter({ storageKey: KEY, initial: 50 }))
    act(() => result.current.handleProps.onKeyDown(arrow('ArrowRight')))
    expect(window.localStorage.getItem(KEY)).toBe('52')
  })

  it('keeps two splitters independent', () => {
    const a = renderHook(() => useSplitter({ storageKey: 'pdft:a', initial: 50 }))
    const b = renderHook(() => useSplitter({ storageKey: 'pdft:b', initial: 30 }))
    act(() => a.result.current.handleProps.onKeyDown(arrow('ArrowRight')))
    expect(a.result.current.percent).toBe(52)
    expect(b.result.current.percent).toBe(30)
  })

  describe('dragging', () => {
    it('tracks the pointer horizontally', () => {
      const { result } = renderHook(() => useSplitter({ storageKey: KEY, initial: 50 }))
      stubContainer(result)
      const handle = fakeHandle()
      startDrag(result, handle)
      expect(result.current.dragging).toBe(true)

      act(() => handle.listeners.get('pointermove')!({ clientX: 300 } as PointerEvent))
      expect(result.current.percent).toBe(30)

      act(() => handle.listeners.get('pointerup')!({} as PointerEvent))
      expect(result.current.dragging).toBe(false)
    })

    it('tracks the pointer vertically when so configured', () => {
      const { result } = renderHook(() =>
        useSplitter({ storageKey: KEY, initial: 34, direction: 'vertical', min: 10, max: 90 }),
      )
      stubContainer(result)
      const handle = fakeHandle()
      startDrag(result, handle)

      // Container height is 500, so y=250 is the midpoint.
      act(() => handle.listeners.get('pointermove')!({ clientY: 250 } as PointerEvent))
      expect(result.current.percent).toBe(50)
    })

    it('clamps a drag beyond the limits', () => {
      const { result } = renderHook(() =>
        useSplitter({ storageKey: KEY, initial: 50, min: 25, max: 80 }),
      )
      stubContainer(result)
      const handle = fakeHandle()
      startDrag(result, handle)

      act(() => handle.listeners.get('pointermove')!({ clientX: 5 } as PointerEvent))
      expect(result.current.percent).toBe(25)
      act(() => handle.listeners.get('pointermove')!({ clientX: 9999 } as PointerEvent))
      expect(result.current.percent).toBe(80)
    })

    it('captures the pointer so a fast drag is not lost', () => {
      const { result } = renderHook(() => useSplitter({ storageKey: KEY, initial: 50 }))
      stubContainer(result)
      const handle = fakeHandle()
      startDrag(result, handle)
      expect(handle.element.setPointerCapture).toHaveBeenCalledWith(1)
    })

    it('removes its listeners when the drag ends', () => {
      const { result } = renderHook(() => useSplitter({ storageKey: KEY, initial: 50 }))
      stubContainer(result)
      const handle = fakeHandle()
      startDrag(result, handle)
      act(() => handle.listeners.get('pointerup')!({} as PointerEvent))
      expect(handle.listeners.size).toBe(0)
      expect(handle.element.releasePointerCapture).toHaveBeenCalled()
    })

    it('ends the drag when the pointer is cancelled', () => {
      const { result } = renderHook(() => useSplitter({ storageKey: KEY, initial: 50 }))
      stubContainer(result)
      const handle = fakeHandle()
      startDrag(result, handle)
      act(() => handle.listeners.get('pointercancel')!({} as PointerEvent))
      expect(result.current.dragging).toBe(false)
    })

    it('does nothing without a container to measure', () => {
      const { result } = renderHook(() => useSplitter({ storageKey: KEY, initial: 50 }))
      const handle = fakeHandle()
      startDrag(result, handle)
      expect(result.current.dragging).toBe(false)
      expect(result.current.percent).toBe(50)
    })

    it('measures against an external measureRef when provided', () => {
      // The stable parent (1000px wide) is what the pointer maps onto — not
      // the pane being resized, whose width would shift mid-drag.
      const parent = document.createElement('div')
      parent.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 1000, height: 500 }) as DOMRect
      const measureRef = { current: parent } as React.RefObject<HTMLElement | null>
      const { result } = renderHook(() =>
        useSplitter({ storageKey: KEY, initial: 50, measureRef }),
      )
      // Deliberately give the internal ref a DIFFERENT width; if the hook
      // measured against it, the percentages below would come out wrong.
      const wrong = document.createElement('div')
      wrong.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 100, height: 500 }) as DOMRect
      ;(result.current.containerRef as { current: unknown }).current = wrong

      const handle = fakeHandle()
      startDrag(result, handle)
      act(() => handle.listeners.get('pointermove')!({ clientX: 300 } as PointerEvent))
      expect(result.current.percent).toBe(30)
    })

    it('invert maps the far edge to 100% (right-side drawers)', () => {
      const { result } = renderHook(() =>
        useSplitter({ storageKey: KEY, initial: 50, invert: true }),
      )
      stubContainer(result)
      const handle = fakeHandle()
      startDrag(result, handle)
      // Pointer 300px from the left of a 1000px container → 70% for the pane
      // anchored at the right edge.
      act(() => handle.listeners.get('pointermove')!({ clientX: 300 } as PointerEvent))
      expect(result.current.percent).toBe(70)
    })

    it('invert swaps the arrow keys', () => {
      const { result } = renderHook(() =>
        useSplitter({ storageKey: KEY, initial: 50, invert: true }),
      )
      // ArrowLeft moves the divider left → a right-anchored pane gets wider.
      act(() => result.current.handleProps.onKeyDown(arrow('ArrowLeft')))
      expect(result.current.percent).toBe(52)
      act(() => result.current.handleProps.onKeyDown(arrow('ArrowRight')))
      expect(result.current.percent).toBe(50)
    })
  })

  describe('keyboard and reset', () => {
    it('moves with the arrow keys', () => {
      const { result } = renderHook(() => useSplitter({ storageKey: KEY, initial: 50 }))
      act(() => result.current.handleProps.onKeyDown(arrow('ArrowRight')))
      expect(result.current.percent).toBe(52)
      act(() => result.current.handleProps.onKeyDown(arrow('ArrowLeft')))
      expect(result.current.percent).toBe(50)
    })

    it('uses up/down arrows for a vertical splitter', () => {
      const { result } = renderHook(() =>
        useSplitter({ storageKey: KEY, initial: 50, direction: 'vertical' }),
      )
      act(() => result.current.handleProps.onKeyDown(arrow('ArrowDown')))
      expect(result.current.percent).toBe(52)
      // The horizontal arrows must not move a vertical splitter.
      act(() => result.current.handleProps.onKeyDown(arrow('ArrowRight')))
      expect(result.current.percent).toBe(52)
    })

    it('restores the default on double-click', () => {
      const { result } = renderHook(() => useSplitter({ storageKey: KEY, initial: 56 }))
      act(() => result.current.handleProps.onKeyDown(arrow('ArrowRight')))
      act(() => result.current.handleProps.onDoubleClick())
      expect(result.current.percent).toBe(56)
    })

    it('exposes accessible separator semantics', () => {
      const { result } = renderHook(() =>
        useSplitter({ storageKey: KEY, initial: 40, direction: 'vertical' }),
      )
      expect(result.current.handleProps.role).toBe('separator')
      expect(result.current.handleProps['aria-orientation']).toBe('vertical')
      expect(result.current.handleProps['aria-valuenow']).toBe(40)
      expect(result.current.handleProps.tabIndex).toBe(0)
    })
  })
})

function arrow(key: string): React.KeyboardEvent {
  return { key, preventDefault: () => {} } as React.KeyboardEvent
}
