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
import type { Box } from '../lib/selectionRects'

/** Slim shape the page overlay needs. Keeps the render loop off the API client. */
export interface AnnotationRect {
  id: number
  kind: 'highlight' | 'note'
  color: string
  x0: number
  y0: number
  x1: number
  y1: number
  /** Per-line boxes; absent/empty for old highlights, which fall back to x0..y1. */
  rects?: Box[]
  text: string
  note: string
}

/** The boxes to paint for an annotation. */
const boxesOf = (a: AnnotationRect): Box[] =>
  a.rects?.length ? a.rects : [[a.x0, a.y0, a.x1, a.y1]]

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
  /** Called when the user clicks empty page area, so the active highlight can clear. */
  onClearSelection: () => void
  /** Called when the user clicks an internal link (PDF goto). */
  onJumpToPage: (page: number) => void
  /** Called when the user clicks an existing highlight/note on the page. */
  onAnnotationClick?: (annotation: AnnotationRect, anchor: { x: number; y: number }) => void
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
  onClearSelection,
  onJumpToPage,
  onAnnotationClick,
}: PdfPageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textLayerRef = useRef<HTMLDivElement>(null)
  const annotationLayerRef = useRef<HTMLDivElement>(null)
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
    const annotationLayer = annotationLayerRef.current

    if (!near) {
      // Freeing the backing store is the whole point: a zero-sized canvas costs
      // nothing, and the text layer is rebuilt along with the bitmap.
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
      textLayer?.replaceChildren()
      annotationLayer?.replaceChildren()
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

        // Link annotations (both internal "goto" jumps and external URLs) are
        // rendered by pdf.js's AnnotationLayer, not the TextLayer. Without them
        // every hyperlink in the PDF is silently missing. We keep only links so
        // the layer stays a clickable overlay rather than a full annotation form.
        //
        // The bundled types trail the runtime API (the ctor takes div/page/viewport
        // and render() takes { annotations, linkService }), so a narrow cast is
        // needed here.
        if (annotationLayer) {
          annotationLayer.replaceChildren()
          // pdf.js sizes the annotation layer with `calc(var(--scale-factor) * …px)`,
          // so it needs the same variable as the text layer to lay out correctly.
          annotationLayer.style.setProperty('--scale-factor', String(scale))
          try {
            if (typeof page.getAnnotations === 'function') {
              const annotations = (await page.getAnnotations()).filter(
                (a) => a.annotationType === LINK_ANNOTATION_TYPE,
              )
              if (cancelled) return
              if (annotations.length > 0) {
                const layer = new pdfjs.AnnotationLayer({
                  div: annotationLayer,
                  page,
                  viewport,
                } as never)
                await layer.render({
                  annotations,
                  linkService: buildLinkService(pdf, onJumpToPage),
                } as never)
              }
            }
          } catch (cause) {
            // Link rendering is an enhancement; a failure here must not break the
            // already-drawn page or the selectable text layer.
            console.warn('PDF 链接层渲染失败', cause)
          }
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
  }, [near, pdf, pageNumber, scale, onJumpToPage])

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
        .find((a) =>
          boxesOf(a).some(([x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1),
        )
      if (hit) {
        onAnnotationClick?.(hit, { x: event.clientX, y: event.clientY })
        return
      }
    }
    const block = blockAt(event)
    if (block) {
      onSelectBlock(block.id)
    } else {
      // A click on empty page space drops the active highlight, so the yellow
      // selection does not linger after the user moves on.
      onClearSelection()
    }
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
          {annotations.flatMap((a) =>
            boxesOf(a).map(([x0, y0, x1, y1], i) => (
              <div
                key={`${a.id}-${i}`}
                className={`annotation annotation--${a.kind} annotation--${a.color}`}
                style={{
                  left: `${x0 * 100}%`,
                  top: `${y0 * 100}%`,
                  width: `${(x1 - x0) * 100}%`,
                  height: `${(y1 - y0) * 100}%`,
                }}
                data-testid={`annotation-${a.id}`}
                title={a.note || a.text}
              />
            )),
          )}
        </div>
        <div
          ref={textLayerRef}
          className="pdf-page__text-layer textLayer"
          onMouseMove={handlePointerMove}
          onMouseLeave={() => onHoverBlock(null)}
          onClick={handleClick}
        />
        {/* Link annotations sit above the text layer so their anchors are
            clickable; the layer itself is pointer-transparent except on the
            anchors, so word selection and paragraph clicks below keep working. */}
        <div ref={annotationLayerRef} className="pdf-page__annotations" />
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

// `AnnotationType.LINK`. pdf.js exposes it as a runtime enum; pinning the number
// here keeps the link-only filter independent of that import.
const LINK_ANNOTATION_TYPE = 2

/**
 * Minimal pdf.js linkService for the annotation layer.
 *
 * `AnnotationLayer.render` asks the linkService to wire up each anchor: external
 * URLs get a real `href` that opens in a new tab, internal "goto" destinations
 * resolve to a page number and are routed through the reader's own page jump.
 * pdf.js's full `PDFLinkService` needs a `pdfViewer` to drive, so a small
 * implementation that only cares about links is a better fit here.
 */
function buildLinkService(pdf: PDFDocumentProxy, onJumpToPage: (page: number) => void) {
  return {
    addLinkAttributes(link: HTMLAnchorElement, url: string, newWindow = false) {
      link.href = url
      link.title = url
      // External links must leave the reader, never be swallowed by it.
      link.target = newWindow ? '_blank' : '_blank'
      link.rel = 'noopener noreferrer'
    },
    getDestinationHash(dest: unknown) {
      return typeof dest === 'string' ? `#nameddest=${encodeURIComponent(dest)}` : '#'
    },
    getAnchorUrl(anchor: string) {
      return anchor
    },
    async goToDestination(dest: unknown) {
      const page = await resolveDestinationPage(pdf, dest)
      if (page > 0) onJumpToPage(page)
    },
    // Actions we do not surface in the reader; a no-op keeps the layer happy.
    executeNamedAction() {},
    executeSetOCGState() {},
    eventBus: undefined,
  }
}

/** Resolve a pdf.js destination (named or explicit) to a 1-based page number. */
async function resolveDestinationPage(
  pdf: PDFDocumentProxy,
  dest: unknown,
): Promise<number> {
  try {
    let explicit = dest
    if (typeof dest === 'string') {
      explicit = await pdf.getDestination(dest)
    }
    if (!Array.isArray(explicit)) return 0
    const ref = explicit[0]
    if (ref && typeof ref === 'object') {
      const index = await pdf.getPageIndex(ref)
      return Number(index) + 1
    }
    if (Number.isInteger(ref)) return (ref as number) + 1
    return 0
  } catch {
    return 0
  }
}
