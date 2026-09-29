/** Typed API client. One place that knows about HTTP, so views stay declarative. */

import type {
  AppSettings,
  AskEvent,
  Block,
  ChatMessage,
  DocumentDetail,
  DocumentSummary,
  DocumentSummaryText,
  Engine,
  Lookup,
  PageBlocks,
  SearchHit,
  TranslateJob,
  TranslateTextResult,
  VocabularyEntry,
} from './types'

const BASE = '/api'

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...init?.headers,
    },
  })

  if (!response.ok) {
    // An expired session should send the user back to the login screen rather
    // than surface as an unexplained failure in whatever view they were using.
    if (response.status === 401 && !path.startsWith('/auth/')) {
      window.dispatchEvent(new Event('pdft:unauthorized'))
    }
    throw new ApiError(await errorMessage(response), response.status)
  }
  if (response.status === 204) {
    return undefined as T
  }
  return response.json() as Promise<T>
}

/** Extract the backend's `detail`, falling back to a readable status message. */
async function errorMessage(response: Response): Promise<string> {
  try {
    const body = await response.json()
    const detail = body?.detail
    if (typeof detail === 'string') return detail
    // FastAPI validation errors arrive as a list of per-field objects.
    if (Array.isArray(detail)) {
      return detail.map((d) => d?.msg ?? JSON.stringify(d)).join('；')
    }
  } catch {
    /* fall through to the generic message */
  }
  return `请求失败（HTTP ${response.status}）`
}

function query(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, String(value))
    }
  }
  const encoded = search.toString()
  return encoded ? `?${encoded}` : ''
}

// --- auth ------------------------------------------------------------------

export interface AuthStatus {
  /** Always true for this multi-user app. */
  required: boolean
  authenticated: boolean
  is_admin: boolean
}

export const getAuthStatus = () => request<AuthStatus>('/auth/status')

export const login = (username: string, password: string) =>
  request<AuthStatus>('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  })

export const register = (
  username: string,
  password: string,
  email?: string,
  code?: string,
  challengeId?: number,
  answer?: string,
) =>
  request<AuthStatus>('/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      username,
      password,
      email: email ?? '',
      code: code ?? '',
      challenge_id: challengeId ?? null,
      answer: answer ?? '',
    }),
  })

/** Fetch an arithmetic human-check; answer it before calling the gated mails. */
export const fetchCaptcha = () => request<{ challenge_id: number; expression: string }>('/auth/captcha')

export const requestEmailCode = (email: string, challengeId: number, answer: string) =>
  request<void>('/auth/request-code', {
    method: 'POST',
    body: JSON.stringify({ email, challenge_id: challengeId, answer }),
  })

export const requestPasswordReset = (email: string, challengeId: number, answer: string) =>
  request<void>('/auth/forgot', {
    method: 'POST',
    body: JSON.stringify({ email, challenge_id: challengeId, answer }),
  })

export const resetPassword = (token: string, password: string) =>
  request<AuthStatus>('/auth/reset', {
    method: 'POST',
    body: JSON.stringify({ token, password }),
  })

export const changePassword = (oldPassword: string, newPassword: string) =>
  request<void>('/auth/change-password', {
    method: 'POST',
    body: JSON.stringify({ old_password: oldPassword, new_password: newPassword }),
  })

// --- annotations (highlights and notes) -------------------------------------

export interface Annotation {
  id: number
  page: number
  kind: 'highlight' | 'note'
  color: string
  x0: number
  y0: number
  x1: number
  y1: number
  /** Per-line [x0, y0, x1, y1] boxes; empty for highlights saved before them. */
  rects: [number, number, number, number][]
  text: string
  note: string
  created_at: string
  updated_at: string
}

export interface AnnotationIn {
  page: number
  kind: 'highlight' | 'note'
  color?: string
  x0: number
  y0: number
  x1: number
  y1: number
  rects?: [number, number, number, number][]
  text?: string
  note?: string
}

export const listAnnotations = (documentId: number) =>
  request<Annotation[]>(`/documents/${documentId}/annotations`)

export const createAnnotation = (documentId: number, payload: AnnotationIn) =>
  request<Annotation>(`/documents/${documentId}/annotations`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })

export const deleteAnnotation = (documentId: number, annotationId: number) =>
  request<void>(`/documents/${documentId}/annotations/${annotationId}`, {
    method: 'DELETE',
  })

