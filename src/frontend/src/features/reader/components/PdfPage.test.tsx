/**
 * Guards the text-layer contract that word selection depends on.
 *
 * pdf.js positions every span with `calc(var(--scale-factor) * …px)`. If that
 * variable is missing or stale, the calc() expressions resolve wrongly and the
 * invisible hit boxes drift away from the glyphs you see — text still selects,
 * but you get the words from somewhere else on the page. It is silent, so it
 * needs a test rather than a comment.
 */

import { fireEvent, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Block } from '@/api/types'
import { PdfPage } from './PdfPage'
import type { PDFDocumentProxy } from '../lib/pdfjs'

interface AnnotationRenderParams {
  annotations: { id: string; annotationType: number }[]
  linkService: {
    addLinkAttributes: (link: HTMLAnchorElement, url: string, newWindow?: boolean) => void
    goToDestination: (dest: unknown) => Promise<void>
  }
}

const renderSpy = vi.fn()
const annotationRenderSpy = vi.fn<(div: HTMLElement, params: AnnotationRenderParams) => void>()

vi.mock('../lib/pdfjs', () => ({
  pdfjs: {
    // Stands in for pdf.js's TextLayer, which needs a real layout engine.
    TextLayer: class {
      constructor(readonly options: { container: HTMLElement }) {}
      render() {
        renderSpy(this.options)
        return Promise.resolve()
      }
    },
    // Stands in for the AnnotationLayer, which paints link anchors.
    AnnotationLayer: class {
      constructor(readonly options: { div: HTMLElement }) {}
      render(params: AnnotationRenderParams) {
        annotationRenderSpy(this.options.div, params)
        return Promise.resolve()
      }
    },
  },
  loadDocument: vi.fn(),
}))

function fakePdf(links: unknown[] = []): PDFDocumentProxy {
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
        getAnnotations: () => Promise.resolve(links),
      }),
    getDestination: () => Promise.resolve(null),
    getPageIndex: () => Promise.resolve(0),
  } as unknown as PDFDocumentProxy
}

// Two realistic link annotations: one external URL, one internal "goto" jump.
function externalLink() {
  return {
    id: 'url-1',
    annotationType: 2, // LINK
    url: 'https://example.com/doc',
    newWindow: false,
    rect: [100, 100, 200, 120],
    subtype: 'Link',
  }
}

function internalLink() {
  return {
    id: 'dest-1',
    annotationType: 2, // LINK
    dest: [{ num: 2, gen: 0 }, 'FitH', null, 0],
    rect: [100, 130, 200, 150],
    subtype: 'Link',
  }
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
  annotations: [],
  onHoverBlock: () => {},
  onSelectBlock: () => {},
  onClearSelection: () => {},
  onJumpToPage: () => {},
}

beforeEach(() => {
  renderSpy.mockClear()
  annotationRenderSpy.mockClear()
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

  it('does not rebuild the text layer on an unrelated re-render', async () => {
    // Rebuilding the text layer wipes the browser's live selection (the spans
    // the range is anchored to are replaced), so an active-block change must
    // not re-trigger pdf.js's TextLayer render.
    const pdf = fakePdf()
    const { container, rerender } = render(
      <PdfPage pdf={pdf} scale={1} {...props} activeBlockId={null} />,
    )
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())
    renderSpy.mockClear()

    rerender(<PdfPage pdf={pdf} scale={1} {...props} activeBlockId={1} />)
    await waitFor(() =>
      expect(container.querySelector('[data-testid="block-box-1"]')).toHaveAttribute(
        'data-state',
        'active',
      ),
    )
    expect(renderSpy).not.toHaveBeenCalled()
  })
})

