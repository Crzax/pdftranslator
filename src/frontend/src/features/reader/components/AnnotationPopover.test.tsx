/** Annotation card: shows the annotated text and deletes on demand. */

import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Annotation } from '@/api/client'
import { AnnotationPopover } from './AnnotationPopover'

const annotation: Annotation = {
  id: 7,
  page: 3,
  kind: 'highlight',
  color: 'yellow',
  x0: 0.1,
  y0: 0.2,
  x1: 0.4,
  y1: 0.25,
  rects: [],
  text: 'the quick brown fox',
  note: '',
  created_at: '',
  updated_at: '',
}

function renderCard(overrides: Partial<Parameters<typeof AnnotationPopover>[0]> = {}) {
  return render(
    <AnnotationPopover
      annotation={annotation}
      anchor={{ x: 100, y: 100 }}
      documentId={1}
      onClose={vi.fn()}
      onDeleted={vi.fn()}
      {...overrides}
    />,
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('AnnotationPopover', () => {
  it('shows the annotated text and a 取消高亮 action', () => {
    renderCard()
    expect(screen.getByText('the quick brown fox')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消高亮' })).toBeInTheDocument()
  })

  it('shows the note and 删除批注 for a note annotation', () => {
    renderCard({
      annotation: { ...annotation, kind: 'note', note: '这里是重点' },
    })
    expect(screen.getByText('这里是重点')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '删除批注' })).toBeInTheDocument()
  })

  it('deletes through the API and reports back', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }))
    const onDeleted = vi.fn()
    const onClose = vi.fn()
    renderCard({ onDeleted, onClose })
    screen.getByRole('button', { name: '取消高亮' }).click()
    await vi.waitFor(() => expect(onDeleted).toHaveBeenCalledWith(7))
    expect(onClose).toHaveBeenCalled()
    const [url, init] = fetchSpy.mock.calls[0] ?? []
    expect(String(url)).toContain('/documents/1/annotations/7')
    expect(init?.method).toBe('DELETE')
  })

  it('surfaces a delete failure instead of closing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ detail: 'boom' }), { status: 500 }),
    )
    const onClose = vi.fn()
    renderCard({ onClose })
    screen.getByRole('button', { name: '取消高亮' }).click()
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
    expect(onClose).not.toHaveBeenCalled()
  })
})
