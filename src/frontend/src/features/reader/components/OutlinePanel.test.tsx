/** Outline panel resolves PDF native bookmarks to page numbers. */

import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { OutlinePanel } from './OutlinePanel'
import type { PDFDocumentProxy } from '../lib/pdfjs'

function fakePdf(
  outline: unknown[] | null,
  pages: Record<string, number> = {},
  destinations: Record<string, unknown[]> = {},
): PDFDocumentProxy {
  return {
    getOutline: () => Promise.resolve(outline as never),
    getPageIndex: vi.fn(async (ref: { toString(): string }) => {
      const key = ref?.toString() ?? ''
      return key in pages ? pages[key] : -1
    }),
    getDestination: vi.fn(async (name: string) => destinations[name] ?? null),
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

  it('resolves bare string named destinations through getDestination', async () => {
    const refKey = 'page-ref-2'
    const pages: Record<string, number> = { [refKey]: 1 }
    const destinations = { chapter1: [{ toString: () => refKey }] }
    render(
      <OutlinePanel
        pdf={fakePdf([raw({ dest: ['chapter1'] })], pages, destinations)}
        onJump={vi.fn()}
      />,
    )
    expect(await screen.findByText('p.2')).toBeInTheDocument()
  })

  it('resolves dests that are just a string', async () => {
    const refKey = 'page-ref-7'
    const pages: Record<string, number> = { [refKey]: 6 }
    const destinations = { anchor: [{ toString: () => refKey }] }
    render(
      <OutlinePanel
        pdf={fakePdf([raw({ dest: 'anchor' as never })], pages, destinations)}
        onJump={vi.fn()}
      />,
    )
    expect(await screen.findByText('p.7')).toBeInTheDocument()
  })

  it('disables the button when dest cannot be resolved', async () => {
    render(
      <OutlinePanel
        pdf={fakePdf([raw({ dest: [{ badRef: true }] })])}
        onJump={vi.fn()}
      />,
    )
    const button = await screen.findByRole('button')
    expect(button).toBeDisabled()
  })

  it('falls back to "no bookmarks" when the PDF has none', async () => {
    render(<OutlinePanel pdf={fakePdf(null)} onJump={vi.fn()} />)
    expect(await screen.findByText('该 PDF 没有书签')).toBeInTheDocument()
  })

  it('calls onJump with the resolved page when a bookmark is clicked', async () => {
    const onJump = vi.fn()
    render(<OutlinePanel pdf={fakePdf([raw()])} onJump={onJump} />)
    const button = await screen.findByRole('button')
    button.click()
    expect(onJump).toHaveBeenCalledWith(5)
  })

  it('numbers nested entries as a tree path (1, 1.1, 1.2)', async () => {
    const tree = [
      raw({ title: '第一章', items: [raw({ title: '概述' }), raw({ title: '方法' })] }),
      raw({ title: '第二章' }),
    ]
    render(<OutlinePanel pdf={fakePdf(tree)} onJump={vi.fn()} />)
    await screen.findByText('第一章')

    // Top-level entries get "1" / "2"; children of the first get "1.1" / "1.2".
    const numbers = [...document.querySelectorAll('.outline-panel__number')].map((e) => e.textContent)
    expect(numbers).toEqual(['1', '1.1', '1.2', '2'])
  })

  it('does not double-number a title that already carries a number', async () => {
    render(<OutlinePanel pdf={fakePdf([raw({ title: '1. Introduction' })])} onJump={vi.fn()} />)
    await screen.findByText('1. Introduction')
    // No generated number prefix appears alongside the existing "1.".
    expect(document.querySelector('.outline-panel__number')).toBeNull()
  })
})
