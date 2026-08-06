import { describe, expect, it } from 'vitest'

import type { Block, BlockKind } from '@/api/types'
import {
  blockAtPoint,
  findSourceBlock,
  groupByPage,
  isTranslatable,
  isWordSelection,
  sentenceAround,
  toOverlay,
  translationProgress,
} from './alignment'

function block(overrides: Partial<Block> = {}): Block {
  return {
    id: 1,
    page: 1,
    index: 0,
    text: 'Attention mechanisms have become integral.',
    kind: 'paragraph' as BlockKind,
    x0: 0.1,
    y0: 0.2,
    x1: 0.5,
    y1: 0.3,
    translation: null,
    ...overrides,
  }
}

describe('toOverlay', () => {
  it('converts normalised coordinates to CSS percentages', () => {
    const { style } = toOverlay(block({ x0: 0.1, y0: 0.2, x1: 0.6, y1: 0.4 }))
    expect(style).toEqual({ left: '10%', top: '20%', width: '50%', height: '20%' })
  })

  it('rounds away floating-point artefacts', () => {
    // 0.3 - 0.1 is 0.19999999999999998 in binary floating point.
    const { style } = toOverlay(block({ x0: 0.1, y0: 0.1, x1: 0.3, y1: 0.3 }))
    expect(style.width).toBe('20%')
    expect(style.height).toBe('20%')
  })

  it('clamps coordinates that fall outside the page', () => {
    const { style } = toOverlay(block({ x0: -0.2, y0: 1.4, x1: 1.6, y1: 2 }))
    expect(style.left).toBe('0%')
    expect(style.width).toBe('100%')
    expect(style.top).toBe('100%')
  })

  it('never produces a negative size from an inverted box', () => {
    const { style } = toOverlay(block({ x0: 0.8, y0: 0.8, x1: 0.2, y1: 0.2 }))
    expect(style.width).toBe('0%')
    expect(style.height).toBe('0%')
  })
})

describe('groupByPage', () => {
  it('groups blocks by page in reading order', () => {
    const pages = groupByPage([
      block({ id: 3, page: 2, index: 1 }),
      block({ id: 1, page: 1, index: 1 }),
      block({ id: 2, page: 2, index: 0 }),
      block({ id: 4, page: 1, index: 0 }),
    ])
    expect([...pages.keys()]).toEqual([2, 1])
    expect(pages.get(1)!.map((b) => b.id)).toEqual([4, 1])
    expect(pages.get(2)!.map((b) => b.id)).toEqual([2, 3])
  })

  it('returns an empty map for no blocks', () => {
    expect(groupByPage([]).size).toBe(0)
  })
})

describe('isTranslatable', () => {
  it.each([
    ['paragraph', true],
    ['heading', true],
    ['caption', true],
    ['formula', false],
    ['reference', false],
  ] as [BlockKind, boolean][])('%s -> %s', (kind, expected) => {
    expect(isTranslatable(block({ kind }))).toBe(expected)
  })
})

describe('translationProgress', () => {
  it('counts only translatable blocks', () => {
    const blocks = [
      block({ id: 1, translation: '译文' }),
      block({ id: 2, translation: null }),
      block({ id: 3, kind: 'formula', translation: null }),
      block({ id: 4, kind: 'reference', translation: null }),
    ]
    expect(translationProgress(blocks)).toEqual({ done: 1, total: 2 })
  })

  it('treats a whitespace-only translation as missing', () => {
    expect(translationProgress([block({ translation: '   ' })])).toEqual({ done: 0, total: 1 })
  })

  it('handles an empty document', () => {
    expect(translationProgress([])).toEqual({ done: 0, total: 0 })
  })
})

describe('blockAtPoint', () => {
  const outer = block({ id: 1, x0: 0, y0: 0, x1: 1, y1: 1 })
  const inner = block({ id: 2, x0: 0.4, y0: 0.4, x1: 0.6, y1: 0.6 })

  it('finds the block under a point', () => {
    expect(blockAtPoint([outer], 0.5, 0.5)?.id).toBe(1)
  })

  it('prefers the smallest containing box when boxes overlap', () => {
    expect(blockAtPoint([outer, inner], 0.5, 0.5)?.id).toBe(2)
  })

  it('returns null outside every box', () => {
    expect(blockAtPoint([inner], 0.9, 0.9)).toBeNull()
  })

  it('treats box edges as inside', () => {
    expect(blockAtPoint([inner], 0.4, 0.4)?.id).toBe(2)
  })
})

describe('findSourceBlock', () => {
  const blocks = [
    block({ id: 1, text: 'Recurrent neural networks process sequences step by step.' }),
    block({ id: 2, text: 'Attention mechanisms have become an integral part of modeling.' }),
  ]

  it('matches an exact substring', () => {
    expect(findSourceBlock(blocks, 'integral part')?.id).toBe(2)
  })

  it('ignores case and collapsed whitespace', () => {
    expect(findSourceBlock(blocks, '  RECURRENT   neural  networks ')?.id).toBe(1)
  })

  it('falls back to the best word overlap when text was re-wrapped', () => {
    expect(findSourceBlock(blocks, 'attention mechanisms integral modeling')?.id).toBe(2)
  })

  it('returns null when nothing plausibly matches', () => {
    expect(findSourceBlock(blocks, 'quantum chromodynamics gluon')).toBeNull()
  })

  it('returns null for an empty selection', () => {
    expect(findSourceBlock(blocks, '   ')).toBeNull()
  })
})

describe('sentenceAround', () => {
  const text =
    'RNNs are sequential. Attention mechanisms have become integral to modeling. We propose the Transformer.'

  it('extracts the sentence containing the selection', () => {
    expect(sentenceAround(text, 'integral')).toBe(
      'Attention mechanisms have become integral to modeling.',
    )
  })

  it('handles a selection in the first sentence', () => {
    expect(sentenceAround(text, 'sequential')).toBe('RNNs are sequential.')
  })

  it('handles a selection in the last sentence', () => {
    expect(sentenceAround(text, 'Transformer')).toBe('We propose the Transformer.')
  })

  it('falls back to the leading text when the selection is absent', () => {
    expect(sentenceAround('No boundaries here', 'missing')).toBe('No boundaries here')
  })

  it('respects the length cap', () => {
    const long = `${'word '.repeat(200)}target`
    expect(sentenceAround(long, 'target', 50).length).toBeLessThanOrEqual(50)
  })
})

describe('isWordSelection', () => {
  it.each([
    ['attention', true],
    ['self-attention', true],
    ["don't", true],
    ['two words', false],
    ['注意力', false],
    ['123', false],
    ['', false],
  ])('%s -> %s', (input, expected) => {
    expect(isWordSelection(input)).toBe(expected)
  })
})