export const logout = () => request<void>('/auth/logout', { method: 'POST' })

// --- admin ------------------------------------------------------------------

export interface AdminUser {
  id: number
  username: string
  role: 'admin' | 'user'
  is_active: boolean
  allow_global_ai: boolean
  document_count: number
  created_at: string
}

export interface GlobalConfig {
  registration_open: boolean
  default_engine: string
  default_target_lang: string
  ai_base_url: string
  ai_model: string
  ai_key_set: boolean
  ai_extra_headers: string
  ai_auth_scheme: string
}

export const listAdminUsers = () => request<AdminUser[]>('/admin/users')

export const createAdminUser = (payload: { username: string; password: string; role?: string }) =>
  request<AdminUser>('/admin/users', { method: 'POST', body: JSON.stringify(payload) })

export const updateAdminUser = (
  id: number,
  patch: { is_active?: boolean; role?: string; allow_global_ai?: boolean },
) => request<AdminUser>(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(patch) })

export const deleteAdminUser = (id: number) =>
  request<void>(`/admin/users/${id}`, { method: 'DELETE' })

export const getGlobalConfig = () => request<GlobalConfig>('/admin/config')
export const updateGlobalConfig = (patch: Partial<GlobalConfig> & { ai_api_key?: string }) =>
  request<GlobalConfig>('/admin/config', { method: 'PUT', body: JSON.stringify(patch) })

// --- library ---------------------------------------------------------------

export const listDocuments = (q?: string) =>
  request<DocumentSummary[]>(`/documents${query({ q })}`)

export const getDocument = (id: number) => request<DocumentDetail>(`/documents/${id}`)

export function uploadDocument(file: File): Promise<DocumentDetail> {
  const form = new FormData()
  form.append('file', file)
  return request<DocumentDetail>('/documents', { method: 'POST', body: form })
}

export const updateDocument = (id: number, patch: { title?: string; last_read_page?: number }) =>
  request<DocumentSummary>(`/documents/${id}`, { method: 'PATCH', body: JSON.stringify(patch) })

export const deleteDocument = (id: number) =>
  request<void>(`/documents/${id}`, { method: 'DELETE' })

export const reparseDocument = (id: number) =>
  request<DocumentDetail>(`/documents/${id}/reparse`, { method: 'POST' })

/** URL pdf.js loads the original file from. */
export const documentFileUrl = (id: number) => `${BASE}/documents/${id}/file`

// --- blocks & translation --------------------------------------------------

export async function getBlocks(
  id: number,
  options: { page?: number; engine?: string; targetLang?: string } = {},
): Promise<Block[]> {
  const body = await request<PageBlocks>(
    `/documents/${id}/blocks${query({
      page: options.page,
      engine: options.engine,
      target_lang: options.targetLang,
    })}`,
  )
  return body.blocks
}

export const startTranslation = (
  id: number,
  options: { engine?: string; target_lang?: string; force?: boolean } = {},
) =>
  request<TranslateJob>(`/documents/${id}/translate`, {
    method: 'POST',
    body: JSON.stringify(options),
  })

export const getTranslationJob = (id: number) =>
  request<TranslateJob>(`/documents/${id}/translate`)

export const cancelTranslation = (id: number) =>
  request<TranslateJob>(`/documents/${id}/translate`, { method: 'DELETE' })

export const translateText = (payload: {
  text: string
  engine?: string
  target_lang?: string
}) => request<TranslateTextResult>('/translate', { method: 'POST', body: JSON.stringify(payload) })

// --- engines & settings ----------------------------------------------------

export const listEngines = () => request<Engine[]>('/engines')
export const getSettings = () => request<AppSettings>('/settings')
export const updateSettings = (patch: Partial<AppSettings> & { ai_api_key?: string }) =>
  request<AppSettings>('/settings', { method: 'PUT', body: JSON.stringify(patch) })

// --- vocabulary ------------------------------------------------------------

export const lookupWord = (word: string, context = '', engine?: string) =>
  request<Lookup>(`/vocabulary/lookup${query({ word, context, engine })}`)

/** Translate one paragraph on demand, instead of the whole document. */
export const translateBlock = (
  documentId: number,
  blockId: number,
  options: { engine?: string; target_lang?: string; force?: boolean } = {},
) =>
  request<Block>(`/documents/${documentId}/blocks/${blockId}/translate`, {
    method: 'POST',
    body: JSON.stringify(options),
  })

