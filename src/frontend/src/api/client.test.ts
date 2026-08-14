import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as api from './client'
import { ApiError } from './client'
import type { AskEvent } from './types'

const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** A ReadableStream that emits the given chunks as UTF-8 bytes. */
function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, { status: 200 })
}

const sseFrame = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`

describe('request handling', () => {
  it('sends JSON with the right content type', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 1 }))
    await api.updateDocument(1, { title: '新标题' })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('/api/documents/1')
    expect(init.method).toBe('PATCH')
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/json' })
    expect(JSON.parse(init.body)).toEqual({ title: '新标题' })
  })

  it('omits the JSON content type for uploads so the boundary is set by the browser', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 1 }))
    await api.uploadDocument(new File(['%PDF-'], 'a.pdf', { type: 'application/pdf' }))

    const [, init] = fetchMock.mock.calls[0]!
    expect(init.body).toBeInstanceOf(FormData)
    expect(init.headers).not.toHaveProperty('Content-Type')
  })

  it('surfaces the backend detail message', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: '仅支持 PDF 文件' }, 400))
    await expect(api.getDocument(1)).rejects.toThrow('仅支持 PDF 文件')
  })

  it('flattens FastAPI validation errors', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ detail: [{ msg: '字段过长' }, { msg: '必须为正数' }] }, 422),
    )
    await expect(api.getDocument(1)).rejects.toThrow('字段过长；必须为正数')
  })

  it('falls back to a readable message for a non-JSON error', async () => {
    fetchMock.mockResolvedValue(new Response('<html>502</html>', { status: 502 }))
    await expect(api.getDocument(1)).rejects.toThrow('请求失败（HTTP 502）')
  })

  it('exposes the status code on the error', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: '不存在' }, 404))
    await expect(api.getDocument(9)).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
    })
  })

  it('handles a 204 with no body', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    await expect(api.deleteDocument(1)).resolves.toBeUndefined()
  })
})

describe('query building', () => {
  it('omits empty parameters instead of sending blanks', async () => {
    fetchMock.mockResolvedValue(jsonResponse([]))
    await api.listDocuments('')
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/documents')
  })

  it('encodes search terms', async () => {
    fetchMock.mockResolvedValue(jsonResponse([]))
    await api.listDocuments('注意力 attention')
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/documents?q=%E6%B3%A8%E6%84%8F%E5%8A%9B+attention')
  })

  it('maps camelCase options to the API snake_case names', async () => {
    fetchMock.mockResolvedValue(jsonResponse([]))
    await api.listVocabulary({ documentId: 3, maxFamiliarity: 2 })
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/vocabulary?document_id=3&max_familiarity=2')
  })

  it('passes block filters through', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ document_id: 1, page: 2, blocks: [] }))
    await api.getBlocks(1, { page: 2, engine: 'google', targetLang: 'zh-CN' })
    expect(fetchMock.mock.calls[0]![0]).toBe(
      '/api/documents/1/blocks?page=2&engine=google&target_lang=zh-CN',
    )
  })

  it('unwraps the blocks array from the page response', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ document_id: 1, page: 0, blocks: [{ id: 5 }, { id: 6 }] }),
    )
    expect(await api.getBlocks(1)).toEqual([{ id: 5 }, { id: 6 }])
  })
})

describe('askAssistant streaming', () => {
  it('parses each SSE frame into an event', async () => {
    fetchMock.mockResolvedValue(
      streamResponse([
        sseFrame({ type: 'citations', citations: [{ block_id: 1, page: 2, snippet: 's' }] }),
        sseFrame({ type: 'delta', text: '第一段' }),
        sseFrame({ type: 'delta', text: '第二段' }),
        sseFrame({ type: 'done', content: '第一段第二段', citations: [] }),
        'data: [DONE]\n\n',
      ]),
    )

    const events: AskEvent[] = []
    await api.askAssistant(1, '问题', (event) => events.push(event))

    expect(events.map((e) => e.type)).toEqual(['citations', 'delta', 'delta', 'done'])
    expect(events[1]).toEqual({ type: 'delta', text: '第一段' })
  })

  it('reassembles frames split across network chunks', async () => {
    // A frame arriving in two pieces must not be dropped or double-parsed.
    fetchMock.mockResolvedValue(
      streamResponse(['data: {"type":"delta","te', 'xt":"拼接"}\n\n', 'data: [DONE]\n\n']),
    )
    const events: AskEvent[] = []
    await api.askAssistant(1, '问题', (event) => events.push(event))
    expect(events).toEqual([{ type: 'delta', text: '拼接' }])
  })

  it('handles several frames in one chunk', async () => {
    fetchMock.mockResolvedValue(
      streamResponse([sseFrame({ type: 'delta', text: 'a' }) + sseFrame({ type: 'delta', text: 'b' })]),
    )
    const events: AskEvent[] = []
    await api.askAssistant(1, '问题', (event) => events.push(event))
    expect(events).toHaveLength(2)
  })

  it('skips a malformed frame without losing the rest', async () => {
    fetchMock.mockResolvedValue(
      streamResponse(['data: {not json}\n\n', sseFrame({ type: 'delta', text: '仍然到达' })]),
    )
    const events: AskEvent[] = []
    await api.askAssistant(1, '问题', (event) => events.push(event))
    expect(events).toEqual([{ type: 'delta', text: '仍然到达' }])
  })

  it('forwards error events emitted by the backend', async () => {
    fetchMock.mockResolvedValue(
      streamResponse([sseFrame({ type: 'error', message: '尚未配置 AI 接口' })]),
    )
    const events: AskEvent[] = []
    await api.askAssistant(1, '问题', (event) => events.push(event))
    expect(events[0]).toEqual({ type: 'error', message: '尚未配置 AI 接口' })
  })

  it('throws when the request itself fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ detail: '文档不存在' }, 404))
    await expect(api.askAssistant(9, '问题', () => {})).rejects.toThrow(ApiError)
  })

  it('sends the question and top_k in the body', async () => {
    fetchMock.mockResolvedValue(streamResponse(['data: [DONE]\n\n']))
    await api.askAssistant(3, '核心方法是什么', () => {}, { topK: 10 })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('/api/documents/3/assistant/ask')
    expect(JSON.parse(init.body)).toEqual({ question: '核心方法是什么', top_k: 10, images: [] })
  })
})

describe('documentFileUrl', () => {
  it('points at the backend file endpoint pdf.js loads', () => {
    expect(api.documentFileUrl(42)).toBe('/api/documents/42/file')
  })
})
