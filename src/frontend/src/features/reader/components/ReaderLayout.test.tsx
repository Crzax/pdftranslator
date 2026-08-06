/** Reader layout: three-column body, two independent side splitters. */

import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { ReaderLayout } from './ReaderLayout'

function makeRef() {
  // The ref must point at a real element so the splitters can measure it.
  const div = document.createElement('div')
  Object.defineProperty(div, 'getBoundingClientRect', {
    value: () => ({ left: 0, top: 0, width: 1000, height: 500 }) as DOMRect,
  })
  document.body.appendChild(div)
  return { current: div } as React.RefObject<HTMLDivElement>
}

describe('ReaderLayout', () => {
  it('shows only the PDF pane when both drawers are closed', () => {
    const ref = makeRef()
    render(
      <ReaderLayout
        pdf={<div>PDF</div>}
        pdfRef={ref}
        onPdfScroll={() => {}}
        leftOpen={false}
        rightOpen={false}
        onCloseLeft={() => {}}
        onCloseRight={() => {}}
      />,
    )
    expect(screen.getByText('PDF')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '关闭侧栏' })).toBeNull()
  })

  it('mounts both drawers when both are open and exposes close buttons', () => {
    const ref = makeRef()
    render(
      <ReaderLayout
        pdf={<div>PDF</div>}
        left={<div>OUTLINE</div>}
        right={<div>TRANSLATION</div>}
        pdfRef={ref}
        onPdfScroll={() => {}}
        leftOpen
        rightOpen
        onCloseLeft={() => {}}
        onCloseRight={() => {}}
      />,
    )
    expect(screen.getByText('OUTLINE')).toBeInTheDocument()
    expect(screen.getByText('TRANSLATION')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '关闭侧栏' })).toHaveLength(2)
  })

  it('places the left drawer before the PDF and the right drawer after', () => {
    const ref = makeRef()
    const { container } = render(
      <ReaderLayout
        pdf={<div data-testid="pdf">PDF</div>}
        left={<div data-testid="left">L</div>}
        right={<div data-testid="right">R</div>}
        pdfRef={ref}
        onPdfScroll={() => {}}
        leftOpen
        rightOpen
        onCloseLeft={() => {}}
        onCloseRight={() => {}}
      />,
    )
    const body = container.querySelector('.reader__body')!
    const order = [...body.children].map((child) => {
      const own = child.getAttribute('data-testid')
      if (own) return own
      // Asides and the PDF div wrap the marker divs we pass in as children.
      const nested = child.querySelector('[data-testid]')?.getAttribute('data-testid') ?? undefined
      return nested
    })
    expect(order).toEqual(['left', undefined, 'pdf', undefined, 'right'])
  })

  it('gives the PDF pane the solo class when both drawers are closed', () => {
    const ref = makeRef()
    const { container } = render(
      <ReaderLayout
        pdf={<div>PDF</div>}
        pdfRef={ref}
        onPdfScroll={() => {}}
        leftOpen={false}
        rightOpen={false}
        onCloseLeft={() => {}}
        onCloseRight={() => {}}
      />,
    )
    const pdf = container.querySelector('.reader__pdf')!
    expect(pdf.classList.contains('reader__pdf--solo')).toBe(true)
  })

  it('does not mark the PDF pane solo while a drawer is open', () => {
    const ref = makeRef()
    const { container } = render(
      <ReaderLayout
        pdf={<div>PDF</div>}
        right={<div>R</div>}
        pdfRef={ref}
        onPdfScroll={() => {}}
        leftOpen={false}
        rightOpen
        onCloseLeft={() => {}}
        onCloseRight={() => {}}
      />,
    )
    const pdf = container.querySelector('.reader__pdf')!
    expect(pdf.classList.contains('reader__pdf--solo')).toBe(false)
  })

  it('forwards scroll events from the PDF pane', () => {
    const ref = makeRef()
    let scrolled = 0
    render(
      <ReaderLayout
        pdf={<div>PDF</div>}
        pdfRef={ref}
        onPdfScroll={() => {
          scrolled += 1
        }}
        leftOpen={false}
        rightOpen={false}
        onCloseLeft={() => {}}
        onCloseRight={() => {}}
      />,
    )
    const pdf = document.querySelector('.reader__pdf') as HTMLElement
    fireEvent.scroll(pdf)
    expect(scrolled).toBe(1)
  })
})
