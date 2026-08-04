/**
 * One rendered PDF page: canvas, selectable text layer, and block overlay.
 *
 * Three stacked layers, bottom to top:
 *   1. `<canvas>`  — the rasterised page.
 *   2. text layer  — pdf.js's invisible positioned spans, so the browser's own
 *                    selection works and users can highlight words.
 *   3. overlay     — one absolutely-positioned box per paragraph, driving
 *                    hover/active highlighting in sync with the right pane.
 *
 * The overlay sits above the text layer but is pointer-transparent except for
 * hover tracking, so selecting text still works.
 */

import { useEffect, useRef, useState } from 'react'

import type { Block } from '@/api/types'
import { toOverlay } from './alignment'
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

  return (
    <div className="pdf-page" data-testid={`pdf-page-${pageNumber}`}>
      <div
        className="pdf-page__stack"
        style={{ width: size.width || undefined, height: size.height || undefined }}
      >
        <canvas ref={canvasRef} className="pdf-page__canvas" />
        <div ref={textLayerRef} className="pdf-page__text-layer textLayer" />
        <div className="pdf-page__overlay" onMouseLeave={() => onHoverBlock(null)}>
          {blocks.map((block) => {
            const { style } = toOverlay(block)
            const state =
              block.id === activeBlockId
                ? 'active'
                : block.id === hoveredBlockId
                  ? 'hovered'
                  : 'idle'
            return (
              <button
                type="button"
                key={block.id}
                className={`block-box block-box--${state} block-box--${block.kind}`}
                style={style}
                data-testid={`block-box-${block.id}`}
                data-state={state}
                aria-label={`第 ${block.page} 页第 ${block.index + 1} 段`}
                onMouseEnter={() => onHoverBlock(block.id)}
                onFocus={() => onHoverBlock(block.id)}
                onClick={() => onSelectBlock(block.id)}
              />
            )
          })}
        </div>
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
