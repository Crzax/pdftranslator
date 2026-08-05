/** Reader toolbar: button alignment, three-cluster layout, drawer toggles. */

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
      onCancelTranslation={NOOP}
      showTranslation
      onToggleTranslation={NOOP}
      drawer="outline"
      drawerOpen={false}
      onToggleDrawer={NOOP}
      pageJump={{ current: 1, total: 16 }}
      scale={1}
      onJump={NOOP}
      onScaleChange={NOOP}
      {...overrides}
    />,
  )
}

describe('ReaderToolbar', () => {
  it('renders the three clusters with the engine picker and translation button in the centre', () => {
    renderToolbar()
    const center = screen.getByText('Google 翻译（免费）').closest('.reader__toolbar-cluster--center')
    expect(center).not.toBeNull()
    expect(center!.textContent).toContain('翻译全文')
    expect(center!.textContent).toContain('引擎')
  })

  it('puts the drawer toggles on the right in the order: 对照译文 / AI 助手 / 书签', () => {
    renderToolbar()
    const right = screen.getByText('AI 助手').closest('.reader__toolbar-cluster--right')
    expect(right).not.toBeNull()
    const labels = ['对照译文', 'AI 助手', '书签']
    labels.forEach((label, index) => {
      const buttons = [...right!.querySelectorAll('button')]
      expect(buttons[index]).toHaveTextContent(label)
    })
  })

  it('disables 翻译全文 while a translation job is running', () => {
    const job = { status: 'running' } as unknown as TranslateJob
    renderToolbar({ isTranslating: true, job })
    const button = screen.getByRole('button', { name: '翻译中…' })
    expect(button).toBeDisabled()
  })

  it('shows 重新翻译 when the last job finished', () => {
    const job = { status: 'done' } as unknown as TranslateJob
    renderToolbar({ job })
    expect(screen.getByRole('button', { name: '重新翻译' })).toBeInTheDocument()
  })

  it('highlights the active drawer toggle', () => {
    renderToolbar({ drawer: 'assistant', drawerOpen: true })
    const aiButton = screen.getByRole('button', { name: 'AI 助手' })
    expect(aiButton).toHaveClass('active')
  })

  it('emits drawer-toggle events with the correct panel id', () => {
    const onToggleDrawer = vi.fn()
    renderToolbar({ onToggleDrawer })
    screen.getByRole('button', { name: '书签' }).click()
    screen.getByRole('button', { name: 'AI 助手' }).click()
    expect(onToggleDrawer).toHaveBeenNthCalledWith(1, 'outline')
    expect(onToggleDrawer).toHaveBeenNthCalledWith(2, 'assistant')
  })
})
