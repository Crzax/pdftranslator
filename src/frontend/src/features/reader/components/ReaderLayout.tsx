/**
 * The reader's body: an optional left drawer, the PDF pane, and an optional
 * right drawer.
 *
 * Sizing model
 * ============
 *   - When the left drawer is open, it takes `leftSize` percent of the width.
 *   - When the right drawer is open, it takes `rightSize` percent of the width.
 *   - The PDF pane takes whatever is left.
 *   - Two vertical splitters (one for each side) let the user drag either
 *     edge in. The splitters are always present when their drawer is open,
 *     so the size can be adjusted without a reload.
 *
 * The layout is hidden behind a single component so ReaderPage only feeds it
 * refs and event handlers — keeping the parent small enough to read.
 */

import { useRef, type ReactNode } from 'react'

import { useSplitter } from '../hooks/useSplitter'

interface ReaderLayoutProps {
  /** PDF pane — what gets scrolled and where text is selected. */
  pdf: ReactNode
  /** Left-side content (outline / bookmark panel). */
  left?: ReactNode
  /** Right-side content (translation or AI assistant). */
  right?: ReactNode
  /** Whether each side is open. Both can be open simultaneously. */
  leftOpen: boolean
  rightOpen: boolean
  onCloseLeft: () => void
  onCloseRight: () => void
  /** PDF pane ref + scroll handler from the parent. */
  pdfRef: React.RefObject<HTMLDivElement>
  onPdfScroll: () => void
}

const MIN_SIDE = 15
// A drawer can take almost the whole row; `MIN_PDF` is what keeps the PDF
// visible. Capping at 50% made the PDF feel stuck at half the width.
const MAX_SIDE = 85
// A hard floor for the PDF pane: the splitter is useless below this.
const MIN_PDF = 10

export function ReaderLayout({
  pdf,
  left,
  right,
  leftOpen,
  rightOpen,
  onCloseLeft,
  onCloseRight,
  pdfRef,
  onPdfScroll,
}: ReaderLayoutProps) {
  // Both splitters measure against the body row: its width stays constant
  // during a drag, so the pointer→percent mapping is linear. Measuring against
  // the drawer itself would shift the denominator as the drawer resizes, which
  // is exactly the jitter the user feels as "无法正确拖动".
  const bodyRef = useRef<HTMLDivElement>(null)
  const leftSplit = useSplitter({
    storageKey: 'pdft:reader-left-split',
    initial: 22,
    min: MIN_SIDE,
    max: MAX_SIDE,
    measureRef: bodyRef,
  })
  const rightSplit = useSplitter({
    storageKey: 'pdft:reader-right-split',
    initial: 34,
    min: MIN_SIDE,
    max: MAX_SIDE,
    measureRef: bodyRef,
    // The right drawer grows leftward: pointer at the body's right edge = 100%.
    invert: true,
  })

  // PDF is whatever the two sides leave. If the user dragged both sides over
  // 100% together, scale them down proportionally so the PDF stays visible.
  const solo = !leftOpen && !rightOpen
  const leftPercent = leftOpen ? leftSplit.percent : 0
  const rightPercent = rightOpen ? rightSplit.percent : 0
  const scale = 100 / Math.max(100, leftPercent + rightPercent)
  const leftWidth = leftOpen ? `${leftPercent * scale}%` : undefined
  const rightWidth = rightOpen ? `${rightPercent * scale}%` : undefined
  const pdfWidth = solo
    ? undefined
    : `${Math.max(MIN_PDF, (100 - leftPercent - rightPercent) * scale)}%`

  const layoutClass = [
    'reader__body',
    leftSplit.dragging || rightSplit.dragging ? 'reader__body--dragging' : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className={layoutClass} ref={bodyRef}>
      {leftOpen && (
        <aside
          className="reader__drawer reader__drawer--left"
          aria-label="左侧侧栏"
          style={{ width: leftWidth, flexBasis: leftWidth }}
        >
          <button
            type="button"
            className="reader__drawer-close"
            onClick={onCloseLeft}
            aria-label="关闭侧栏"
          >
            ×
          </button>
          {left}
        </aside>
      )}

      {leftOpen && (
        <div
          className="splitter splitter--vertical"
          title="拖动调整左侧栏宽度，双击复位"
          aria-label="调整左侧栏与 PDF 的宽度比例"
          {...leftSplit.handleProps}
        />
      )}

      {/* When solo the pane must fill the row (`--solo`), otherwise
          `flex: 0 0 auto` shrinks it to the page width and the page hugs the
          left edge instead of centering. */}
      <div
        className={solo ? 'reader__pdf reader__pdf--solo' : 'reader__pdf'}
        ref={pdfRef}
        onScroll={onPdfScroll}
        style={pdfWidth ? { width: pdfWidth, flexBasis: pdfWidth } : undefined}
      >
        {pdf}
      </div>

      {rightOpen && (
        <div
          className="splitter splitter--vertical"
          title="拖动调整右侧栏宽度，双击复位"
          aria-label="调整 PDF 与右侧栏的宽度比例"
          {...rightSplit.handleProps}
        />
      )}

      {rightOpen && (
        <aside
          className="reader__drawer reader__drawer--right"
          aria-label="右侧侧栏"
          style={{ width: rightWidth, flexBasis: rightWidth }}
        >
          <button
            type="button"
            className="reader__drawer-close"
            onClick={onCloseRight}
            aria-label="关闭侧栏"
          >
            ×
          </button>
          {right}
        </aside>
      )}
    </div>
  )
}
