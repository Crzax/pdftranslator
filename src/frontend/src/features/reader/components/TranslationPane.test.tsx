import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { Block } from '@/api/types'
import { TranslationPane } from './TranslationPane'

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
    translation: '注意力机制已成为不可或缺的部分。',
    ...overrides,
  }
}

const noop = () => {}
const noopAsync = async () => {}

describe('TranslationPane', () => {
  it('renders each paragraph with its source and translation side by side', () => {
    render(
      <TranslationPane
        blocks={[block()]}
        activeBlockId={null}
        hoveredBlockId={null}
        translating={false}
        onHoverBlock={noop}
        onSelectBlock={noop}
        onTranslateBlock={noopAsync}
      />,
    )
    const article = screen.getByTestId('translation-block-1')
    expect(within(article).getByText(/Attention mechanisms/)).toBeInTheDocument()
    expect(within(article).getByText('注意力机制已成为不可或缺的部分。')).toBeInTheDocument()
    expect(within(article).getByText('P1')).toBeInTheDocument()
  })

  it('keeps a row for untranslated paragraphs so alignment is preserved', () => {
    render(
      <TranslationPane
        blocks={[block({ id: 1, translation: '译文' }), block({ id: 2, translation: null })]}
        activeBlockId={null}
        hoveredBlockId={null}
        translating={false}
        onHoverBlock={noop}
        onSelectBlock={noop}
        onTranslateBlock={noopAsync}
      />,
    )
    expect(screen.getByTestId('translation-block-1')).toBeInTheDocument()
    const untranslated = screen.getByTestId('translation-block-2')
    expect(within(untranslated).getByTestId('translate-block-2')).toBeInTheDocument()
  })

  it('shows a translating hint while a job is running', () => {
    render(
      <TranslationPane
        blocks={[block({ translation: null })]}
        activeBlockId={null}
        hoveredBlockId={null}
        translating
        onHoverBlock={noop}
        onSelectBlock={noop}
        onTranslateBlock={noopAsync}
      />,
    )
    expect(screen.getByText('全文翻译进行中…')).toBeInTheDocument()
  })

  it('offers a per-paragraph translate button on untranslated rows', async () => {
    const onTranslateBlock = vi.fn().mockResolvedValue(undefined)
    render(
      <TranslationPane
        blocks={[block({ id: 5, translation: null })]}
        activeBlockId={null}
        hoveredBlockId={null}
        translating={false}
        onHoverBlock={noop}
        onSelectBlock={noop}
        onTranslateBlock={onTranslateBlock}
      />,
    )
    await userEvent.click(screen.getByTestId('translate-block-5'))
    expect(onTranslateBlock).toHaveBeenCalledWith(5)
  })

  it('offers a per-paragraph 强制重建本段 button on translated rows', async () => {
    const onRetranslateBlock = vi.fn().mockResolvedValue(undefined)
    render(
      <TranslationPane
        blocks={[block({ id: 8, translation: '旧译文' })]}
        activeBlockId={null}
        hoveredBlockId={null}
        translating={false}
        onHoverBlock={noop}
        onSelectBlock={noop}
        onTranslateBlock={noopAsync}
        onRetranslateBlock={onRetranslateBlock}
      />,
    )
    await userEvent.click(screen.getByTestId('retranslate-block-8'))
    expect(onRetranslateBlock).toHaveBeenCalledWith(8)
  })

  it('does not scroll the pane when the translate button is clicked', async () => {
    // The button sits inside the row, whose click handler jumps the PDF pane.
    const onSelectBlock = vi.fn()
    render(
      <TranslationPane
        blocks={[block({ id: 6, translation: null })]}
        activeBlockId={null}
        hoveredBlockId={null}
        translating={false}
        onHoverBlock={noop}
        onSelectBlock={onSelectBlock}
        onTranslateBlock={async () => {}}
      />,
    )
    await userEvent.click(screen.getByTestId('translate-block-6'))
    expect(onSelectBlock).not.toHaveBeenCalled()
  })

  it('shows a per-row spinner while that paragraph translates', async () => {
    let release: () => void = () => {}
    const onTranslateBlock = vi.fn(
      () => new Promise<void>((resolve) => { release = resolve }),
    )
    render(
      <TranslationPane
        blocks={[block({ id: 7, translation: null })]}
        activeBlockId={null}
        hoveredBlockId={null}
        translating={false}
        onHoverBlock={noop}
        onSelectBlock={noop}
        onTranslateBlock={onTranslateBlock}
      />,
    )
    await userEvent.click(screen.getByTestId('translate-block-7'))
    expect(screen.getByText('翻译中…')).toBeInTheDocument()
    release()
  })

  it('explains why formulas and references have no translation', () => {
    render(
      <TranslationPane
        blocks={[
          block({ id: 1, kind: 'formula', translation: null }),
          block({ id: 2, kind: 'reference', translation: null }),
        ]}
        activeBlockId={null}
        hoveredBlockId={null}
        translating={false}
        onHoverBlock={noop}
        onSelectBlock={noop}
        onTranslateBlock={noopAsync}
      />,
    )
    expect(screen.getAllByText('（公式与参考文献不翻译）')).toHaveLength(2)
  })

  it('marks the hovered block, which is what drives the paired highlight', () => {
    render(
      <TranslationPane
        blocks={[block({ id: 1 }), block({ id: 2 })]}
        activeBlockId={null}
        hoveredBlockId={2}
        translating={false}
        onHoverBlock={noop}
        onSelectBlock={noop}
        onTranslateBlock={noopAsync}
      />,
    )
    expect(screen.getByTestId('translation-block-1')).toHaveAttribute('data-state', 'idle')
    expect(screen.getByTestId('translation-block-2')).toHaveAttribute('data-state', 'hovered')
  })

  it('marks the active block, and active wins over hovered', () => {
    render(
      <TranslationPane
        blocks={[block({ id: 1 }), block({ id: 2 })]}
        activeBlockId={1}
        hoveredBlockId={1}
        translating={false}
        onHoverBlock={noop}
        onSelectBlock={noop}
        onTranslateBlock={noopAsync}
      />,
    )
    expect(screen.getByTestId('translation-block-1')).toHaveAttribute('data-state', 'active')
  })

  it('reports hover so the PDF side can highlight the same paragraph', async () => {
    const onHoverBlock = vi.fn()
    render(
      <TranslationPane
        blocks={[block({ id: 7 })]}
        activeBlockId={null}
        hoveredBlockId={null}
        translating={false}
        onHoverBlock={onHoverBlock}
        onSelectBlock={noop}
        onTranslateBlock={noopAsync}
      />,
    )
    await userEvent.hover(screen.getByTestId('translation-block-7'))
    expect(onHoverBlock).toHaveBeenCalledWith(7)
  })

  it('reports clicks so the PDF side can scroll to the paragraph', async () => {
    const onSelectBlock = vi.fn()
    render(
      <TranslationPane
        blocks={[block({ id: 9 })]}
        activeBlockId={null}
        hoveredBlockId={null}
        translating={false}
        onHoverBlock={noop}
        onSelectBlock={onSelectBlock}
        onTranslateBlock={noopAsync}
      />,
    )
    await userEvent.click(screen.getByTestId('translation-block-9'))
    expect(onSelectBlock).toHaveBeenCalledWith(9)
  })

  it('clears the hover when the pointer leaves the pane', async () => {
    const onHoverBlock = vi.fn()
    render(
      <TranslationPane
        blocks={[block()]}
        activeBlockId={null}
        hoveredBlockId={1}
        translating={false}
        onHoverBlock={onHoverBlock}
        onSelectBlock={noop}
        onTranslateBlock={noopAsync}
      />,
    )
    await userEvent.unhover(screen.getByTestId('translation-pane'))
    expect(onHoverBlock).toHaveBeenCalledWith(null)
  })

  it('explains an empty document instead of rendering nothing', () => {
    render(
      <TranslationPane
        blocks={[]}
        activeBlockId={null}
        hoveredBlockId={null}
        translating={false}
        onHoverBlock={noop}
        onSelectBlock={noop}
        onTranslateBlock={noopAsync}
      />,
    )
    expect(screen.getByText(/暂无段落内容/)).toBeInTheDocument()
  })

  it('labels headings and captions', () => {
    render(
      <TranslationPane
        blocks={[block({ id: 1, kind: 'heading' }), block({ id: 2, kind: 'caption' })]}
        activeBlockId={null}
        hoveredBlockId={null}
        translating={false}
        onHoverBlock={noop}
        onSelectBlock={noop}
        onTranslateBlock={noopAsync}
      />,
    )
    expect(screen.getByText('标题')).toBeInTheDocument()
    expect(screen.getByText('图表说明')).toBeInTheDocument()
  })
})
