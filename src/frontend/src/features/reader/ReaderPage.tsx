/**
 * The reader: original PDF on the left, translations on the right.
 *
 * Owns the shared highlight state (`hovered` / `active` block) that keeps the two
 * panes in sync, and polls the translation job while it runs.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'

import * as api from '@/api/client'
import type { Block, DocumentDetail, Engine, TranslateJob } from '@/api/types'
import { AssistantPanel } from '@/features/assistant/AssistantPanel'
import { findSourceBlock, groupByPage, sentenceAround, translationProgress } from './alignment'
import { OutlinePanel } from './OutlinePanel'
import { PdfPage } from './PdfPage'
import type { AnnotationRect } from './PdfPage'
import type { PDFDocumentProxy } from './pdfjs'
import { loadDocument } from './pdfjs'
import { SelectionPopover } from './SelectionPopover'
import { TranslationPane } from './TranslationPane'
import { useSplitter } from './useSplitter'
import { useTextSelection } from './useTextSelection'

const JOB_POLL_MS = 1200
// How often the reading position is written back.
const PROGRESS_SAVE_MS = 3000
// Zoom buttons step by this much; users can also type any value directly.
const ZOOM_STEP = 0.05
// Bounds for the zoom input. 50% lets users fit two pages side by side;
// 400% is the practical canvas budget.
const ZOOM_MIN = 0.5
const ZOOM_MAX = 4
type DrawerPanel = 'translation' | 'outline' | 'assistant'
// A frozen empty list shared across pages that have no annotations, so the
// annotation prop's referential identity stays stable and pages don't re-render.
const EMPTY_ANNOTATIONS: AnnotationRect[] = []

export function ReaderPage() {
  const { id } = useParams<{ id: string }>()
  const documentId = Number(id)

  const [document, setDocument] = useState<DocumentDetail | null>(null)
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [blocks, setBlocks] = useState<Block[]>([])
  const [annotations, setAnnotations] = useState<api.Annotation[]>([])
  const [job, setJob] = useState<TranslateJob | null>(null)
  const [engines, setEngines] = useState<Engine[]>([])
  const [engine, setEngine] = useState<string>('')
  const [scale, setScale] = useState(1)
  const [panel, setPanel] = useState<DrawerPanel>('translation')
  // The right side shows the translation panel; the left drawer shows the
  // outline or assistant. Each is independently toggleable.
  const [showTranslation, setShowTranslation] = useState(true)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const toggleDrawer = useCallback((next: DrawerPanel) => {
    setDrawerOpen((currentlyOpen) => (currentlyOpen && panel === next ? false : true))
    setPanel(next)
  }, [panel])
  const [hoveredBlockId, setHoveredBlockId] = useState<number | null>(null)
  const [activeBlockId, setActiveBlockId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  // Page currently in view; the input shows it and "jump" writes to it.
  const [currentPage, setCurrentPage] = useState<number>(1)

  const pdfPaneRef = useRef<HTMLDivElement>(null)
  // Guards the one-shot scroll restore, and tracks the page currently in view.
  const restoredRef = useRef(false)
  const visiblePageRef = useRef<number | null>(null)
  const savedPageRef = useRef<number | null>(null)
  const [restoredPage, setRestoredPage] = useState<number | null>(null)
  const [selection, clearSelection] = useTextSelection(pdfPaneRef)

  // Left/right split, persisted so an adjusted layout survives a reload.
  const split = useSplitter({ storageKey: 'pdft:reader-split', initial: 56, min: 25, max: 80 })

  const pages = useMemo(() => groupByPage(blocks), [blocks])
  const annotationsByPage = useMemo(() => {
    const map = new Map<number, AnnotationRect[]>()
    for (const a of annotations) {
      const list = map.get(a.page) ?? []
      list.push(a)
      map.set(a.page, list)
    }
    return map
  }, [annotations])
  const progress = useMemo(() => translationProgress(blocks), [blocks])
  const isTranslating = job?.status === 'queued' || job?.status === 'running'

  const refreshBlocks = useCallback(
    async (engineName?: string) => {
      const fetched = await api.getBlocks(documentId, { engine: engineName || undefined })
      setBlocks(fetched)
    },
    [documentId],
  )

  useEffect(() => {
    if (!Number.isFinite(documentId)) {
      setError('无效的文档编号')
      setLoading(false)
      return
    }
    let cancelled = false

    async function load() {
      try {
        const [detail, engineList] = await Promise.all([
          api.getDocument(documentId),
          api.listEngines().catch(() => [] as Engine[]),
        ])
        if (cancelled) return
        setDocument(detail)
        setEngines(engineList)
        const preferred = detail.translate_engine ?? engineList.find((e) => e.available)?.name ?? ''
        setEngine(preferred)

        const [loaded] = await Promise.all([
          loadDocument(api.documentFileUrl(documentId)),
          refreshBlocks(preferred),
          api.listAnnotations(documentId).then((list) => {
            if (!cancelled) setAnnotations(list)
          }),
        ])
        if (cancelled) return
        setPdf(loaded)
        setJob(await api.getTranslationJob(documentId))
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '加载失败')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [documentId, refreshBlocks])

  // Poll while a job runs, refreshing translations as they land.
  useEffect(() => {
    if (!isTranslating) return
    const timer = window.setInterval(async () => {
      try {
        const status = await api.getTranslationJob(documentId)
        setJob(status)
        await refreshBlocks(engine)
      } catch {
        // A transient failure should not kill the poller.
      }
    }, JOB_POLL_MS)
    return () => window.clearInterval(timer)
  }, [documentId, engine, isTranslating, refreshBlocks])

  // Ctrl/Cmd + wheel and Ctrl/Cmd +/-/0, the zoom gestures users already expect
  // from every other PDF viewer.
  //
  // Bound to the document rather than the pane, because the pane only mounts
  // after loading finishes — an effect reading the ref directly would find it
  // null and silently never attach. Non-passive so the browser's own page zoom
  // can be suppressed.
  useEffect(() => {
    function onWheel(event: WheelEvent) {
      if (!event.ctrlKey && !event.metaKey) return
      if (!pdfPaneRef.current?.contains(event.target as Node)) return
      event.preventDefault()
      setScale((current) => (event.deltaY < 0 ? nextStep(current) : previousStep(current)))
    }

    function onKeyDown(event: KeyboardEvent) {
      if (!event.ctrlKey && !event.metaKey) return
      if (event.key === '=' || event.key === '+') {
        event.preventDefault()
        setScale(nextStep)
      } else if (event.key === '-') {
        event.preventDefault()
        setScale(previousStep)
      } else if (event.key === '0') {
        event.preventDefault()
        setScale(1)
      }
    }

    // `window.document`, not `document`: the component's own `document` state
    // (the PDF being read) shadows the global in this scope.
    window.document.addEventListener('wheel', onWheel, { passive: false })
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.document.removeEventListener('wheel', onWheel)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  // Jump to wherever reading stopped last time. The position was already being
  // saved, but nothing restored it, so every visit started from page one.
  //
  // The DOM is built lazily as pdf.js paints each page; for a 1000-page PDF that
  // takes a while, so a single setTimeout is unreliable. Poll for the target up
  // to a few seconds and give up cleanly if the page is out of range.
  useEffect(() => {
    if (!pdf || !document || restoredRef.current) return
    const target = document.last_read_page
    if (target <= 1) {
      restoredRef.current = true
      return
    }
    if (target > pdf.numPages) {
      restoredRef.current = true
      return
    }

    const deadline = Date.now() + 3000
    const poll = () => {
      const element = window.document.querySelector(
        `[data-testid="pdf-page-${target}"]`
      )
      if (element) {
        element.scrollIntoView({ block: 'start' })
        setRestoredPage(target)
        setCurrentPage(target)
        visiblePageRef.current = target
        restoredRef.current = true
        return
      }
      if (Date.now() < deadline) {
        window.setTimeout(poll, 100)
      } else {
        restoredRef.current = true
      }
    }
    const timer = window.setTimeout(poll, 50)
    return () => window.clearTimeout(timer)
  }, [document, pdf])

  // Record the current position so the next visit can resume from it.
  //
  // Polled rather than reactive: the page in view is tracked in a ref (updating
  // state on every scroll frame would re-render the whole reader), and a ref
  // change cannot trigger an effect. Flushing on an interval also coalesces a
  // long scroll into a single request.
  useEffect(() => {
    if (!document) return

    function flush() {
      const page = visiblePageRef.current
      // Never save before the restore has run, or opening a document would
      // immediately overwrite the saved position with page 1.
      if (!page || !restoredRef.current || page === savedPageRef.current) return
      savedPageRef.current = page
      void api.updateDocument(documentId, { last_read_page: page }).catch(() => {})
    }

    const timer = window.setInterval(flush, PROGRESS_SAVE_MS)
    // Leaving the reader is the moment progress matters most.
    window.addEventListener('beforeunload', flush)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('beforeunload', flush)
      flush()
    }
  }, [document, documentId])

  /** Track which page sits in the middle of the viewport — that is what gets saved.
   *
   * Wired as an `onScroll` prop rather than an effect + addEventListener: the
   * pane is unmounted during loading and `setPdf` lands in an earlier render
   * than `setLoading(false)`, so an effect keyed on `pdf` would run against a
   * null ref and silently never attach.
   */
  const handlePaneScroll = useCallback(() => {
    const pane = pdfPaneRef.current
    if (!pane) return

    const bounds = pane.getBoundingClientRect()
    const middle = bounds.top + bounds.height / 2
    let closest: { page: number; distance: number } | null = null

    for (const element of pane.querySelectorAll('[data-testid^="pdf-page-"]')) {
      const page = Number(element.getAttribute('data-testid')?.replace('pdf-page-', ''))
      if (!Number.isFinite(page)) continue
      const rect = element.getBoundingClientRect()
      const distance = Math.abs(rect.top + rect.height / 2 - middle)
      if (!closest || distance < closest.distance) closest = { page, distance }
    }
    if (closest) {
      visiblePageRef.current = closest.page
      setCurrentPage(closest.page)
    }
  }, [])

  /** Scroll the requested page to the top of the PDF pane. */
  const jumpToPage = useCallback((page: number) => {
    const target = Math.max(1, Math.min(Math.round(page), pdf?.numPages ?? page))
    const element = window.document.querySelector(
      `[data-testid="pdf-page-${target}"]`
    )
    if (element) {
      element.scrollIntoView({ block: 'start' })
      setCurrentPage(target)
      visiblePageRef.current = target
    }
  }, [pdf])

  const handleAnnotationSaved = useCallback((annotation: api.Annotation) => {
    setAnnotations((current) => [...current, annotation])
  }, [])

  async function startTranslation(force = false) {
    setError(null)
    try {
      setJob(await api.startTranslation(documentId, { engine: engine || undefined, force }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '启动翻译失败')
    }
  }

  /** Translate one paragraph, patching just that row rather than refetching all. */
  const translateOneBlock = useCallback(
    async (blockId: number) => {
      setError(null)
      try {
        const updated = await api.translateBlock(documentId, blockId, {
          engine: engine || undefined,
        })
        setBlocks((current) =>
          current.map((block) =>
            block.id === blockId ? { ...block, translation: updated.translation } : block,
          ),
        )
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '翻译本段失败')
      }
    },
    [documentId, engine],
  )

  async function changeEngine(next: string) {
    setEngine(next)
    await refreshBlocks(next)
    setJob(await api.getTranslationJob(documentId).catch(() => job))
  }

  const jumpToBlock = useCallback((blockId: number) => {
    setActiveBlockId(blockId)
    const box = window.document.querySelector(`[data-testid="block-box-${blockId}"]`)
    box?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [])

  const selectionContext = useMemo(() => {
    if (!selection) return { context: '', page: document?.last_read_page ?? 1 }
    const source = findSourceBlock(blocks, selection.text)
    return {
      context: source ? sentenceAround(source.text, selection.text) : selection.text,
      page: source?.page ?? document?.last_read_page ?? 1,
    }
  }, [blocks, document, selection])

  if (loading) return <p className="page-state">正在加载文档…</p>
  if (error && !document) {
    return (
      <div className="page-state">
        <p className="error">{error}</p>
        <Link to="/">返回图书馆</Link>
      </div>
    )
  }
  if (!document) return null

  return (
    <div className="reader">
      <header className="reader__toolbar">
        <Link to="/" className="reader__back">
          ← 图书馆
        </Link>
        <h1 className="reader__title" title={document.title}>
          {document.title}
        </h1>

        <div className="reader__toolbar-cluster reader__toolbar-cluster--left">
          <label>
            引擎
            <select value={engine} onChange={(event) => void changeEngine(event.target.value)}>
              {engines.map((item) => (
                <option key={item.name} value={item.name} disabled={!item.available}>
                  {item.label}
                  {item.available ? '' : '（不可用）'}
                </option>
              ))}
            </select>
          </label>

          <button type="button" onClick={() => void startTranslation(false)} disabled={isTranslating}>
            {isTranslating ? '翻译中…' : '翻译全文'}
          </button>
          {job?.status === 'done' && (
            <button type="button" onClick={() => void startTranslation(true)}>
              重新翻译
            </button>
          )}
          {isTranslating && (
            <button
              type="button"
              onClick={() => void api.cancelTranslation(documentId).then(setJob)}
            >
              取消
            </button>
          )}

          <span className="reader__progress" data-testid="translate-progress">
            {progress.done}/{progress.total} 段
          </span>

          <button
            type="button"
            className={showTranslation ? 'active' : ''}
            onClick={() => setShowTranslation((v) => !v)}
          >
            对照译文
          </button>
        </div>

        <div className="reader__toolbar-cluster reader__toolbar-cluster--center">
          {pdf && <PageJump current={currentPage} total={pdf.numPages} onJump={jumpToPage} />}
          <ZoomControls scale={scale} onChange={setScale} />
        </div>

        <div className="reader__toolbar-cluster reader__toolbar-cluster--right">
          <button
            type="button"
            className={drawerOpen && panel === 'outline' ? 'active' : ''}
            onClick={() => toggleDrawer('outline')}
            title="PDF 原生书签"
          >
            书签
          </button>
          <button
            type="button"
            className={drawerOpen && panel === 'assistant' ? 'active' : ''}
            onClick={() => toggleDrawer('assistant')}
            title="AI 助手"
          >
            AI 助手
          </button>
        </div>
      </header>

      {(error || job?.error || document.parse_error) && (
        <p className="reader__banner error" role="alert">
          {error ?? job?.error ?? document.parse_error}
        </p>
      )}

      {restoredPage !== null && (
        <p className="reader__banner reader__banner--info" role="status">
          已回到上次阅读的第 {restoredPage} 页
          <button
            type="button"
            onClick={() => {
              pdfPaneRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
              setRestoredPage(null)
            }}
          >
            回到开头
          </button>
          <button type="button" onClick={() => setRestoredPage(null)}>
            知道了
          </button>
        </p>
      )}

      <div
        className={`reader__body${split.dragging ? ' reader__body--dragging' : ''}`}
        ref={split.containerRef}
      >
        {drawerOpen && (
          <aside
            className="reader__drawer"
            aria-label={panel === 'outline' ? '书签' : 'AI 助手'}
          >
            <button
              type="button"
              className="reader__drawer-close"
              onClick={() => setDrawerOpen(false)}
              aria-label="关闭侧栏"
            >
              ×
            </button>
            {panel === 'outline' ? (
              <OutlinePanel pdf={pdf} onJump={jumpToPage} />
            ) : (
              <AssistantPanel
                documentId={documentId}
                onJumpToBlock={(blockId) => jumpToBlock(blockId)}
              />
            )}
          </aside>
        )}

        <div
          className={`reader__pdf${showTranslation ? ' reader__pdf--with-side' : ''}`}
          ref={pdfPaneRef}
          onScroll={handlePaneScroll}
          style={showTranslation ? { width: split.size } : undefined}
        >
          {pdf ? (
            Array.from({ length: pdf.numPages }, (_, index) => index + 1).map((pageNumber) => (
              <PdfPage
                key={pageNumber}
                pdf={pdf}
                pageNumber={pageNumber}
                scale={scale}
                blocks={pages.get(pageNumber) ?? []}
                annotations={annotationsByPage.get(pageNumber) ?? EMPTY_ANNOTATIONS}
                activeBlockId={activeBlockId}
                hoveredBlockId={hoveredBlockId}
                onHoverBlock={setHoveredBlockId}
                onSelectBlock={setActiveBlockId}
                onJumpToPage={jumpToPage}
              />
            ))
          ) : (
            <p className="page-state">PDF 加载中…</p>
          )}
        </div>

        {showTranslation && (
          <div
            className="splitter splitter--vertical"
            title="拖动调整宽度，双击复位"
            aria-label="调整原文与译文的宽度比例"
            {...split.handleProps}
          />
        )}

        {showTranslation && (
          <aside className="reader__side">
            <TranslationPane
              blocks={blocks}
              activeBlockId={activeBlockId}
              hoveredBlockId={hoveredBlockId}
              translating={Boolean(isTranslating)}
              onHoverBlock={setHoveredBlockId}
              onSelectBlock={jumpToBlock}
              onTranslateBlock={translateOneBlock}
            />
          </aside>
        )}
      </div>

      {selection && (
        <SelectionPopover
          selection={selection}
          documentId={documentId}
          context={selectionContext.context}
          engine={engine || undefined}
          onClose={clearSelection}
          onAnnotationSaved={handleAnnotationSaved}
        />
      )}
    </div>
  )
}

