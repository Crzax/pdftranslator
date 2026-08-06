/**
 * One rendered PDF page: canvas, paragraph highlights, and a selectable text layer.
 *
 * Three stacked layers, bottom to top:
 *   1. `<canvas>`  — the rasterised page.
 *   2. overlay     — one box per paragraph, painting hover/active highlights in
 *                    sync with the right pane. Purely decorative and fully
 *                    click-through.
 *   3. text layer  — pdf.js's invisible positioned spans. Topmost so the
 *                    browser's native text selection always wins, which is what
 *                    makes look-up-a-word work.
 *
 * The overlay used to sit on top and capture pointer events on each box; that
 * made selecting text nearly impossible, so hover and clicks are now resolved
 * from the text layer's pointer position via `blockAtPoint`.
 *
 * Rendering is lazy. A page only rasterises once it nears the viewport, and its
 * bitmap is released when it moves far away: at HiDPI a 16-page document needs
 * ~470 MB of canvas at 200% zoom, which exceeds the browser's budget. It then
 * silently evicts bitmaps and the pages turn into black rectangles.
 */

import { useEffect, useRef, useState } from 'react'

import type { Block } from '@/api/types'
import { blockAtPoint, toOverlay } from '../lib/alignment'
import type { PDFDocumentProxy } from '../lib/pdfjs'
import { pdfjs } from '../lib/pdfjs'

/** Slim shape the page overlay needs. Keeps the render loop off the API client. */
export interface AnnotationRect {
  id: number
  kind: 'highlight' | 'note'
  color: string
  x0: number
  y0: number
  x1: number
  y1: number
  text: string
  note: string
}

interface PdfPageProps {
  pdf: PDFDocumentProxy
  pageNumber: number
  scale: number
  blocks: Block[]
  activeBlockId: number | null
  hoveredBlockId: number | null
  annotations: AnnotationRect[]
  onHoverBlock: (blockId: number | null) => void
  onSelectBlock: (blockId: number) => void
  /** Called when the user clicks an internal link (PDF goto). */
  onJumpToPage: (page: number) => void
  /** Called when the user clicks an existing highlight/note on the page. */
  onAnnotationClick?: (annotation: AnnotationRect, anchor: { x: number; y: number }) => void
}

export interface AnnotationRect {
  id: number
  kind: 'highlight' | 'note'
  color: string
  x0: number
  y0: number
  x1: number
  y1: number
  text: string
  note: string
}

// Start rasterising a page while it is still ~2.5 viewports away so scrolling
// into it is seamless; any further and the bitmap is likely to have been
// released by the time it arrives. The exact value is a memory/feel trade-off.
const RENDER_MARGIN = '250% 0px'
// Release a bitmap once it is this much further away, leaving a hysteresis band
// so a page sitting near the boundary does not thrash between the two states.
const RELEASE_MARGIN = '400% 0px'
// Cap the backing-store resolution. Beyond ~2x the extra pixels are invisible
// but the memory cost is quadratic.
const MAX_PIXEL_RATIO = 2

