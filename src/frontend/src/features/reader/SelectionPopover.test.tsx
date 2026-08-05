/** Smoke test for the selection popover's three-button menu. */

import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SelectionPopover } from './SelectionPopover'
import type { TextSelection } from './useTextSelection'

const selection: TextSelection = {
  text: 'attention mechanism',
  rect: { top: 100, bottom: 120, left: 200, right: 400 },
  page: 1,
  pageRect: { x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.25 },
}

function renderMenu(onClose = vi.fn(), onSaved = vi.fn()) {
  return render(
    <SelectionPopover
      selection={selection}
      documentId={1}
      context=""
      onClose={onClose}
      onAnnotationSaved={onSaved}
    />,
  )
}

beforeEach(() => {
  // Default stub: translate returns immediately so a stray click does not hang.
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ translated_text: '译文', engine: 'google' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  )
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('SelectionPopover menu', () => {
  it('shows the three actions on first render', () => {
    renderMenu()
    expect(screen.getByRole('button', { name: '高亮' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '批注' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '翻译' })).toBeInTheDocument()
  })

  it('disables annotation actions when the selection has no page', () => {
    render(
      <SelectionPopover
        selection={{ ...selection, page: null, pageRect: null }}
        documentId={1}
        context=""
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByRole('button', { name: '高亮' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '批注' })).toBeDisabled()
  })
})