export const listVocabulary = (
  options: { q?: string; documentId?: number; maxFamiliarity?: number } = {},
) =>
  request<VocabularyEntry[]>(
    `/vocabulary${query({
      q: options.q,
      document_id: options.documentId,
      max_familiarity: options.maxFamiliarity,
    })}`,
  )

export const saveWord = (payload: {
  word: string
  translation?: string
  phonetic?: string | null
  definitions?: { pos: string; meaning: string; examples: string[] }[]
  context?: string
  note?: string
  document_id?: number
  page?: number
}) => request<VocabularyEntry>('/vocabulary', { method: 'POST', body: JSON.stringify(payload) })

export const updateWord = (
  id: number,
  patch: { translation?: string; note?: string; familiarity?: number; mark_reviewed?: boolean },
) => request<VocabularyEntry>(`/vocabulary/${id}`, { method: 'PATCH', body: JSON.stringify(patch) })

export const deleteWord = (id: number) => request<void>(`/vocabulary/${id}`, { method: 'DELETE' })

// --- assistant -------------------------------------------------------------

export const getDocumentSummary = (
  id: number,
  options: { force?: boolean; cachedOnly?: boolean } = {},
) =>
  request<DocumentSummaryText>(
    `/documents/${id}/assistant/summary${query({
      force: options.force,
      cached_only: options.cachedOnly,
    })}`,
  )

export type SummaryStreamEvent =
  | { type: 'cached'; summary: string; model: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; content: string; model: string }
  | { type: 'error'; message: string }

/**
 * Generate a document summary, streaming `delta` events as the text arrives.
 *
 * Same fetch + manual SSE parse as `askAssistant`: a POST body rules out
 * EventSource. Reused so the summary renders incrementally instead of after the
 * model finishes generating.
 */
export async function streamDocumentSummary(
  id: number,
  onEvent: (event: SummaryStreamEvent) => void,
  options: { signal?: AbortSignal; force?: boolean } = {},
): Promise<void> {
  const response = await fetch(
    `${BASE}/documents/${id}/assistant/summary/stream${options.force ? '?force=true' : ''}`,
    {
      method: 'POST',
      signal: options.signal,
    },
  )
  if (!response.ok) {
    throw new ApiError(await errorMessage(response), response.status)
  }
  if (!response.body) {
    throw new ApiError('浏览器不支持流式响应', 500)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const frames = buffer.split('\n\n')
    buffer = frames.pop() ?? ''
    for (const frame of frames) {
      const payload = frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('')
      if (!payload || payload === '[DONE]') continue
      try {
        onEvent(JSON.parse(payload) as SummaryStreamEvent)
      } catch {
        // A malformed frame should not abort the summary.
      }
    }
  }
}

export const getChatHistory = (id: number) =>
  request<ChatMessage[]>(`/documents/${id}/assistant/history`)

export const clearChatHistory = (id: number) =>
  request<void>(`/documents/${id}/assistant/history`, { method: 'DELETE' })

export const searchDocument = (id: number, q: string, topK = 8) =>
  request<SearchHit[]>(`/documents/${id}/assistant/search${query({ q, top_k: topK })}`)

/**
 * Ask the assistant, invoking `onEvent` for each streamed event.
 *
 * Uses fetch + a manual SSE parse rather than EventSource, because the question
 * is sent as a POST body and EventSource is GET-only.
 */
export async function askAssistant(
  id: number,
  question: string,
  onEvent: (event: AskEvent) => void,
  options: { topK?: number; signal?: AbortSignal; images?: string[] } = {},
): Promise<void> {
  const response = await fetch(`${BASE}/documents/${id}/assistant/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, top_k: options.topK ?? 6, images: options.images ?? [] }),
    signal: options.signal,
  })
  if (!response.ok) {
    throw new ApiError(await errorMessage(response), response.status)
  }
  if (!response.body) {
    throw new ApiError('浏览器不支持流式响应', 500)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    // SSE frames are separated by a blank line; a partial frame stays buffered.
    const frames = buffer.split('\n\n')
    buffer = frames.pop() ?? ''
    for (const frame of frames) {
      const payload = frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('')
      if (!payload || payload === '[DONE]') continue
      try {
        onEvent(JSON.parse(payload) as AskEvent)
      } catch {
        // A malformed frame should not abort an otherwise good answer.
      }
    }
  }
}
