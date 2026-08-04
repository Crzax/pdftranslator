/**
 * Paragraph alignment and text-selection geometry.
 *
 * The reader shows the original PDF on the left and translated paragraphs on the
 * right. Both sides are keyed by block id, so hovering or clicking either side
 * highlights its counterpart. These helpers are pure so the mapping can be
 * tested without a canvas or a PDF worker.
 */

import type { Block, BlockKind } from '@/api/types'

/** Block kinds that are not translated and should not offer a translation slot. */
const UNTRANSLATED_KINDS: ReadonlySet<BlockKind> = new Set(['formula', 'reference'])

export interface BlockOverlay {
  block: Block
  /** CSS percentages, ready to drop into a `style` prop. */
  style: { left: string; top: string; width: string; height: string }
}

/**
 * Convert a block's normalised box into overlay CSS percentages.
 *
 * Coordinates arrive as 0..1 fractions of the page, so the overlay tracks the
 * rendered page at any zoom without recomputation.
 */
export function toOverlay(block: Block): BlockOverlay {
  const left = clamp01(block.x0)
  const top = clamp01(block.y0)
  const width = Math.max(clamp01(block.x1) - left, 0)
  const height = Math.max(clamp01(block.y1) - top, 0)
  return {
    block,
    style: {
      left: percent(left),
      top: percent(top),
      width: percent(width),
      height: percent(height),
    },
  }
}

/** Float subtraction leaves artefacts like 20.000000000000004; round them off. */
const percent = (fraction: number): string => `${Math.round(fraction * 1e6) / 1e4}%`

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

export const groupByPage = (blocks: Block[]): Map<number, Block[]> => {
  const pages = new Map<number, Block[]>()
  for (const block of blocks) {
    const list = pages.get(block.page)
    if (list) list.push(block)
    else pages.set(block.page, [block])
  }
  for (const list of pages.values()) {
    list.sort((a, b) => a.index - b.index)
  }
  return pages
}

export const isTranslatable = (block: Block): boolean => !UNTRANSLATED_KINDS.has(block.kind)

/** How many translatable blocks already have a translation. */
export function translationProgress(blocks: Block[]): { done: number; total: number } {
  const translatable = blocks.filter(isTranslatable)
  return {
    done: translatable.filter((b) => Boolean(b.translation?.trim())).length,
    total: translatable.length,
  }
}

/**
 * The block whose box contains a point, in normalised page coordinates.
 *
 * Boxes can overlap (a caption inside a figure's bounds), so the smallest
 * containing box wins — that is the most specific match under the cursor.
 */
export function blockAtPoint(blocks: Block[], x: number, y: number): Block | null {
  let best: Block | null = null
  let bestArea = Infinity
  for (const block of blocks) {
    if (x < block.x0 || x > block.x1 || y < block.y0 || y > block.y1) continue
    const area = (block.x1 - block.x0) * (block.y1 - block.y0)
    if (area < bestArea) {
      best = block
      bestArea = area
    }
  }
  return best
}

/**
 * The block a selected string most likely came from.
 *
 * pdf.js gives us the selected text but not which paragraph produced it, so
 * match on content: prefer an exact substring hit, then fall back to the block
 * sharing the most words. Used to attach a vocabulary entry to its source.
 */
export function findSourceBlock(blocks: Block[], selection: string): Block | null {
  const needle = normalise(selection)
  if (!needle) return null

  for (const block of blocks) {
    if (normalise(block.text).includes(needle)) return block
  }

  const words = needle.split(' ').filter((w) => w.length > 2)
  if (!words.length) return null

  let best: Block | null = null
  let bestScore = 0
  for (const block of blocks) {
    const haystack = normalise(block.text)
    const score = words.reduce((sum, word) => (haystack.includes(word) ? sum + 1 : sum), 0)
    if (score > bestScore) {
      best = block
      bestScore = score
    }
  }
  // Require a majority of words to match, or the "source" is a guess.
  return bestScore >= Math.ceil(words.length / 2) ? best : null
}

const normalise = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim()

/**
 * The sentence containing a selection, for vocabulary context.
 *
 * Falls back to the whole (trimmed) text when no boundary is found.
 */
export function sentenceAround(text: string, selection: string, maxLength = 300): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const index = flat.toLowerCase().indexOf(selection.toLowerCase().trim())
  if (index === -1) return flat.slice(0, maxLength)

  const before = flat.slice(0, index)
  const start = Math.max(
    before.lastIndexOf('. '),
    before.lastIndexOf('! '),
    before.lastIndexOf('? '),
  )
  const rest = flat.slice(index)
  const endOffset = rest.search(/[.!?](\s|$)/)
  const end = endOffset === -1 ? flat.length : index + endOffset + 1

  return flat.slice(start === -1 ? 0 : start + 2, end).trim().slice(0, maxLength)
}

/** Whether a selection is a single word worth a dictionary lookup. */
export const isWordSelection = (text: string): boolean =>
  /^[A-Za-z][A-Za-z'’-]{0,63}$/.test(text.trim())
