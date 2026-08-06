/**
 * Reading-position tracking: save the page currently in view, and restore
 * the last saved page on first load.
 *
 * The race we are guarding against
 * ===============================
 * pdf.js renders pages lazily. For a 1000-page PDF, the target page may not
 * be in the DOM yet when the reader asks "where should I scroll?". Polling
 * is the fix, but a separate trap sits in the save path: if the restore
 * gives up (page out of range) or never scrolls (target == page 1, already
 * at the top), the in-view page is still page 1. If the save loop then
 * runs, it would happily write 1 over a real progress of 7.
 *
 * The fix: a page is only ever saved if the user has actually scrolled past
 * the initial position. We track that with a `hasScrolled` ref, set the
 * moment a restore scrolls the viewport, or by a non-trivial scroll event.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import type { PDFDocumentProxy } from '../lib/pdfjs'

interface ReadingPositionOptions {
  documentId: number
  pdf: PDFDocumentProxy | null
  /** What the server says was the last page. */
  initialPage: number
  /** Stable callback to persist the page. */
  onSave: (page: number) => void
  /** How often to flush. */
  intervalMs?: number
  /** DOM selector for a page element. */
  pageSelector?: (page: number) => string
}

export interface ReadingPosition {
  /** True after the saved page either scrolled into view or was determined trivial. */
  restored: boolean
  /** True once the user has actually scrolled past the initial position. */
  hasScrolled: boolean
  /** Page the viewport is currently centred on. */
  visiblePage: number
  /** Tell the hook a scroll happened. */
  notifyScroll: () => void
  /** Update the in-view page (called by the parent on scroll). */
  setVisiblePage: (page: number) => void
  /** Page that was just restored, so the UI can show a banner. */
  restoredPage: number | null
  dismissBanner: () => void
}

const DEADLINE_MS = 5000
const POLL_MS = 100

export function useReadingPosition({
  documentId,
  pdf,
  initialPage,
  onSave,
  intervalMs = 3000,
  pageSelector = (page) => `[data-testid="pdf-page-${page}"]`,
}: ReadingPositionOptions): ReadingPosition {
  const restoredRef = useRef(false)
  const hasScrolledRef = useRef(false)
  const visiblePageRef = useRef<number>(Math.max(1, initialPage))
  const savedPageRef = useRef<number | null>(null)
  const [restoredPage, setRestoredPage] = useState<number | null>(null)
  const [visiblePage, setVisiblePageState] = useState<number>(visiblePageRef.current)

  const setVisiblePage = useCallback((page: number) => {
    visiblePageRef.current = page
    setVisiblePageState(page)
  }, [])

  // Restore: polls the DOM until the target page is mounted, then scrolls.
  // If the page is out of range or already the current view, marks restored
  // immediately so the save loop is allowed to run.
  useEffect(() => {
    if (!pdf || restoredRef.current) return
    const target = initialPage
    if (target <= 1) {
      visiblePageRef.current = 1
      setVisiblePageState(1)
      restoredRef.current = true
      return
    }
    if (target > pdf.numPages) {
      restoredRef.current = true
      return
    }

    const deadline = Date.now() + DEADLINE_MS
    let cancelled = false
    const poll = () => {
      if (cancelled) return
      const element = window.document.querySelector(pageSelector(target))
      if (element) {
        element.scrollIntoView({ block: 'start' })
        visiblePageRef.current = target
        setVisiblePageState(target)
        hasScrolledRef.current = true
        setRestoredPage(target)
        restoredRef.current = true
        return
      }
      if (Date.now() < deadline) {
        window.setTimeout(poll, POLL_MS)
      } else {
        // Target page never mounted in time. Don't write back page 1 on top
        // of saved progress: this visit gives up, the next one can retry.
        restoredRef.current = true
      }
    }
    const timer = window.setTimeout(poll, POLL_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [documentId, initialPage, pageSelector, pdf])

  // Save: flush the visible page periodically, but only after the user has
  // actually moved. Without that guard, opening a fresh document would write
  // 1 over a real progress of 7.
  useEffect(() => {
    function flush() {
      if (!restoredRef.current) return
      if (!hasScrolledRef.current) return
      const page = visiblePageRef.current
      if (!page || page === savedPageRef.current) return
      savedPageRef.current = page
      onSave(page)
    }

    const timer = window.setInterval(flush, intervalMs)
    // Leaving the reader is the moment progress matters most.
    window.addEventListener('beforeunload', flush)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('beforeunload', flush)
      flush()
    }
  }, [documentId, intervalMs, onSave])

  const notifyScroll = useCallback(() => {
    hasScrolledRef.current = true
  }, [])

  const dismissBanner = useCallback(() => setRestoredPage(null), [])

  return {
    restored: restoredRef.current,
    hasScrolled: hasScrolledRef.current,
    visiblePage,
    notifyScroll,
    setVisiblePage,
    restoredPage,
    dismissBanner,
  }
}
