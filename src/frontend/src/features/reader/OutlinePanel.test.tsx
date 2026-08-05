/** Outline panel resolves PDF native bookmarks to page numbers. */

import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { OutlinePanel } from './OutlinePanel'
import type { PDFDocumentProxy } from './pdfjs'

function fakePdf(outline: unknown[] | null, pages: Record<string, number> = {}): PDFDocumentProxy {
  return {
    getOutline: () => Promise.resolve(outline as never),
    getPageIndex: vi.fn(async (ref: { toString(): string }) => pages[ref.toString()] ?? 0),
  } as unknown as PDFDocumentProxy
}

const raw = (overrides: Record<string, unknown> = {}) => ({
  title: 'Section 1',
  dest: [{ pageNumber: 5 }],
  items: [],
  ...overrides,
})

describe('OutlinePanel', () => {
  it('resolves dest.pageNumber entries', async () => {
    render(<OutlinePanel pdf={fakePdf([raw()])} onJump={vi.fn()} />)
    expect(await screen.findByText('Section 1')).toBeInTheDocument()
    expect(await screen.findByText('p.5')).toBeInTheDocument()
  })

  it('resolves named destinations via getPageIndex', async () => {
    const refKey = 'named-dest-1'
    const pages: Record<string, number> = { [refKey]: 2 }
    const ref = { toString: () => refKey }
    render(
      <OutlinePanel
        pdf={fakePdf([raw({ dest: [ref as never] })], pages)}
        onJump={vi.fn()}
      />,
    )
    expect(await screen.findByText('p.3')).toBeInTheDocument()
  })

  it('falls back to "no bookmarks" when the PDF has none', async () => {
    render(<OutlinePanel pdf={fakePdf(null)} onJump={vi.fn()} />)
    expect(await screen.findByText('该 PDF 没有书签')).toBeInTheDocument()
  })
})
