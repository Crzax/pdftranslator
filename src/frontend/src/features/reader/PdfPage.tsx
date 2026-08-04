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
 */

import { useEffect, useRef, useState } from 'react'

import type { Block } from '@/api/types'
import { blockAtPoint, toOverlay } from './alignment'
import type { PDFDocumentProxy } from './pdfjs'
import { pdfjs } from './pdfjs'

interface PdfPageProps {
  pdf: PDFDocumentProxy
  pageNumber: number
  scale: number
  blocks: Block[]
  activeBlockId: number | null
  hoveredBlockId: number | null
  onHoverBlock: (blockId: number | null) => void
  onSelectBlock: (blockId: number) => void
}

export function PdfPage({
  pdf,
  pageNumber,
  scale,
  blocks,
  activeBlockId,
  hoveredBlockId,
  onHoverBlock,
  onSelectBlock,
}: PdfPageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textLayerRef = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    // Render tasks must be cancelled on unmount or pdf.js warns and leaks.
    let renderTask: { cancel: () => void } | null = null

    async function render() {
      try {
        const page = await pdf.getPage(pageNumber)
        if (cancelled) return

        const viewport = page.getViewport({ scale })
        const canvas = canvasRef.current
        const context = canvas?.getContext('2d')
        if (!canvas || !context) return

        // Render at device resolution so text stays crisp on HiDPI screens.
        const ratio = window.devicePixelRatio || 1
        canvas.width = Math.floor(viewport.width * ratio)
        canvas.height = Math.floor(viewport.height * ratio)
        canvas.style.width = `${viewport.width}px`
        canvas.style.height = `${viewport.height}px`
        setSize({ width: viewport.width, height: viewport.height })

        const task = page.render({
          canvasContext: context,
          viewport,
          transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
        })
        renderTask = task
        await task.promise
        if (cancelled) return

        const textLayer = textLayerRef.current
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
  }, [pdf, pageNumber, scale])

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
    const block = blockAt(event)
    if (block) onSelectBlock(block.id)
  }

  return (
    <div className="pdf-page" data-testid={`pdf-page-${pageNumber}`}>
      <div
        className="pdf-page__stack"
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
