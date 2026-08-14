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
  return screen.getByPlaceholderText('针对这篇文档提问，Enter 发送，Shift+Enter 换行；可直接粘贴图片') as HTMLTextAreaElement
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

describe('AssistantPanel image attachments', () => {
  it('attaches pasted images and sends them as an array', async () => {
    const textarea = renderPanel()
    let counter = 0
    const readAsDataUrl = vi
      .spyOn(FileReader.prototype, 'readAsDataURL')
      .mockImplementation(function (this: FileReader) {
        counter += 1
        Object.defineProperty(this, 'result', { value: `data:image/png;base64,${counter}` })
        this.onload?.(new ProgressEvent('load') as ProgressEvent<FileReader>)
      })

    const paste = (data: string) =>
      fireEvent.paste(textarea, {
        clipboardData: {
          items: [{ type: 'image/png', getAsFile: () => new File([data], 'x.png', { type: 'image/png' }) }],
          files: [],
          types: ['Files'],
        },
      })
    paste('a')
    paste('b')

    // Two previews appear.
    expect(await screen.findByAltText('待提问图片 1')).toBeInTheDocument()
    expect(screen.getByAltText('待提问图片 2')).toBeInTheDocument()

    fireEvent.change(textarea, { target: { value: '看图' } })
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: false })

    await waitFor(() => expect(askCalls().length).toBeGreaterThan(0))
    const body = JSON.parse(String(askCalls()[0]?.[1]?.body ?? '{}'))
    expect(body.images).toEqual(['data:image/png;base64,1', 'data:image/png;base64,2'])
    expect(body.question).toBe('看图')
    readAsDataUrl.mockRestore()
  })

  it('can remove one attached image without removing the others', async () => {
    renderPanel()
    let counter = 0
    vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (
      this: FileReader,
    ) {
      counter += 1
      Object.defineProperty(this, 'result', { value: `data:image/png;base64,${counter}` })
      this.onload?.(new ProgressEvent('load') as ProgressEvent<FileReader>)
    })

    const textarea = screen.getByPlaceholderText(
      '针对这篇文档提问，Enter 发送，Shift+Enter 换行；可直接粘贴图片',
    )
    const paste = (data: string) =>
      fireEvent.paste(textarea, {
        clipboardData: {
          items: [{ type: 'image/png', getAsFile: () => new File([data], 'x.png', { type: 'image/png' }) }],
          files: [],
          types: ['Files'],
        },
      })
    paste('a')
    paste('b')
    expect(await screen.findByAltText('待提问图片 1')).toBeInTheDocument()

    // Remove the first image; the remaining one re-indexes to 1.
    const removeButtons = screen.getAllByTitle('移除图片')
    fireEvent.click(removeButtons[0] as HTMLElement)
    expect(screen.queryByAltText('待提问图片 2')).toBeNull()
    expect(screen.getByAltText('待提问图片 1')).toBeInTheDocument()
  })

  it('renders the user images inside the question bubble from history', async () => {
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/assistant/history')) {
        return Promise.resolve(
          jsonResponse([
            {
              id: 1,
              role: 'user',
              content: '看图',
              images: ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'],
              citations: [],
              created_at: '',
            },
          ]),
        )
      }
      return Promise.resolve(jsonResponse({ summary: '' }))
    })

    renderPanel()
    const imgs = await screen.findAllByAltText('提问图片')
    expect(imgs).toHaveLength(2)
    expect(imgs[0]).toHaveAttribute('src', 'data:image/png;base64,AAAA')
    expect(imgs[1]).toHaveAttribute('src', 'data:image/png;base64,BBBB')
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

describe('AssistantPanel reasoning block', () => {
  it('keeps reasoning open while streaming and the user can toggle it', async () => {
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/assistant/ask')) {
        return Promise.resolve(
          streamResponse([
            sseFrame({ type: 'reasoning', text: '考虑中' }),
            sseFrame({ type: 'delta', text: '答案' }),
            sseFrame({ type: 'done', content: '答案', citations: [] }),
          ]),
        )
      }
      if (url.includes('/assistant/history')) {
        return Promise.resolve(jsonResponse([]))
      }
      return Promise.resolve(jsonResponse({ summary: '' }))
    })

    const textarea = renderPanel()
    fireEvent.change(textarea, { target: { value: '问' } })
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: false })

    // Reasoning block is rendered with open=open during streaming.
    const details = await screen.findByText('思考过程（生成中…）')
    const block = details.closest('details') as HTMLDetailsElement
    expect(block.open).toBe(true)
    expect(block.dataset.thinking).toBe('open')

    // When done arrives, the panel clears streaming and history reloads, so
    // the persisted message renders the block collapsed (`thinking=false`).
    await waitFor(() => expect(screen.queryByText('思考过程（生成中…）')).toBeNull())
  })

  it('renders a collapsed reasoning block from history and lets the user expand it', async () => {
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/assistant/history')) {
        return Promise.resolve(
          jsonResponse([
            { id: 1, role: 'assistant', content: '答案', reasoning: '思考内容', citations: [] },
          ]),
        )
      }
      return Promise.resolve(jsonResponse({ summary: '' }))
    })

    renderPanel()

    // The collapsed block shows the summary label; its content is hidden.
    const summary = await screen.findByText('思考过程')
    const details = summary.closest('details') as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(details.dataset.thinking).toBe('closed')
    const thinkingText = details.querySelector('.assistant__reasoning-body') as HTMLElement
    expect(thinkingText.textContent).toContain('思考内容')
    // Hidden because the <details> is collapsed.
    expect(thinkingText.closest('details')?.open).toBe(false)

    // Clicking expands it to reveal the chain-of-thought.
    fireEvent.click(summary)
    expect(details.open).toBe(true)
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
