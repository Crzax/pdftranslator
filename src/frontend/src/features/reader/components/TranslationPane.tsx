/**
 * The right pane: translated paragraphs, aligned one-to-one with the left.
 *
 * Each paragraph carries `data-block-id`, so the reader can scroll either pane to
 * its counterpart. Untranslated blocks still get a row — a gap here would break
 * the visual correspondence users rely on.
 */

import { useEffect, useRef, useState } from 'react'

import type { Block } from '@/api/types'
import { isTranslatable } from '../lib/alignment'

interface TranslationPaneProps {
  blocks: Block[]
  activeBlockId: number | null
  hoveredBlockId: number | null
  /** True while a translation job is running, to explain empty rows. */
  translating: boolean
  onHoverBlock: (blockId: number | null) => void
  onSelectBlock: (blockId: number) => void
  /** Translate just this paragraph — cheaper than a whole document. */
  onTranslateBlock: (blockId: number) => Promise<void>
  /** Re-translate a paragraph, ignoring its cached translation (fix misalignments). */
  onRetranslateBlock?: (blockId: number) => Promise<void>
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
  onTranslateBlock,
  onRetranslateBlock = async () => {},
}: TranslationPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  // Which paragraphs have a request in flight, so each row can show its own
  // spinner instead of a single global one.
  const [pending, setPending] = useState<ReadonlySet<number>>(new Set())

  async function runBlock(blockId: number, action: (id: number) => Promise<void>) {
    setPending((current) => new Set(current).add(blockId))
    try {
      await action(blockId)
    } finally {
      setPending((current) => {
        const next = new Set(current)
        next.delete(blockId)
        return next
      })
    }
  }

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
            <TranslationBody
              block={block}
              translating={translating}
              pending={pending.has(block.id)}
              onTranslate={() => void runBlock(block.id, onTranslateBlock)}
              onRetranslate={() => void runBlock(block.id, onRetranslateBlock)}
            />
          </article>
        )
      })}
    </div>
  )
}

function TranslationBody({
  block,
  translating,
  pending,
  onTranslate,
  onRetranslate,
}: {
  block: Block
  translating: boolean
  pending: boolean
  onTranslate: () => void
  onRetranslate: () => void
}) {
  if (block.translation?.trim()) {
    return (
      <>
        <p className="translation-block__target">{block.translation}</p>
        {pending ? (
          <p className="translation-block__pending">重译中…</p>
        ) : (
          <button
            type="button"
            className="translation-block__translate"
            data-testid={`retranslate-block-${block.id}`}
            title="忽略已存译文，重新翻译本段（修复错位译文）"
            onClick={(event) => {
              event.stopPropagation()
              onRetranslate()
            }}
          >
            强制重建本段
          </button>
        )}
      </>
    )
  }
  if (!isTranslatable(block)) {
    return <p className="translation-block__skipped">（公式与参考文献不翻译）</p>
  }
  if (pending) {
    return <p className="translation-block__pending">翻译中…</p>
  }
  return (
    <div className="translation-block__actions">
      <button
        type="button"
        className="translation-block__translate"
        data-testid={`translate-block-${block.id}`}
        onClick={(event) => {
          // Without this the row's own onClick would also fire and scroll away.
          event.stopPropagation()
          onTranslate()
        }}
      >
        翻译本段
      </button>
      <span className="muted small">
        {translating ? '全文翻译进行中…' : '或点击上方「翻译全文」'}
      </span>
    </div>
  )
}
