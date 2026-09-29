/** Smoke test for the selection popover's three-button menu. */

import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SelectionPopover } from './SelectionPopover'
import type { TextSelection } from '../hooks/useTextSelection'

const selection: TextSelection = {
  text: 'attention mechanism',
  rect: { top: 100, bottom: 120, left: 200, right: 400 },
  page: 1,
  pageRect: { x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.25 },
  lineRects: [[0.1, 0.2, 0.4, 0.25]] as [number, number, number, number][],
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

describe('SelectionPopover undo', () => {
  const created = {
    id: 42,
    page: 1,
    kind: 'highlight',
    color: 'yellow',
    x0: 0.1,
    y0: 0.2,
    x1: 0.4,
    y1: 0.25,
    text: 'attention mechanism',
    note: '',
    created_at: '',
    updated_at: '',
  }

  it('offers 取消高亮 after saving, which deletes the annotation', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    // First call: createAnnotation. Second: deleteAnnotation.
    fetchSpy
      .mockResolvedValueOnce(new Response(JSON.stringify(created), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const onDeleted = vi.fn()
    render(
      <SelectionPopover
        selection={selection}
        documentId={1}
        context=""
        onClose={vi.fn()}
        onAnnotationDeleted={onDeleted}
      />,
    )
    screen.getByRole('button', { name: '高亮' }).click()
    const undo = await screen.findByRole('button', { name: '取消高亮' })
    undo.click()
    await vi.waitFor(() => expect(onDeleted).toHaveBeenCalledWith(42))
    const [deleteUrl, deleteInit] = fetchSpy.mock.calls[1] ?? []
    expect(String(deleteUrl)).toContain('/documents/1/annotations/42')
    expect(deleteInit?.method).toBe('DELETE')
  })

  it('saves one box per selected line alongside the union', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(created), { status: 201 }))
    render(<SelectionPopover selection={selection} documentId={1} context="" onClose={vi.fn()} />)
    screen.getByRole('button', { name: '高亮' }).click()
    await screen.findByRole('button', { name: '取消高亮' })
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))
    expect(body.rects).toEqual(selection.lineRects)
    expect(body).toMatchObject({ x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.25 })
  })
})

describe('SelectionPopover translation source', () => {
  it('names the engine after a phrase translation', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          source_text: 'attention mechanism',
          translated_text: '注意力机制',
          engine: 'google',
          source_lang: 'en',
          target_lang: 'zh-CN',
          cached: false,
        }),
        { status: 200 },
      ),
    )
    render(
      <SelectionPopover
        selection={selection}
        documentId={1}
        context=""
        engine="google"
        engineLabel="Google 翻译（免费）"
        onClose={vi.fn()}
      />,
    )
    screen.getByRole('button', { name: '翻译' }).click()
    expect(await screen.findByText('注意力机制')).toBeInTheDocument()
    expect(screen.getByText('Google 翻译（免费） 翻译')).toBeInTheDocument()
  })

  it('names the dictionary after a word lookup', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          word: 'attention',
          phonetic: '/əˈtenʃn/',
          translation: '注意力',
          definitions: [],
          source: 'FreeDictionary',
          saved: false,
        }),
        { status: 200 },
      ),
    )
    render(
      <SelectionPopover
        selection={{ ...selection, text: 'attention' }}
        documentId={1}
        context=""
        onClose={vi.fn()}
      />,
    )
    screen.getByRole('button', { name: '翻译' }).click()
    expect(await screen.findByText('FreeDictionary')).toBeInTheDocument()
  })
})