describe('PdfPage lazy rendering', () => {
  it('caps the backing store at 2x, whatever the device ratio', async () => {
    // At HiDPI a 16-page document needs ~470 MB of canvas at 200% zoom, past
    // the browser's budget — it then evicts bitmaps and pages turn black.
    const original = window.devicePixelRatio
    Object.defineProperty(window, 'devicePixelRatio', { value: 4, configurable: true })
    try {
      const { container } = render(<PdfPage pdf={fakePdf()} scale={1} {...props} />)
      await waitFor(() => expect(renderSpy).toHaveBeenCalled())

      const canvas = container.querySelector<HTMLCanvasElement>('canvas')!
      // Viewport is 600x800 at scale 1, so 2x is the ceiling — not 4x.
      expect(canvas.width).toBe(1200)
      expect(canvas.height).toBe(1600)
    } finally {
      Object.defineProperty(window, 'devicePixelRatio', {
        value: original,
        configurable: true,
      })
    }
  })

  it('reserves the page footprint so lazy pages do not shift the scroll height', async () => {
    const { container } = render(<PdfPage pdf={fakePdf()} scale={1} {...props} />)
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())

    const stack = container.querySelector<HTMLElement>('.pdf-page__stack')!
    expect(stack.style.width).toBe('600px')
    expect(stack.style.height).toBe('800px')
  })

  it('marks whether the page is currently rasterised', async () => {
    const { container } = render(<PdfPage pdf={fakePdf()} scale={1} {...props} />)
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())

    // The stub observer reports visible, so this page renders.
    expect(container.querySelector('.pdf-page__stack')).toHaveAttribute('data-rendered', 'true')
  })

  it('leaves the canvas unsized while the page is far away', async () => {
    // An observer that never reports intersection stands in for a distant page.
    const quiet = vi.fn().mockImplementation(() => ({
      observe: () => {},
      unobserve: () => {},
      disconnect: () => {},
    }))
    const original = globalThis.IntersectionObserver
    globalThis.IntersectionObserver = quiet as unknown as typeof IntersectionObserver
    try {
      const { container } = render(<PdfPage pdf={fakePdf()} scale={1} {...props} />)
      // Give the footprint effect time to settle; rendering must not happen.
      await waitFor(() =>
        expect(container.querySelector('.pdf-page__stack')).toHaveAttribute(
          'data-rendered',
          'false',
        ),
      )
      expect(renderSpy).not.toHaveBeenCalled()
      const canvas = container.querySelector<HTMLCanvasElement>('canvas')!
      expect(canvas.width).toBe(0)
      expect(canvas.height).toBe(0)
    } finally {
      globalThis.IntersectionObserver = original
    }
  })

  it('still reserves the footprint for an unrendered page', async () => {
    const quiet = vi.fn().mockImplementation(() => ({
      observe: () => {},
      unobserve: () => {},
      disconnect: () => {},
    }))
    const original = globalThis.IntersectionObserver
    globalThis.IntersectionObserver = quiet as unknown as typeof IntersectionObserver
    try {
      const { container } = render(<PdfPage pdf={fakePdf()} scale={1.5} {...props} />)
      // Without a reserved size the document would collapse and scrolling jump.
      await waitFor(() =>
        expect(container.querySelector<HTMLElement>('.pdf-page__stack')!.style.height).toBe(
          '1200px',
        ),
      )
    } finally {
      globalThis.IntersectionObserver = original
    }
  })
})

describe('PdfPage annotation clicks', () => {
  const annotation = {
    id: 9,
    kind: 'highlight' as const,
    color: 'yellow',
    x0: 0.2,
    y0: 0.2,
    x1: 0.4,
    y1: 0.3,
    text: 'fox',
    note: '',
  }

  /** Click the text layer at a known fraction of its box. */
  function clickAt(layer: HTMLElement, fx: number, fy: number) {
    layer.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 600, height: 800, right: 600, bottom: 800 }) as DOMRect
    fireEvent.click(layer, { clientX: 600 * fx, clientY: 800 * fy })
  }

  it('reports a click on an existing highlight instead of selecting the block', async () => {
    const onAnnotationClick = vi.fn()
    const onSelectBlock = vi.fn()
    const { container } = render(
      <PdfPage
        pdf={fakePdf()}
        scale={1}
        {...props}
        annotations={[annotation]}
        onAnnotationClick={onAnnotationClick}
        onSelectBlock={onSelectBlock}
      />,
    )
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())
    const layer = container.querySelector<HTMLElement>('.pdf-page__text-layer')!
    // (0.3, 0.25) sits inside the annotation rect (0.2..0.4, 0.2..0.3).
    clickAt(layer, 0.3, 0.25)
    expect(onAnnotationClick).toHaveBeenCalledWith(
      annotation,
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    )
    expect(onSelectBlock).not.toHaveBeenCalled()
  })

  it('falls through to the block when the click misses every annotation', async () => {
    const onAnnotationClick = vi.fn()
    const onSelectBlock = vi.fn()
    const { container } = render(
      <PdfPage
        pdf={fakePdf()}
        scale={1}
        {...props}
        annotations={[annotation]}
        onAnnotationClick={onAnnotationClick}
        onSelectBlock={onSelectBlock}
      />,
    )
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())
    const layer = container.querySelector<HTMLElement>('.pdf-page__text-layer')!
    // (0.15, 0.15) is inside the block (0.1..0.9, 0.1..0.2) but outside the annotation.
    clickAt(layer, 0.15, 0.15)
    expect(onAnnotationClick).not.toHaveBeenCalled()
    expect(onSelectBlock).toHaveBeenCalledWith(1)
  })

  it('paints and hit-tests each line box of a multi-line highlight', async () => {
    // The union of a two-line selection covers text the user never picked;
    // only the line boxes should paint or react to clicks.
    const multi = {
      ...annotation,
      rects: [
        [0.5, 0.2, 0.9, 0.22],
        [0.1, 0.22, 0.3, 0.24],
      ] as [number, number, number, number][],
    }
    const onAnnotationClick = vi.fn()
    const { container } = render(
      <PdfPage
        pdf={fakePdf()}
        scale={1}
        {...props}
        annotations={[multi]}
        onAnnotationClick={onAnnotationClick}
      />,
    )
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())
    expect(container.querySelectorAll('[data-testid="annotation-9"]')).toHaveLength(2)
    const layer = container.querySelector<HTMLElement>('.pdf-page__text-layer')!
    clickAt(layer, 0.2, 0.21) // inside the union, outside both lines
    expect(onAnnotationClick).not.toHaveBeenCalled()
    clickAt(layer, 0.2, 0.23)
    expect(onAnnotationClick).toHaveBeenCalled()
  })

  it('clears the selection on a click in empty page space', async () => {
    const onSelectBlock = vi.fn()
    const onClearSelection = vi.fn()
    const { container } = render(
      <PdfPage
        pdf={fakePdf()}
        scale={1}
        {...props}
        onSelectBlock={onSelectBlock}
        onClearSelection={onClearSelection}
      />,
    )
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())
    const layer = container.querySelector<HTMLElement>('.pdf-page__text-layer')!
    // (0.5, 0.9) is far below the block's (0.1..0.9, 0.1..0.2) band.
    clickAt(layer, 0.5, 0.9)
    expect(onSelectBlock).not.toHaveBeenCalled()
    expect(onClearSelection).toHaveBeenCalled()
  })
})

