/**
 * The reader's top toolbar.
 *
 * Three clusters, left to right:
 *   - left:   返回图书馆 + 文档标题
 *   - center: 引擎 + 翻译全文 + 页码跳转 + 缩放
 *   - right:  对照译文 + AI 助手 + 书签
 *
 * All state lives in the parent (ReaderPage); this component is purely
 * presentational so the layout can be unit-tested without standing up the
 * reader's data flow.
 */

import type { ReactNode } from 'react'

import type { Engine, TranslateJob } from '@/api/types'
import { EnginePicker, PageJump, ZoomControls } from './ReaderControls'

export type DrawerPanel = 'outline' | 'assistant'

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
  onCancelTranslation: () => void
  /** "对照译文" button state. */
  showTranslation: boolean
  onToggleTranslation: () => void
  /** PDF outline ("书签") and AI assistant drawers. */
  drawer: DrawerPanel
  drawerOpen: boolean
  onToggleDrawer: (panel: DrawerPanel) => void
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
  onCancelTranslation,
  showTranslation,
  onToggleTranslation,
  drawer,
  drawerOpen,
  onToggleDrawer,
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
      </div>

      <div className="reader__toolbar-cluster reader__toolbar-cluster--center">
        <EnginePicker engines={engines} value={engine} onChange={onEngineChange} />
        <button
          type="button"
          className="reader__primary"
          onClick={onStartTranslation}
          disabled={isTranslating}
        >
          {translationLabel}
        </button>
        <span className="reader__progress" data-testid="translate-progress">
          {progress.done}/{progress.total} 段
        </span>
        {isTranslating && (
          <button type="button" onClick={onCancelTranslation}>
            取消
          </button>
        )}
        {pageJump && (
          <PageJump current={pageJump.current} total={pageJump.total} onJump={onJump} />
        )}
        <ZoomControls scale={scale} onChange={onScaleChange} />
      </div>

      <div className="reader__toolbar-cluster reader__toolbar-cluster--right">
        <button
          type="button"
          className={`reader__drawer-toggle${showTranslation ? ' active' : ''}`}
          aria-pressed={showTranslation}
          onClick={onToggleTranslation}
          title="显示 / 隐藏对照译文"
        >
          对照译文
        </button>
        <button
          type="button"
          className={`reader__drawer-toggle${drawerOpen && drawer === 'assistant' ? ' active' : ''}`}
          onClick={() => onToggleDrawer('assistant')}
          aria-pressed={drawerOpen && drawer === 'assistant'}
          title="AI 助手"
        >
          AI 助手
        </button>
        <button
          type="button"
          className={`reader__drawer-toggle${drawerOpen && drawer === 'outline' ? ' active' : ''}`}
          onClick={() => onToggleDrawer('outline')}
          aria-pressed={drawerOpen && drawer === 'outline'}
          title="PDF 原生书签"
        >
          书签
        </button>
      </div>
    </header>
  )
}
