/**
 * The reader: original PDF in the middle, optional drawers on each side.
 *
 * This component is the *orchestrator*. It owns the data flow (load the
 * document, fetch its blocks, poll translation jobs, save reading position)
 * and threads that state into three small, presentational pieces:
 *   - ReaderToolbar   — the top bar with engine, translation, zoom, drawer toggles
 *   - ReaderLayout    — left drawer | PDF | right drawer with two splitters
 *   - SelectionPopover — the floating action menu when text is selected
 *
 * Sub-components like PdfPage, TranslationPane, AssistantPanel and
 * OutlinePanel live under their own files; this one wires them together.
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
import { ReaderLayout } from './ReaderLayout'
import { ReaderToolbar, type DrawerPanel } from './ReaderToolbar'
import { SelectionPopover } from './SelectionPopover'
import { TranslationPane } from './TranslationPane'
import { useReadingPosition } from './useReadingPosition'
import { useTextSelection } from './useTextSelection'

const JOB_POLL_MS = 1200
// Bounds for the zoom input. 50% lets users fit two pages side by side;
// 400% is the practical canvas budget.
const ZOOM_MIN = 0.5
const ZOOM_MAX = 4
const ZOOM_STEP = 0.05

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
  // The right drawer holds the AI assistant; the left drawer holds the
  // outline. Each is independently openable. "Translation" is not a drawer
  // — it is the right rail, controlled by a single toggle.
  const [drawer, setDrawer] = useState<DrawerPanel>('outline')
  const [leftOpen, setLeftOpen] = useState(false)
  // The right side has two modes: "assistant" (the AI panel) and
  // "translation" (对照译文). Exactly one is open at a time on the right
  // edge; both are independent of the left drawer.
  const [rightOpen, setRightOpen] = useState(false)
  const [hoveredBlockId, setHoveredBlockId] = useState<number | null>(null)
  const [activeBlockId, setActiveBlockId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [showTranslation, setShowTranslation] = useState(true)
  // The right side either shows translation (default) or the assistant.
  // Keeping the right rail's content in one variable avoids the
  // "translation + assistant side-by-side" combination, which is what the
  // user actually asked for: 对照译文 and AI助手 are two modes of the right
  // edge, not two independent drawers.
  const rightIsAssistant = rightOpen && drawer === 'assistant'

  const pdfPaneRef = useRef<HTMLDivElement>(null)
  const [selection, clearSelection] = useTextSelection(pdfPaneRef)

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

  // Load: document metadata + engine list + PDF + first batch of blocks +
  // existing annotations + translation job. Runs once per document id.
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
        const preferred =
          detail.translate_engine ?? engineList.find((e) => e.available)?.name ?? ''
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

  // Ctrl/Cmd + wheel and Ctrl/Cmd +/-/0, the zoom gestures users already
  // expect from every other PDF viewer. Bound to the document rather than the
  // pane because the pane only mounts after loading finishes — an effect
  // reading the ref directly would find it null and silently never attach.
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

    // `window.document`, not `document`: the component's own `document`
    // state (the PDF being read) shadows the global in this scope.
    window.document.addEventListener('wheel', onWheel, { passive: false })
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.document.removeEventListener('wheel', onWheel)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  // Reading position: save on scroll, restore on first load.
  const position = useReadingPosition({
    documentId,
    pdf,
    initialPage: document?.last_read_page ?? 1,
    onSave: (page) => {
      void api.updateDocument(documentId, { last_read_page: page }).catch(() => {})
    },
  })

  /** Track which page sits in the middle of the viewport — that is what gets saved. */
  const handlePaneScroll = useCallback(() => {
    const pane = pdfPaneRef.current
    if (!pane) return

    position.notifyScroll()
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
      position.setVisiblePage(closest.page)
    }
  }, [position])

  /** Scroll the requested page to the top of the PDF pane. */
  const jumpToPage = useCallback(
    (page: number) => {
      const target = Math.max(1, Math.min(Math.round(page), pdf?.numPages ?? page))
      const element = window.document.querySelector(
        `[data-testid="pdf-page-${target}"]`,
      )
      if (element) {
        element.scrollIntoView({ block: 'start' })
        position.notifyScroll()
        position.setVisiblePage(target)
      }
    },
    [pdf, position],
  )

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

  async function cancelTranslation() {
    setJob(await api.cancelTranslation(documentId))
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

  const toggleDrawer = useCallback(
    (panel: DrawerPanel) => {
      if (panel === 'outline') {
        // Independent of the right side.
        setLeftOpen((current) => {
          const next = !current
          if (next) setDrawer('outline')
          return next
        })
        return
      }
      // Right-side panel: opens the right side and switches its content. If
      // the assistant is already open, clicking the button closes the
      // right side entirely (the user is dismissing it).
      setRightOpen((currentRightOpen) => {
        const isCurrentlyAssistant = currentRightOpen && drawer === 'assistant'
        if (isCurrentlyAssistant) return false
        setDrawer('assistant')
        return true
      })
    },
    [drawer],
  )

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

  const backLink = (
    <Link to="/" className="reader__back">
      ← 图书馆
    </Link>
  )
  const pdfPane = pdf ? (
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
  )

  const right = rightIsAssistant ? (
    <AssistantPanel
      documentId={documentId}
      onJumpToBlock={(blockId) => jumpToBlock(blockId)}
    />
  ) : showTranslation ? (
    <TranslationPane
      blocks={blocks}
      activeBlockId={activeBlockId}
      hoveredBlockId={hoveredBlockId}
      translating={Boolean(isTranslating)}
      onHoverBlock={setHoveredBlockId}
      onSelectBlock={jumpToBlock}
      onTranslateBlock={translateOneBlock}
    />
  ) : null

  return (
    <div className="reader">
      <ReaderToolbar
        title={document.title}
        back={backLink}
        engines={engines}
        engine={engine}
        onEngineChange={(next) => void changeEngine(next)}
        job={job}
        isTranslating={Boolean(isTranslating)}
        progress={progress}
        onStartTranslation={() => void startTranslation(false)}
        onCancelTranslation={() => void cancelTranslation()}
        showTranslation={showTranslation && !rightIsAssistant}
        onToggleTranslation={() => {
          // The right edge is shared between 对照译文 and AI 助手 — switching
          // to one closes the other. Clicking 对照译文 while it is already
          // the active mode closes the right side entirely.
          if (showTranslation && !rightIsAssistant) {
            setRightOpen(false)
          } else {
            setRightOpen(true)
            setDrawer('outline')
            setShowTranslation(true)
          }
        }}
        drawer={drawer}
        drawerOpen={leftOpen || rightOpen}
        onToggleDrawer={toggleDrawer}
        pageJump={pdf ? { current: position.visiblePage, total: pdf.numPages } : null}
        scale={scale}
        onJump={jumpToPage}
        onScaleChange={setScale}
      />

      {(error || job?.error || document.parse_error) && (
        <p className="reader__banner error" role="alert">
          {error ?? job?.error ?? document.parse_error}
        </p>
      )}

      {position.restoredPage !== null && (
        <p className="reader__banner reader__banner--info" role="status">
          已回到上次阅读的第 {position.restoredPage} 页
          <button
            type="button"
            onClick={() => {
              pdfPaneRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
              position.dismissBanner()
            }}
          >
            回到开头
          </button>
          <button type="button" onClick={position.dismissBanner}>
            知道了
          </button>
        </p>
      )}

      <ReaderLayout
        pdf={pdfPane}
        left={leftOpen ? <OutlinePanel pdf={pdf} onJump={jumpToPage} /> : null}
        right={right}
        leftOpen={leftOpen}
        rightOpen={rightIsAssistant || showTranslation}
        onCloseLeft={() => setLeftOpen(false)}
        onCloseRight={() => {
          setRightOpen(false)
          setShowTranslation(false)
        }}
        pdfRef={pdfPaneRef}
        onPdfScroll={handlePaneScroll}
      />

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
