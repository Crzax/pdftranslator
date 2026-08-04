/**
 * Guards the text-layer contract that word selection depends on.
 *
 * pdf.js positions every span with `calc(var(--scale-factor) * …px)`. If that
 * variable is missing or stale, the calc() expressions resolve wrongly and the
 * invisible hit boxes drift away from the glyphs you see — text still selects,
 * but you get the words from somewhere else on the page. It is silent, so it
 * needs a test rather than a comment.
 */

import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Block } from '@/api/types'
import { PdfPage } from './PdfPage'
import type { PDFDocumentProxy } from './pdfjs'

const renderSpy = vi.fn()

vi.mock('./pdfjs', () => ({
  pdfjs: {
    // Stands in for pdf.js's TextLayer, which needs a real layout engine.
    TextLayer: class {
      constructor(readonly options: { container: HTMLElement }) {}
      render() {
        renderSpy(this.options)
        return Promise.resolve()
      }
    },
  },
  loadDocument: vi.fn(),
}))

function fakePdf(): PDFDocumentProxy {
  return {
    numPages: 1,
    getPage: () =>
      Promise.resolve({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 600 * scale,
          height: 800 * scale,
        }),
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        getTextContent: () => Promise.resolve({ items: [] }),
      }),
  } as unknown as PDFDocumentProxy
}

function block(overrides: Partial<Block> = {}): Block {
  return {
    id: 1,
    page: 1,
    index: 0,
    text: 'Attention mechanisms have become integral.',
    kind: 'paragraph',
    x0: 0.1,
    y0: 0.1,
    x1: 0.9,
    y1: 0.2,
    translation: null,
    ...overrides,
  }
}

const props = {
  pageNumber: 1,
  blocks: [block()],
  activeBlockId: null,
  hoveredBlockId: null,
  onHoverBlock: () => {},
  onSelectBlock: () => {},
}

beforeEach(() => {
  renderSpy.mockClear()
})

describe('PdfPage text layer alignment', () => {
  it('sets --scale-factor so pdf.js calc() offsets resolve', async () => {
    const { container } = render(<PdfPage pdf={fakePdf()} scale={1} {...props} />)
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())

    const layer = container.querySelector<HTMLElement>('.pdf-page__text-layer')
    expect(layer?.style.getPropertyValue('--scale-factor')).toBe('1')
  })

  it.each([0.75, 1.25, 1.5, 2])('tracks the current zoom (%s)', async (scale) => {
    const { container } = render(<PdfPage pdf={fakePdf()} scale={scale} {...props} />)
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())

    const layer = container.querySelector<HTMLElement>('.pdf-page__text-layer')
    // A stale value here misaligns selection at every zoom but the default.
    expect(layer?.style.getPropertyValue('--scale-factor')).toBe(String(scale))
  })

  it('updates --scale-factor when the zoom changes', async () => {
    const { container, rerender } = render(<PdfPage pdf={fakePdf()} scale={1} {...props} />)
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())

    renderSpy.mockClear()
    rerender(<PdfPage pdf={fakePdf()} scale={1.5} {...props} />)
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())

    const layer = container.querySelector<HTMLElement>('.pdf-page__text-layer')
    expect(layer?.style.getPropertyValue('--scale-factor')).toBe('1.5')
  })
})

describe('PdfPage layer order', () => {
  it('renders the highlight overlay before the text layer', async () => {
    // DOM order decides which layer receives the pointer: the text layer must
    // come last so native selection wins over the highlight boxes.
    const { container } = render(<PdfPage pdf={fakePdf()} scale={1} {...props} />)
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())

    const stack = container.querySelector('.pdf-page__stack')!
    const classes = [...stack.children].map((child) => child.className)
    expect(classes.findIndex((c) => c.includes('overlay'))).toBeLessThan(
      classes.findIndex((c) => c.includes('text-layer')),
    )
  })

  it('renders one highlight box per block, carrying its state', async () => {
    const { container } = render(
      <PdfPage
        pdf={fakePdf()}
        scale={1}
        {...props}
        blocks={[block({ id: 1 }), block({ id: 2 })]}
        hoveredBlockId={2}
      />,
    )
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())

    expect(container.querySelectorAll('.block-box')).toHaveLength(2)
    expect(container.querySelector('[data-testid="block-box-1"]')).toHaveAttribute(
      'data-state',
      'idle',
    )
    expect(container.querySelector('[data-testid="block-box-2"]')).toHaveAttribute(
      'data-state',
      'hovered',
    )
  })

  it('gives the highlight boxes no pointer handlers of their own', async () => {
    // Boxes that captured pointer events are what broke selection before.
    const onSelectBlock = vi.fn()
    const { container } = render(
      <PdfPage pdf={fakePdf()} scale={1} {...props} onSelectBlock={onSelectBlock} />,
    )
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())

    const box = container.querySelector('[data-testid="block-box-1"]')!
    expect(box.tagName).toBe('DIV') // not a <button>
    expect(box.hasAttribute('onclick')).toBe(false)
  })
})