export function PdfPage({
  pdf,
  pageNumber,
  scale,
  blocks,
  activeBlockId,
  hoveredBlockId,
  annotations,
  onHoverBlock,
  onSelectBlock,
  onJumpToPage,
  onAnnotationClick,
}: PdfPageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textLayerRef = useRef<HTMLDivElement>(null)
  const stackRef = useRef<HTMLDivElement>(null)
  // Scale-1 page size, measured once. The rendered size derives from it
  // synchronously (`base * scale`), so a zoom change resizes every page in the
  // same render pass — that atomicity is what the zoom-anchor restore in
  // ReaderPage relies on. (pdf.js viewports scale linearly.)
  const [baseSize, setBaseSize] = useState<{ width: number; height: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Whether this page is close enough to the viewport to be worth rasterising.
  const [near, setNear] = useState(false)

  // Reserve the page's footprint before it renders, so the scroll height is
  // stable and lazily-rendered pages do not make the document jump.
  useEffect(() => {
    let cancelled = false
    void pdf.getPage(pageNumber).then((page) => {
      if (cancelled) return
      const viewport = page.getViewport({ scale: 1 })
      setBaseSize({ width: viewport.width, height: viewport.height })
    })
    return () => {
      cancelled = true
    }
  }, [pdf, pageNumber])

  const size = baseSize
    ? { width: baseSize.width * scale, height: baseSize.height * scale }
    : { width: 0, height: 0 }

  /** Internal link clicks in the PDF text layer (PDF "goto" links). */
  useEffect(() => {
    const layer = textLayerRef.current
    if (!layer) return
    function onClick(event: MouseEvent) {
      const target = event.target as HTMLElement | null
      const anchor = target?.closest('a') as HTMLAnchorElement | null
      if (!anchor) return
      // pdf.js's text layer renders internal links as <a href="#"> with a click
      // handler that would otherwise trigger a page reload or open in a new tab.
      event.preventDefault()
      event.stopPropagation()
      const page = Number(anchor.dataset.pageNumber ?? anchor.getAttribute('data-page-number'))
      if (Number.isFinite(page) && page > 0) {
        onJumpToPage(page)
        return
      }
      // Named destination fallback: read the pdf.js #destination=... hash.
      const href = anchor.getAttribute('href') ?? ''
      const match = href.match(/page=(\d+)/)
      if (match) {
        const page = Number(match[1])
        if (Number.isFinite(page) && page > 0) onJumpToPage(page)
      }
    }
    layer.addEventListener('click', onClick)
    return () => {
      layer.removeEventListener('click', onClick)
    }
  }, [pdf, onJumpToPage, pageNumber])

  useEffect(() => {
    const stack = stackRef.current
    if (!stack) return

    const enter = new IntersectionObserver(
      ([entry]) => entry?.isIntersecting && setNear(true),
      { rootMargin: RENDER_MARGIN },
    )
    const leave = new IntersectionObserver(
      ([entry]) => entry && !entry.isIntersecting && setNear(false),
      { rootMargin: RELEASE_MARGIN },
    )
    enter.observe(stack)
    leave.observe(stack)
    return () => {
      enter.disconnect()
      leave.disconnect()
    }
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    const textLayer = textLayerRef.current

    if (!near) {
      // Freeing the backing store is the whole point: a zero-sized canvas costs
      // nothing, and the text layer is rebuilt along with the bitmap.
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
      textLayer?.replaceChildren()
      return
    }

    let cancelled = false
    // Render tasks must be cancelled on unmount or pdf.js warns and leaks.
    let renderTask: { cancel: () => void } | null = null

    async function render() {
      try {
        const page = await pdf.getPage(pageNumber)
        if (cancelled) return

        const viewport = page.getViewport({ scale })
        const context = canvas?.getContext('2d')
        if (!canvas || !context) return

        // Render at device resolution so text stays crisp on HiDPI screens,
        // capped so a zoomed-in page does not exhaust the canvas budget.
        const ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO)
        canvas.width = Math.floor(viewport.width * ratio)
        canvas.height = Math.floor(viewport.height * ratio)
        canvas.style.width = `${viewport.width}px`
        canvas.style.height = `${viewport.height}px`

        const task = page.render({
          canvasContext: context,
          viewport,
          transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
        })
        renderTask = task
        await task.promise
        if (cancelled) return

        if (textLayer) {
          textLayer.replaceChildren()
          // pdf.js positions every span with calc(var(--scale-factor) * …px).
          // Without this variable those calc() expressions are invalid, so all
          // spans collapse toward the origin: text is still selectable, but the
          // hit boxes no longer match the glyphs, and a selection resolves to
          // whatever words happen to sit at the shifted position.
          textLayer.style.setProperty('--scale-factor', String(scale))
          const textContent = await page.getTextContent()
          if (cancelled) return
          await new pdfjs.TextLayer({
            textContentSource: textContent,
            container: textLayer,
            viewport,
          }).render()
        }
        setError(null)
      } catch (cause) {
        // A cancelled render is expected during fast scrolling, not an error.
        if (!cancelled && !isCancellation(cause)) {
          setError(cause instanceof Error ? cause.message : '页面渲染失败')
        }
      }
    }

    void render()
    return () => {
      cancelled = true
      renderTask?.cancel()
    }
  }, [near, pdf, pageNumber, scale])

  /** Map a pointer position onto a paragraph, in normalised page coordinates. */
  const blockAt = (event: React.MouseEvent<HTMLDivElement>): Block | null => {
    const bounds = event.currentTarget.getBoundingClientRect()
    if (!bounds.width || !bounds.height) return null
    return blockAtPoint(
      blocks,
      (event.clientX - bounds.left) / bounds.width,
      (event.clientY - bounds.top) / bounds.height,
    )
  }

  const handlePointerMove = (event: React.MouseEvent<HTMLDivElement>) => {
    onHoverBlock(blockAt(event)?.id ?? null)
  }

  const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    // A click that ends a text selection is the user picking words, not a
    // paragraph — leave the popover alone in that case.
    if (window.getSelection()?.toString().trim()) return
    const bounds = event.currentTarget.getBoundingClientRect()
    if (bounds.width && bounds.height) {
      const x = (event.clientX - bounds.left) / bounds.width
      const y = (event.clientY - bounds.top) / bounds.height
      // Highlights sit above paragraphs: if the click lands on one, the user
      // wants to manage it (取消高亮), not select the paragraph underneath.
      // Later annotations paint on top, so test them first.
      const hit = [...annotations]
        .reverse()
        .find((a) => x >= a.x0 && x <= a.x1 && y >= a.y0 && y <= a.y1)
      if (hit) {
        onAnnotationClick?.(hit, { x: event.clientX, y: event.clientY })
        return
      }
    }
    const block = blockAt(event)
    if (block) onSelectBlock(block.id)
  }

  return (
    <div className="pdf-page" data-testid={`pdf-page-${pageNumber}`}>
      <div
        className="pdf-page__stack"
        ref={stackRef}
        data-rendered={near}
        style={{ width: size.width || undefined, height: size.height || undefined }}
      >
        <canvas ref={canvasRef} className="pdf-page__canvas" />
        {/* The overlay sits UNDER the text layer so it only paints highlights;
            text selection belongs to the layer above it. Hover is tracked from
            the text layer's pointer position instead of on the boxes, because
            boxes that swallowed pointer events made selecting words impossible. */}
        <div className="pdf-page__overlay">
          {blocks.map((block) => {
            const { style } = toOverlay(block)
            const state =
              block.id === activeBlockId
                ? 'active'
                : block.id === hoveredBlockId
                  ? 'hovered'
                  : 'idle'
            return (
              <div
                key={block.id}
                className={`block-box block-box--${state} block-box--${block.kind}`}
                style={style}
                data-testid={`block-box-${block.id}`}
                data-state={state}
              />
            )
          })}
          {annotations.map((a) => (
            <div
              key={a.id}
              className={`annotation annotation--${a.kind} annotation--${a.color}`}
              style={{
                left: `${a.x0 * 100}%`,
                top: `${a.y0 * 100}%`,
                width: `${(a.x1 - a.x0) * 100}%`,
                height: `${(a.y1 - a.y0) * 100}%`,
              }}
              data-testid={`annotation-${a.id}`}
              title={a.note || a.text}
            />
          ))}
        </div>
        <div
          ref={textLayerRef}
          className="pdf-page__text-layer textLayer"
          onMouseMove={handlePointerMove}
          onMouseLeave={() => onHoverBlock(null)}
          onClick={handleClick}
        />
      </div>
      <div className="pdf-page__label">第 {pageNumber} 页</div>
      {error && <p className="pdf-page__error">{error}</p>}
    </div>
  )
}

function isCancellation(cause: unknown): boolean {
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'name' in cause &&
    cause.name === 'RenderingCancelledException'
  )
}
