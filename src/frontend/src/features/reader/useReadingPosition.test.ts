/** Reading-position hook: race between lazy page render and save loop. */

import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useReadingPosition } from './useReadingPosition'

function fakePdf(numPages: number) {
  return { numPages } as never
}

let scrollSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  scrollSpy = vi.fn()
  vi.spyOn(window.document, 'querySelector').mockReturnValue(null)
  window.HTMLElement.prototype.scrollIntoView = scrollSpy
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useReadingPosition', () => {
  it('does not save until the user has scrolled', () => {
    const onSave = vi.fn()
    renderHook(() =>
      useReadingPosition({ documentId: 1, pdf: fakePdf(10), initialPage: 1, onSave }),
    )

    // target = 1, so restore is immediate (no scroll). The save loop fires
    // every 3s, but the user hasn't scrolled, so nothing should be written.
    act(() => {
      vi.advanceTimersByTime(10_000)
    })
    expect(onSave).not.toHaveBeenCalled()
  })

  it('does not write page 1 when restore gives up on a missing page', () => {
    const onSave = vi.fn()
    renderHook(() =>
      useReadingPosition({ documentId: 1, pdf: fakePdf(10), initialPage: 7, onSave }),
    )

    // The poll keeps missing the page; after the 5s deadline, restore gives
    // up. Save must not write 1.
    act(() => {
      vi.advanceTimersByTime(6_000)
    })
    expect(onSave).not.toHaveBeenCalledWith(1)
    expect(onSave).not.toHaveBeenCalled()
  })

  it('scrolls to the saved page once pdf.js renders it', () => {
    const onSave = vi.fn()
    let current: Element | null = null
    vi.mocked(window.document.querySelector).mockImplementation(((selector: string) => {
      if (selector === '[data-testid="pdf-page-3"]') return current
      return null
    }) as never)

    renderHook(() =>
      useReadingPosition({ documentId: 1, pdf: fakePdf(10), initialPage: 3, onSave }),
    )

    // Page not yet mounted: poll, no scroll.
    act(() => {
      vi.advanceTimersByTime(50)
    })
    expect(scrollSpy).not.toHaveBeenCalled()

    // The page mounts on a later tick.
    current = document.createElement('div')
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(scrollSpy).toHaveBeenCalled()
  })

  it('skips a target page that is out of range', () => {
    const onSave = vi.fn()
    const { result } = renderHook(() =>
      useReadingPosition({ documentId: 1, pdf: fakePdf(5), initialPage: 99, onSave }),
    )
    // Out of range: no scroll, no save, no banner.
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(scrollSpy).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
    expect(result.current.restoredPage).toBeNull()
  })
})
