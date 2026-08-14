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

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'

import * as api from '@/api/client'
import type { Block, DocumentDetail, Engine, TranslateJob } from '@/api/types'
import { AssistantPanel } from '@/features/assistant/AssistantPanel'
import { findSourceBlock, groupByPage, sentenceAround, translationProgress } from './lib/alignment'
import { AnnotationPopover } from './components/AnnotationPopover'
import { OutlinePanel } from './components/OutlinePanel'
import { PdfPage } from './components/PdfPage'
import type { AnnotationRect } from './components/PdfPage'
import type { PDFDocumentProxy } from './lib/pdfjs'
import { loadDocument } from './lib/pdfjs'
import { ReaderErrorBanner } from './components/ReaderErrorBanner'
import { ReaderLayout } from './components/ReaderLayout'
import { ReaderToolbar } from './components/ReaderToolbar'
import { SelectionPopover } from './components/SelectionPopover'
import { TranslationPane } from './components/TranslationPane'
import { useReadingPosition } from './hooks/useReadingPosition'
import { useTextSelection } from './hooks/useTextSelection'

const JOB_POLL_MS = 1200
// Bounds for the zoom input. 50% lets users fit two pages side by side;
// 400% is the practical canvas budget.
const ZOOM_MIN = 0.5
const ZOOM_MAX = 4
const ZOOM_STEP = 0.05

// The right rail is either translation (对照译文) or the AI assistant, never
// both at the same time. `null` = collapsed.
type RightMode = 'translation' | 'assistant' | null

// A frozen empty list shared across pages that have no annotations, so the
// annotation prop's referential identity stays stable and pages don't re-render.
const EMPTY_ANNOTATIONS: AnnotationRect[] = []

// The outline (书签) drawer's open/closed state is remembered per document so a
// drawer the user closed stays closed on return — "last state wins".
const outlineKey = (id: number) => `pdft:reader-outline:${id}`

