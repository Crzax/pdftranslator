/** Shared API types, mirroring the backend schemas. */

export type ParseStatus = 'pending' | 'parsing' | 'ready' | 'failed'
export type TranslateStatus = 'none' | 'queued' | 'running' | 'done' | 'failed'
export type BlockKind = 'heading' | 'paragraph' | 'caption' | 'formula' | 'reference'

export interface DocumentSummary {
  id: number
  title: string
  filename: string
  file_size: number
  page_count: number
  author: string | null
  parse_status: ParseStatus
  parse_error: string | null
  translate_status: TranslateStatus
  translated_blocks: number
  translate_error: string | null
  translate_engine: string | null
  target_lang: string | null
  last_read_page: number
  last_opened_at: string | null
  created_at: string
}

export interface DocumentDetail extends DocumentSummary {
  block_total: number
}

/** A paragraph with page-normalised coordinates (0..1) and its translation. */
export interface Block {
  id: number
  page: number
  index: number
  text: string
  kind: BlockKind
  x0: number
  y0: number
  x1: number
  y1: number
  translation: string | null
}

export interface PageBlocks {
  document_id: number
  page: number
  blocks: Block[]
}

export interface TranslateJob {
  document_id: number
  status: TranslateStatus
  translated_blocks: number
  block_total: number
  engine: string | null
  target_lang: string | null
  error: string | null
}

export interface TranslateTextResult {
  source_text: string
  translated_text: string
  engine: string
  source_lang: string
  target_lang: string
  cached: boolean
}

export interface Engine {
  name: string
  label: string
  kind: 'free' | 'ai'
  available: boolean
  detail: string
}

export interface Definition {
  pos: string
  meaning: string
  examples: string[]
}

export interface Lookup {
  word: string
  phonetic: string | null
  translation: string
  definitions: Definition[]
  source: string
  saved: boolean
}

export interface VocabularyEntry {
  id: number
  word: string
  translation: string
  phonetic: string | null
  definitions: Definition[]
  context: string
  note: string
  document_id: number | null
  document_title: string | null
  page: number | null
  review_count: number
  familiarity: number
  last_reviewed_at: string | null
  created_at: string
}

export interface Citation {
  block_id: number
  page: number
  snippet: string
}

export interface ChatMessage {
  id: number
  role: 'user' | 'assistant'
  content: string
  /** Chain-of-thought of the assistant's answer, if the model produced any. */
  reasoning?: string
  /** Images (base64 data URLs) the user attached to this question. */
  images?: string[]
  citations: Citation[]
  created_at: string
}

export interface DocumentSummaryText {
  document_id: number
  summary: string
  model: string
  cached: boolean
}

export interface AppSettings {
  default_engine: string
  default_target_lang: string
  ai_base_url: string
  ai_model: string
  ai_key_set: boolean
  /** "Name: value" lines for gateways that need custom headers. */
  ai_extra_headers: string
  ai_auth_scheme: 'bearer' | 'none'
  proxy: string | null
  /** Whether an admin granted this account the shared global AI config. */
  allow_global_ai: boolean
  /** Whether the account opts into the shared global AI config. */
  use_global_ai: boolean
}

export interface SearchHit {
  block_id: number
  page: number
  score: number
  snippet: string
}

/** Streaming events emitted by the assistant's ask endpoint. */
export type AskEvent =
  | { type: 'citations'; citations: Citation[] }
  | { type: 'reasoning'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; content: string; citations: Citation[] }
  | { type: 'error'; message: string }
