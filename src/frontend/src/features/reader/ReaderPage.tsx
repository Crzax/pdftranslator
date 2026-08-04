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
import { PdfPage } from './PdfPage'
import type { PDFDocumentProxy } from './pdfjs'
import { loadDocument } from './pdfjs'
import { SelectionPopover } from './SelectionPopover'
import { TranslationPane } from './TranslationPane'
import { useTextSelection } from './useTextSelection'

const JOB_POLL_MS = 1200
const ZOOM_STEPS = [0.75, 1, 1.25, 1.5, 2]
type SidePanel = 'translation' | 'assistant'

export function ReaderPage() {
  const { id } = useParams<{ id: string }>()
  const documentId = Number(id)

  const [document, setDocument] = useState<DocumentDetail | null>(null)
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [blocks, setBlocks] = useState<Block[]>([])
  const [job, setJob] = useState<TranslateJob | null>(null)
  const [engines, setEngines] = useState<Engine[]>([])
  const [engine, setEngine] = useState<string>('')
  const [scale, setScale] = useState(1)
  const [panel, setPanel] = useState<SidePanel>('translation')
  const [hoveredBlockId, setHoveredBlockId] = useState<number | null>(null)
  const [activeBlockId, setActiveBlockId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const pdfPaneRef = useRef<HTMLDivElement>(null)
  const [selection, clearSelection] = useTextSelection(pdfPaneRef)

  const pages = useMemo(() => groupByPage(blocks), [blocks])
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

  // Remember reading position so the library can offer "continue reading".
  useEffect(() => {
    if (!document) return
    const page = activeBlockId
      ? blocks.find((b) => b.id === activeBlockId)?.page ?? document.last_read_page
      : document.last_read_page
    const timer = window.setTimeout(() => {
      void api.updateDocument(documentId, { last_read_page: page }).catch(() => {})
    }, 1000)
    return () => window.clearTimeout(timer)
  }, [activeBlockId, blocks, document, documentId])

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

        <div className="reader__controls">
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

          <div className="reader__zoom" title="Ctrl/⌘ + 滚轮，或 Ctrl/⌘ 加 +/-/0">
            <button
              type="button"
              aria-label="缩小"
              onClick={() => setScale((s) => previousStep(s))}
            >
              −
            </button>
            <button
              type="button"
              className="reader__zoom-value"
              aria-label="重置缩放"
              onClick={() => setScale(1)}
            >
              {Math.round(scale * 100)}%
            </button>
            <button type="button" aria-label="放大" onClick={() => setScale((s) => nextStep(s))}>
              ＋
            </button>
          </div>

          <div className="reader__tabs">
            <button
              type="button"
              className={panel === 'translation' ? 'active' : ''}
              onClick={() => setPanel('translation')}
            >
              对照译文
            </button>
            <button
              type="button"
              className={panel === 'assistant' ? 'active' : ''}
              onClick={() => setPanel('assistant')}
            >
              AI 助手
            </button>
          </div>
        </div>
      </header>

      {(error || job?.error || document.parse_error) && (
        <p className="reader__banner error" role="alert">
          {error ?? job?.error ?? document.parse_error}
        </p>
      )}

      <div className="reader__body">
        <div className="reader__pdf" ref={pdfPaneRef}>
          {pdf ? (
            Array.from({ length: pdf.numPages }, (_, index) => index + 1).map((pageNumber) => (
              <PdfPage
                key={pageNumber}
                pdf={pdf}
                pageNumber={pageNumber}
                scale={scale}
                blocks={pages.get(pageNumber) ?? []}
                activeBlockId={activeBlockId}
                hoveredBlockId={hoveredBlockId}
                onHoverBlock={setHoveredBlockId}
                onSelectBlock={setActiveBlockId}
              />
            ))
          ) : (
            <p className="page-state">PDF 加载中…</p>
          )}
        </div>

        <aside className="reader__side">
          {panel === 'translation' ? (
            <TranslationPane
              blocks={blocks}
              activeBlockId={activeBlockId}
              hoveredBlockId={hoveredBlockId}
              translating={Boolean(isTranslating)}
              onHoverBlock={setHoveredBlockId}
              onSelectBlock={jumpToBlock}
              onTranslateBlock={translateOneBlock}
            />
          ) : (
            <AssistantPanel documentId={documentId} onJumpToBlock={(blockId) => jumpToBlock(blockId)} />
          )}
        </aside>
      </div>

      {selection && (
        <SelectionPopover
          selection={selection}
          documentId={documentId}
          context={selectionContext.context}
          page={selectionContext.page}
          engine={engine || undefined}
          onClose={clearSelection}
        />
      )}
    </div>
  )
}

const nextStep = (current: number): number =>
  ZOOM_STEPS.find((step) => step > current) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]!

const previousStep = (current: number): number =>
  [...ZOOM_STEPS].reverse().find((step) => step < current) ?? ZOOM_STEPS[0]!