const nextStep = (current: number): number =>
  Math.min(ZOOM_MAX, Math.round((current + ZOOM_STEP) * 100) / 100)

const previousStep = (current: number): number =>
  Math.max(ZOOM_MIN, Math.round((current - ZOOM_STEP) * 100) / 100)

/** "current / total" with an input that jumps to a typed page. */
function PageJump({
  current,
  total,
  onJump,
}: {
  current: number
  total: number
  onJump: (page: number) => void
}) {
  const [draft, setDraft] = useState('')
  function commit() {
    const value = Number(draft)
    if (Number.isFinite(value) && value >= 1 && value <= total) onJump(value)
    setDraft('')
  }
  return (
    <form
      className="reader__page-jump"
      onSubmit={(event) => {
        event.preventDefault()
        commit()
      }}
    >
      <input
        type="text"
        inputMode="numeric"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        placeholder={String(current)}
        aria-label="跳到第几页"
        size={3}
      />
      <span className="reader__page-jump-total">/ {total}</span>
    </form>
  )
}

/** Zoom with −/+, a percent input, and double-click to reset. */
function ZoomControls({
  scale,
  onChange,
}: {
  scale: number
  onChange: (next: number) => void
}) {
  const [draft, setDraft] = useState('')
  function commit() {
    const value = Number(draft)
    if (Number.isFinite(value) && value > 0) {
      const clamped = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, value / 100))
      onChange(Math.round(clamped * 100) / 100)
    }
    setDraft('')
  }
  return (
    <div className="reader__zoom" title="Ctrl/⌘ + 滚轮，或 Ctrl/⌘ 加 +/-/0">
      <button type="button" aria-label="缩小" onClick={() => onChange(previousStep(scale))}>
        −
      </button>
      <input
        type="text"
        inputMode="numeric"
        className="reader__zoom-value"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => event.key === 'Enter' && (event.target as HTMLInputElement).blur()}
        onDoubleClick={() => onChange(1)}
        placeholder={`${Math.round(scale * 100)}%`}
        aria-label="缩放百分比"
        size={5}
      />
      <button type="button" aria-label="放大" onClick={() => onChange(nextStep(scale))}>
        ＋
      </button>
    </div>
  )
}
