/**
 * The right pane: translated paragraphs, aligned one-to-one with the left.
 *
 * Each paragraph carries `data-block-id`, so the reader can scroll either pane to
 * its counterpart. Untranslated blocks still get a row — a gap here would break
 * the visual correspondence users rely on.
 */

import { useEffect, useRef } from 'react'

import type { Block } from '@/api/types'
import { isTranslatable } from './alignment'

interface TranslationPaneProps {
  blocks: Block[]
  activeBlockId: number | null
  hoveredBlockId: number | null
  /** True while a translation job is running, to explain empty rows. */
  translating: boolean
  onHoverBlock: (blockId: number | null) => void
  onSelectBlock: (blockId: number) => void
}

const KIND_LABELS: Record<string, string> = {
  heading: '标题',
  caption: '图表说明',
  formula: '公式',
  reference: '参考文献',
}

export function TranslationPane({
  blocks,
  activeBlockId,
  hoveredBlockId,
  translating,
  onHoverBlock,
  onSelectBlock,
}: TranslationPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null)

  // Scroll the active paragraph into view when the selection came from the left.
  useEffect(() => {
    if (activeBlockId === null) return
    const target = containerRef.current?.querySelector(`[data-block-id="${activeBlockId}"]`)
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [activeBlockId])

  if (!blocks.length) {
    return (
      <div className="translation-pane translation-pane--empty">
        <p>暂无段落内容。文档可能仍在解析，或是扫描版 PDF（无可提取文字）。</p>
      </div>
    )
  }

  return (
    <div
      className="translation-pane"
      ref={containerRef}
      onMouseLeave={() => onHoverBlock(null)}
      data-testid="translation-pane"
    >
      {blocks.map((block) => {
        const state =
          block.id === activeBlockId ? 'active' : block.id === hoveredBlockId ? 'hovered' : 'idle'
        return (
          <article
            key={block.id}
            data-block-id={block.id}
            data-testid={`translation-block-${block.id}`}
            data-state={state}
            className={`translation-block translation-block--${state} translation-block--${block.kind}`}
            onMouseEnter={() => onHoverBlock(block.id)}
            onClick={() => onSelectBlock(block.id)}
          >
            <header className="translation-block__meta">
              <span className="translation-block__page">P{block.page}</span>
              {KIND_LABELS[block.kind] && (
                <span className="translation-block__kind">{KIND_LABELS[block.kind]}</span>
              )}
            </header>
            <p className="translation-block__source">{block.text}</p>
            <TranslationBody block={block} translating={translating} />
          </article>
        )
      })}
    </div>
  )
}

function TranslationBody({ block, translating }: { block: Block; translating: boolean }) {
  if (block.translation?.trim()) {
    return <p className="translation-block__target">{block.translation}</p>
  }
  if (!isTranslatable(block)) {
    return <p className="translation-block__skipped">（公式与参考文献不翻译）</p>
  }
  return (
    <p className="translation-block__pending">
      {translating ? '翻译中…' : '尚未翻译，点击上方「翻译全文」开始'}
    </p>
  )
}
