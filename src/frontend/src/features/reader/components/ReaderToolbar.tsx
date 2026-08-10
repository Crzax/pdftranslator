/**
 * The reader's top toolbar.
 *
 * Three clusters, left to right:
 *   - left:   返回图书馆 + 文档标题 + 书签开关
 *   - center: 页码跳转 + 缩放百分比
 *   - right:  翻译引擎 + 翻译全文 + 对照译文 + AI 助手
 *
 * The 对照译文 / AI 助手 / 书签 toggles are state-driven. The parent passes
 * `activeXxx: boolean` per toggle; this component just renders the active
 * state. Toggle semantics (single click on = open, single click on again =
 * close) are owned by ReaderPage.
 *
 * All state lives in the parent (ReaderPage); this component is purely
 * presentational so the layout can be unit-tested without standing up the
 * reader's data flow.
 */

import type { ReactNode } from 'react'

import type { Engine, TranslateJob } from '@/api/types'
import { EnginePicker, PageJump, ZoomControls } from './ReaderControls'

export interface ReaderToolbarProps {
  title: string
  /** "← 图书馆" link. */
  back: ReactNode
  engines: Engine[]
  engine: string
  onEngineChange: (next: string) => void
  job: TranslateJob | null
  isTranslating: boolean
  progress: { done: number; total: number }
  onStartTranslation: () => void
  onForceRetranslate: () => void
  onCancelTranslation: () => void
  /** Active state for each toggle button. */
  outlineActive: boolean
  translationActive: boolean
  assistantActive: boolean
  onToggleOutline: () => void
  onToggleTranslation: () => void
  onToggleAssistant: () => void
  pageJump: { current: number; total: number } | null
  scale: number
  onJump: (page: number) => void
  onScaleChange: (next: number) => void
}

export function ReaderToolbar({
  title,
  back,
  engines,
  engine,
  onEngineChange,
  job,
  isTranslating,
  progress,
  onStartTranslation,
  onForceRetranslate,
  onCancelTranslation,
  outlineActive,
  translationActive,
  assistantActive,
  onToggleOutline,
  onToggleTranslation,
  onToggleAssistant,
  pageJump,
  scale,
  onJump,
  onScaleChange,
}: ReaderToolbarProps) {
  const translationLabel = isTranslating
    ? '翻译中…'
    : job?.status === 'done'
      ? '重新翻译'
      : '翻译全文'
  return (
    <header className="reader__toolbar">
      <div className="reader__toolbar-cluster reader__toolbar-cluster--left">
        {back}
        <h1 className="reader__title" title={title}>
          {title}
        </h1>
        <button
          type="button"
          className={`reader__drawer-toggle${outlineActive ? ' active' : ''}`}
          onClick={onToggleOutline}
          aria-pressed={outlineActive}
          title="PDF 原生书签（书签栏在页面左侧）"
        >
          书签
        </button>
      </div>

      <div className="reader__toolbar-cluster reader__toolbar-cluster--center">
        {pageJump && (
          <PageJump current={pageJump.current} total={pageJump.total} onJump={onJump} />
        )}
        <ZoomControls scale={scale} onChange={onScaleChange} />
      </div>

      <div className="reader__toolbar-cluster reader__toolbar-cluster--right">
        <EnginePicker engines={engines} value={engine} onChange={onEngineChange} />
        <button
          type="button"
          className="reader__primary"
          onClick={onStartTranslation}
          disabled={isTranslating}
        >
          {translationLabel}
        </button>
        <button
          type="button"
          onClick={onForceRetranslate}
          disabled={isTranslating}
          title="忽略已存译文，全文重新翻译（修复错位译文）"
        >
          强制重建
        </button>
        <span className="reader__progress" data-testid="translate-progress">
          {progress.done}/{progress.total} 段
        </span>
        {isTranslating && (
          <button type="button" onClick={onCancelTranslation}>
            取消
          </button>
        )}
        <button
          type="button"
          className={`reader__drawer-toggle${translationActive ? ' active' : ''}`}
          onClick={onToggleTranslation}
          aria-pressed={translationActive}
          title="对照译文（与 AI 助手互斥，右侧栏）"
        >
          对照译文
        </button>
        <button
          type="button"
          className={`reader__drawer-toggle${assistantActive ? ' active' : ''}`}
          onClick={onToggleAssistant}
          aria-pressed={assistantActive}
          title="AI 助手（与对照译文互斥，右侧栏）"
        >
          AI 助手
        </button>
      </div>
    </header>
  )
}