describe('PdfPage hyperlinks', () => {
  it('renders the annotation layer above the text layer', async () => {
    const { container } = render(<PdfPage pdf={fakePdf([externalLink()])} scale={1} {...props} />)
    await waitFor(() => expect(annotationRenderSpy).toHaveBeenCalled())

    const stack = container.querySelector('.pdf-page__stack')!
    const classes = [...stack.children].map((child) => child.className)
    expect(classes.findIndex((c) => c.includes('text-layer'))).toBeLessThan(
      classes.findIndex((c) => c.includes('annotations')),
    )
  })

  it('renders only link annotations, skipping other annotation types', async () => {
    const text = { ...externalLink(), annotationType: 1 } // TEXT, not a link
    const link = externalLink()
    render(<PdfPage pdf={fakePdf([text, link])} scale={1} {...props} />)
    await waitFor(() => expect(annotationRenderSpy).toHaveBeenCalled())

    const params = annotationRenderSpy.mock.calls[0]?.[1]
    const annotations = params?.annotations ?? []
    expect(annotations).toHaveLength(1)
    expect(annotations[0]?.id).toBe(link.id)
  })

  it('does not render an annotation layer when the page has no links', async () => {
    render(<PdfPage pdf={fakePdf([])} scale={1} {...props} />)
    // Give the render effect a beat to (not) run the annotation layer.
    await waitFor(() => expect(renderSpy).toHaveBeenCalled())
    expect(annotationRenderSpy).not.toHaveBeenCalled()
  })

  it('wires external URLs to open in a new tab', async () => {
    const onJumpToPage = vi.fn()
    render(
      <PdfPage pdf={fakePdf([externalLink()])} scale={1} {...props} onJumpToPage={onJumpToPage} />,
    )
    await waitFor(() => expect(annotationRenderSpy).toHaveBeenCalled())

    const params = annotationRenderSpy.mock.calls[0]?.[1]
    const link = document.createElement('a')
    params?.linkService.addLinkAttributes(link, 'https://example.com/x', false)
    expect(link.href).toContain('example.com/x')
    expect(link.target).toBe('_blank')
    expect(link.rel).toContain('noopener')
    expect(onJumpToPage).not.toHaveBeenCalled()
  })

  it('routes internal destinations to the reader page jump', async () => {
    const onJumpToPage = vi.fn()
    render(<PdfPage pdf={fakePdf([internalLink()])} scale={1} {...props} onJumpToPage={onJumpToPage} />)
    await waitFor(() => expect(annotationRenderSpy).toHaveBeenCalled())

    const params = annotationRenderSpy.mock.calls[0]?.[1]
    // The annotationLayer calls goToDestination with the link's explicit dest,
    // whose first element is the target page reference object.
    await params?.linkService.goToDestination([{ num: 2, gen: 0 }, 'FitH', null, 0])
    expect(onJumpToPage).toHaveBeenCalledWith(1) // getPageIndex(ref) + 1
  })
})
