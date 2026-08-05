/**
 * Small, self-contained controls that the reader toolbar composes.
 *
 * Each control is purely presentational: it owns its own draft input state
 * (so a half-typed "75" doesn't bounce back through the parent on every
 * keystroke) and calls a single onChange/onJump callback when the value
 * is actually committed.
 */

import { useState } from 'react'

import type { Engine } from '@/api/types'

// --- engine picker ----------------------------------------------------------

/** Engine dropdown, with the label inline so it sits on a single line in the toolbar. */
export function EnginePicker({
  engines,
  value,
  onChange,
}: {
  engines: Engine[]
  value: string
  onChange: (name: string) => void
}) {
  return (
    <label className="reader__inline-field">
      <span>引擎</span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-label="翻译引擎"
      >
        {engines.map((item) => (
          <option key={item.name} value={item.name} disabled={!item.available}>
            {item.label}
            {item.available ? '' : '（不可用）'}
          </option>
        ))}
      </select>
    </label>
  )
}

// --- page jump --------------------------------------------------------------

/** "current / total" with an input that jumps to a typed page. */
export function PageJump({
  current,
  total,
  onJump,
}: {
  current: number
  total: number
  onJump: (page: number) => void
}) {
  const [draft, setDraft] = useState('')
  function commit() {
    const value = Number(draft)
    if (Number.isFinite(value) && value >= 1 && value <= total) onJump(value)
    setDraft('')
  }
  return (
    <form
      className="reader__page-jump"
      onSubmit={(event) => {
        event.preventDefault()
        commit()
      }}
    >
      <input
        type="text"
        inputMode="numeric"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        placeholder={String(current)}
        aria-label="跳到第几页"
        size={3}
      />
      <span className="reader__page-jump-total">/ {total}</span>
    </form>
  )
}

// --- zoom controls ----------------------------------------------------------

interface ZoomControlsProps {
  scale: number
  /** 0 < min <= scale <= max, where 1 means 100%. */
  onChange: (next: number) => void
  min?: number
  max?: number
  step?: number
}

/** Zoom with −/+, a percent input, and double-click to reset. */
export function ZoomControls({
  scale,
  onChange,
  min = 0.5,
  max = 4,
  step = 0.05,
}: ZoomControlsProps) {
  const [draft, setDraft] = useState('')
  const next = (current: number): number =>
    Math.min(max, Math.round((current + step) * 100) / 100)
  const previous = (current: number): number =>
    Math.max(min, Math.round((current - step) * 100) / 100)
  function commit() {
    const value = Number(draft)
    if (Number.isFinite(value) && value > 0) {
      const clamped = Math.max(min, Math.min(max, value / 100))
      onChange(Math.round(clamped * 100) / 100)
    }
    setDraft('')
  }
  return (
    <div className="reader__zoom" title="Ctrl/⌘ + 滚轮，或 Ctrl/⌘ 加 +/-/0">
      <button type="button" aria-label="缩小" onClick={() => onChange(previous(scale))}>
        −
      </button>
      <input
        type="text"
        inputMode="numeric"
        className="reader__zoom-value"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => event.key === 'Enter' && (event.target as HTMLInputElement).blur()}
        onDoubleClick={() => onChange(1)}
        placeholder={`${Math.round(scale * 100)}%`}
        aria-label="缩放百分比"
        size={5}
      />
      <button type="button" aria-label="放大" onClick={() => onChange(next(scale))}>
        ＋
      </button>
    </div>
  )
}
