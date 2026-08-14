import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AssistantPanel } from './AssistantPanel'

const fetchMock = vi.fn()

const sseFrame = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }),
    { status: 200 },
  )
}

beforeEach(() => {
  fetchMock.mockReset()
  // jsdom lacks these scroll helpers; stub them so the auto-scroll effect runs.
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value: vi.fn(),
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  })
  // History + cached summary return empty; the ask endpoint streams a done frame
  // so a real send completes instead of hanging.
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/assistant/ask')) {
      return Promise.resolve(
        streamResponse([sseFrame({ type: 'done', content: '', model: 'test' })]),
      )
    }
    if (url.includes('/assistant/history')) {
      return Promise.resolve(jsonResponse([]))
    }
    if (url.includes('/assistant/summary')) {
      return Promise.resolve(jsonResponse({ summary: '' }))
    }
    return Promise.resolve(jsonResponse({}))
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function renderPanel() {
  render(<AssistantPanel documentId={1} onJumpToBlock={() => {}} />)
  return screen.getByPlaceholderText('针对这篇文档提问，Enter 发送，Shift+Enter 换行') as HTMLTextAreaElement
}

const askCalls = () =>
  fetchMock.mock.calls.filter(([, init]) => String(init?.method ?? 'GET') === 'POST')

describe('AssistantPanel composer IME handling', () => {
  it('does not send while confirming an IME candidate with Enter', async () => {
    const textarea = renderPanel()
    fireEvent.change(textarea, { target: { value: '你好' } })

    // Enter committed by the input method: `isComposing` is true.
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true })

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(askCalls()).toHaveLength(0)
    // The text stays in the box, ready to be sent later.
    expect(textarea.value).toBe('你好')
  })

  it('sends on a plain Enter (not composing)', async () => {
    const textarea = renderPanel()
    fireEvent.change(textarea, { target: { value: '你好' } })

    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: false })

    await waitFor(() => expect(askCalls().length).toBeGreaterThan(0))
    const body = String(askCalls()[0]?.[1]?.body ?? '')
    expect(body).toContain('你好')
  })
})

describe('AssistantPanel copy', () => {
  it('copies an assistant answer as markdown source', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/assistant/history')) {
        return Promise.resolve(
          jsonResponse([
            { id: 1, role: 'user', content: '问题', citations: [], created_at: '' },
            { id: 2, role: 'assistant', content: '**答案** \\( x \\)', citations: [], created_at: '' },
          ]),
        )
      }
      return Promise.resolve(jsonResponse({ summary: '' }))
    })

    renderPanel()
    const copy = await waitFor(() => screen.getByRole('button', { name: '复制' }))
    fireEvent.click(copy)

    // The clipboard gets the raw markdown, not the rendered KaTeX text.
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('**答案** \\( x \\)'))
  })
})

describe('AssistantPanel error handling', () => {
  it('shows a dismissible error and clears it without re-entering', async () => {
    // The ask endpoint streams an error frame so the panel surfaces it.
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/assistant/ask')) {
        return Promise.resolve(
          streamResponse([sseFrame({ type: 'error', message: 'network error' })]),
        )
      }
      if (url.includes('/assistant/history')) {
        return Promise.resolve(jsonResponse([]))
      }
      return Promise.resolve(jsonResponse({}))
    })

    const textarea = renderPanel()
    fireEvent.change(textarea, { target: { value: '你好' } })
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: false })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('network error')
    expect(screen.getByRole('button', { name: '知道了' })).toBeInTheDocument()

    // Dismissing clears the error; it should not reappear on its own.
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })
})