function readOutline(id: number): boolean {
  try {
    const raw = window.localStorage.getItem(outlineKey(id))
    return raw === null ? true : raw === '1'
  } catch {
    return true
  }
}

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
  // Left drawer: outline (PDF 书签). Toggling it never touches the right side.
  // Initialised from localStorage so a drawer the user closed stays closed.
  const [outlineOpen, setOutlineOpen] = useState(() => readOutline(documentId))
  // Right side: mutually exclusive. Default to translation open so users see
  // the bilingual view immediately.
  const [rightMode, setRightMode] = useState<RightMode>('translation')
  const [hoveredBlockId, setHoveredBlockId] = useState<number | null>(null)
  const [activeBlockId, setActiveBlockId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The banner can be dismissed; remembering the dismissed message hides it for
  // the rest of this visit while a fresh failure still shows again. Legacy job
  // errors loaded on entry are treated as already seen, so they don't nag on
  // re-entry — a re-triggered failure is a fresh message and reappears.
  const [dismissedError, setDismissedError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  // Clicked existing highlight/note → management card at the click point.
  const [annotationCard, setAnnotationCard] = useState<{
    id: number
    anchor: { x: number; y: number }
  } | null>(null)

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

  // React Router reuses this component when navigating document→document, so
  // the drawer state must be re-read for the new id.
  useEffect(() => {
    setOutlineOpen(readOutline(documentId))
    setDismissedError(null)
  }, [documentId])

  // Persist the drawer state for this document.
  useEffect(() => {
    try {
      window.localStorage.setItem(outlineKey(documentId), outlineOpen ? '1' : '0')
    } catch {
      // Best-effort persistence.
    }
  }, [documentId, outlineOpen])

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
        const loadedJob = await api.getTranslationJob(documentId)
        setJob(loadedJob)
        // A job/parse error left over from a previous visit was already seen;
        // don't re-announce it on entry. Re-triggering translation surfaces a
        // fresh message via `error`/`job.error`, which the banner shows again.
        if (!cancelled) setDismissedError(loadedJob.error ?? detail.parse_error ?? null)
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

  // Zoom anchor: the page point sitting at the viewport's vertical middle.
  // Captured before every scale change so the layout effect can put that exact
  // point back — without this, zooming re-lays-out the pages above the current
  // one and the view silently slides up the document.
  const zoomAnchor = useRef<{ page: number; ratio: number } | null>(null)

  /** Change zoom while pinning the mid-viewport content in place. */
  const changeScale = useCallback((next: number | ((current: number) => number)) => {
    const pane = pdfPaneRef.current
    if (pane) {
      const bounds = pane.getBoundingClientRect()
      const middle = bounds.top + bounds.height / 2
      for (const element of pane.querySelectorAll('[data-testid^="pdf-page-"]')) {
        const rect = element.getBoundingClientRect()
        if (rect.height > 0 && rect.top <= middle && rect.bottom >= middle) {
          zoomAnchor.current = {
            page: Number(element.getAttribute('data-testid')?.replace('pdf-page-', '')),
            ratio: (middle - rect.top) / rect.height,
          }
          break
        }
      }
    }
    setScale(next)
  }, [])

  useLayoutEffect(() => {
    const anchor = zoomAnchor.current
    if (!anchor) return
    zoomAnchor.current = null
    const pane = pdfPaneRef.current
    const element = pane?.querySelector(`[data-testid="pdf-page-${anchor.page}"]`)
    if (!pane || !element) return
    // Page sizes already reflect the new scale (PdfPage derives them
    // synchronously), so this correction lands before the paint.
    const paneRect = pane.getBoundingClientRect()
    const rect = element.getBoundingClientRect()
    const current = rect.top + anchor.ratio * rect.height
    const target = paneRect.top + paneRect.height / 2
    pane.scrollTop += current - target
  }, [scale])

  // Ctrl/Cmd + wheel and Ctrl/Cmd +/-/0, the zoom gestures users already
  // expect from every other PDF viewer. Bound to the document rather than the
  // pane because the pane only mounts after loading finishes — an effect
  // reading the ref directly would find it null and silently never attach.
  useEffect(() => {
    function onWheel(event: WheelEvent) {
      if (!event.ctrlKey && !event.metaKey) return
      if (!pdfPaneRef.current?.contains(event.target as Node)) return
      event.preventDefault()
      changeScale((current) => (event.deltaY < 0 ? nextStep(current) : previousStep(current)))
    }

    function onKeyDown(event: KeyboardEvent) {
      if (!event.ctrlKey && !event.metaKey) return
      if (event.key === '=' || event.key === '+') {
        event.preventDefault()
        changeScale(nextStep)
      } else if (event.key === '-') {
        event.preventDefault()
        changeScale(previousStep)
      } else if (event.key === '0') {
        event.preventDefault()
        changeScale(1)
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
  }, [changeScale])

  // Reading position: save on scroll, restore on first load.
  const position = useReadingPosition({
    documentId,
    pdf,
    initialPage: document?.last_read_page ?? 1,
    onSave: (page) => {
      void api.updateDocument(documentId, { last_read_page: page }).catch(() => {})
    },
  })

  // `position` is a fresh object every render; the PdfPage render effect keys on
  // `onJumpToPage`, so depending on the object would rebuild every page's text
  // layer (and wipe the browser's text selection) on any re-render. Depend on
  // the stable callbacks instead.
  const { notifyScroll, setVisiblePage } = position

  /** Track which page sits in the middle of the viewport — that is what gets saved. */
  const handlePaneScroll = useCallback(() => {
    const pane = pdfPaneRef.current
    if (!pane) return

    notifyScroll()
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
      setVisiblePage(closest.page)
    }
  }, [notifyScroll, setVisiblePage])

  /** Scroll the requested page to the top of the PDF pane. */
  const jumpToPage = useCallback(
    (page: number) => {
      const target = Math.max(1, Math.min(Math.round(page), pdf?.numPages ?? page))
      const element = window.document.querySelector(
        `[data-testid="pdf-page-${target}"]`,
      )
      if (element) {
        element.scrollIntoView({ block: 'start' })
        notifyScroll()
        setVisiblePage(target)
      }
    },
    [pdf, notifyScroll, setVisiblePage],
  )

  const clearActiveBlock = useCallback(() => setActiveBlockId(null), [])

  const handleAnnotationSaved = useCallback((annotation: api.Annotation) => {
    setAnnotations((current) => [...current, annotation])
  }, [])

  const handleAnnotationDeleted = useCallback((annotationId: number) => {
    setAnnotations((current) => current.filter((a) => a.id !== annotationId))
  }, [])

  async function startTranslation(force = false) {
    setError(null)
    setDismissedError(null)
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
  const translateBlock = useCallback(
    async (blockId: number, force: boolean) => {
      setError(null)
      setDismissedError(null)
      try {
        const updated = await api.translateBlock(documentId, blockId, {
          engine: engine || undefined,
          force,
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

  const translateOneBlock = useCallback(
    (blockId: number) => translateBlock(blockId, false),
    [translateBlock],
  )
  const retranslateOneBlock = useCallback(
    (blockId: number) => translateBlock(blockId, true),
    [translateBlock],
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

  // Toggle semantics: each button is a plain on/off switch. Click = open if
  // closed, close if open. 对照译文 and AI 助手 share the right side, so
  // opening one closes the other. 书签 is fully independent (left side).
  const toggleOutline = useCallback(() => setOutlineOpen((v) => !v), [])
  const toggleTranslation = useCallback(
    () => setRightMode((m) => (m === 'translation' ? null : 'translation')),
    [],
  )
  const toggleAssistant = useCallback(
    () => setRightMode((m) => (m === 'assistant' ? null : 'assistant')),
    [],
  )

  const dismissError = useCallback((message: string) => setDismissedError(message), [])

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
        onClearSelection={clearActiveBlock}
        onJumpToPage={jumpToPage}
        onAnnotationClick={(annotation, anchor) =>
          setAnnotationCard({ id: annotation.id, anchor })
        }
      />
    ))
  ) : (
    <p className="page-state">PDF 加载中…</p>
  )

  const right =
    rightMode === 'assistant' ? (
      <AssistantPanel
        documentId={documentId}
        onJumpToBlock={(blockId) => jumpToBlock(blockId)}
      />
    ) : rightMode === 'translation' ? (
      <TranslationPane
        blocks={blocks}
        activeBlockId={activeBlockId}
        hoveredBlockId={hoveredBlockId}
        translating={Boolean(isTranslating)}
        onHoverBlock={setHoveredBlockId}
        onSelectBlock={jumpToBlock}
        onTranslateBlock={translateOneBlock}
        onRetranslateBlock={retranslateOneBlock}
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
        // A finished job has no gaps to fill, so "重新翻译" means redo it all.
        onStartTranslation={() => void startTranslation(job?.status === 'done')}
        onCancelTranslation={() => void cancelTranslation()}
        outlineActive={outlineOpen}
        translationActive={rightMode === 'translation'}
        assistantActive={rightMode === 'assistant'}
        onToggleOutline={toggleOutline}
        onToggleTranslation={toggleTranslation}
        onToggleAssistant={toggleAssistant}
        pageJump={pdf ? { current: position.visiblePage, total: pdf.numPages } : null}
        scale={scale}
        onJump={jumpToPage}
        onScaleChange={changeScale}
      />

      <ReaderErrorBanner
        message={error ?? job?.error ?? document.parse_error ?? null}
        dismissed={dismissedError}
        onDismiss={dismissError}
      />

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
        left={outlineOpen ? <OutlinePanel pdf={pdf} onJump={jumpToPage} /> : null}
        right={right}
        leftOpen={outlineOpen}
        rightOpen={rightMode !== null}
        onCloseLeft={() => setOutlineOpen(false)}
        onCloseRight={() => setRightMode(null)}
        pdfRef={pdfPaneRef}
        onPdfScroll={handlePaneScroll}
      />

      {selection && (
        <SelectionPopover
          selection={selection}
          documentId={documentId}
          context={selectionContext.context}
          engine={engine || undefined}
          engineLabel={engines.find((e) => e.name === engine)?.label}
          onClose={clearSelection}
          onAnnotationSaved={handleAnnotationSaved}
          onAnnotationDeleted={handleAnnotationDeleted}
        />
      )}

      {annotationCard &&
        (() => {
          const target = annotations.find((a) => a.id === annotationCard.id)
          if (!target) return null
          return (
            <AnnotationPopover
              annotation={target}
              anchor={annotationCard.anchor}
              documentId={documentId}
              onClose={() => setAnnotationCard(null)}
              onDeleted={handleAnnotationDeleted}
            />
          )
        })()}
    </div>
  )
}

const nextStep = (current: number): number =>
  Math.min(ZOOM_MAX, Math.round((current + ZOOM_STEP) * 100) / 100)

const previousStep = (current: number): number =>
  Math.max(ZOOM_MIN, Math.round((current - ZOOM_STEP) * 100) / 100)
