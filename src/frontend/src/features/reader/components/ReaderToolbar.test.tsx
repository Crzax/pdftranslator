/** Reader toolbar: three-cluster layout, drawer toggles, translation button. */

import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { Engine, TranslateJob } from '@/api/types'
import { ReaderToolbar } from './ReaderToolbar'

const ENGINES: Engine[] = [
  { name: 'google', label: 'Google 翻译（免费）', kind: 'free', available: true, detail: '' },
  { name: 'bing', label: '必应翻译', kind: 'free', available: true, detail: '' },
]

const NOOP = () => {}

function renderToolbar(overrides: Partial<Parameters<typeof ReaderToolbar>[0]> = {}) {
  return render(
    <ReaderToolbar
      title="论文标题"
      back={<a href="/">← 图书馆</a>}
      engines={ENGINES}
      engine="google"
      onEngineChange={NOOP}
      job={null}
      isTranslating={false}
      progress={{ done: 0, total: 256 }}
      onStartTranslation={NOOP}
      onForceRetranslate={NOOP}
      onCancelTranslation={NOOP}
      outlineActive={false}
      translationActive
      assistantActive={false}
      onToggleOutline={NOOP}
      onToggleTranslation={NOOP}
      onToggleAssistant={NOOP}
      pageJump={{ current: 1, total: 16 }}
      scale={1}
      onJump={NOOP}
      onScaleChange={NOOP}
      {...overrides}
    />,
  )
}

describe('ReaderToolbar', () => {
  it('puts the 书签 toggle on the left cluster (with 返回 / 标题)', () => {
    renderToolbar()
    const left = screen.getByText('← 图书馆').closest('.reader__toolbar-cluster--left')
    expect(left).not.toBeNull()
    const bookmark = screen.getByRole('button', { name: '书签' })
    expect(left!.contains(bookmark)).toBe(true)
  })

  it('puts page jump and zoom on the center cluster', () => {
    renderToolbar()
    const center = document.querySelector('.reader__toolbar-cluster--center')
    expect(center).not.toBeNull()
    // Page jump input and zoom +/- buttons live in the center.
    expect(center!.querySelector('.reader__page-jump')).not.toBeNull()
    expect(center!.querySelector('.reader__zoom')).not.toBeNull()
  })

  it('puts the engine picker + 翻译全文 + 对照译文 + AI 助手 on the right cluster', () => {
    renderToolbar()
    const right = screen.getByText('Google 翻译（免费）').closest('.reader__toolbar-cluster--right')
    expect(right).not.toBeNull()
    expect(right!.textContent).toContain('翻译全文')
    expect(right!.querySelector('[data-testid="translate-progress"]')).not.toBeNull()
    expect(right!.textContent).toContain('对照译文')
    expect(right!.textContent).toContain('AI 助手')
    expect(right!.textContent).not.toContain('书签')
  })

  it('renders drawer-toggle buttons as pressed/unpressed based on the active props', () => {
    renderToolbar({ outlineActive: true, translationActive: true, assistantActive: false })
    expect(screen.getByRole('button', { name: '书签' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '对照译文' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'AI 助手' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('disables 翻译全文 while a translation job is running', () => {
    const job = { status: 'running' } as unknown as TranslateJob
    renderToolbar({ isTranslating: true, job })
    expect(screen.getByRole('button', { name: '翻译中…' })).toBeDisabled()
  })

  it('shows 重新翻译 when the last job finished', () => {
    const job = { status: 'done' } as unknown as TranslateJob
    renderToolbar({ job })
    expect(screen.getByRole('button', { name: '重新翻译' })).toBeInTheDocument()
  })

  it('emits a force retranslate event from the 强制重建 button', () => {
    const onForceRetranslate = vi.fn()
    renderToolbar({ onForceRetranslate })
    screen.getByRole('button', { name: '强制重建' }).click()
    expect(onForceRetranslate).toHaveBeenCalledTimes(1)
  })

  it('emits the correct toggle events', () => {
    const onToggleOutline = vi.fn()
    const onToggleTranslation = vi.fn()
    const onToggleAssistant = vi.fn()
    renderToolbar({ onToggleOutline, onToggleTranslation, onToggleAssistant })
    screen.getByRole('button', { name: '书签' }).click()
    screen.getByRole('button', { name: '对照译文' }).click()
    screen.getByRole('button', { name: 'AI 助手' }).click()
    expect(onToggleOutline).toHaveBeenCalledTimes(1)
    expect(onToggleTranslation).toHaveBeenCalledTimes(1)
    expect(onToggleAssistant).toHaveBeenCalledTimes(1)
  })
})
