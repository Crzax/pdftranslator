/**
 * The AI assistant panel: document summary plus a grounded chat.
 *
 * Answers stream in, so the reply is rendered incrementally from delta events.
 * Citations are clickable and jump the reader to the cited paragraph.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import * as api from '@/api/client'
import type { ChatMessage, Citation } from '@/api/types'
import { useSplitter } from '@/features/reader/hooks/useSplitter'
import { CopyButton } from './CopyButton'
import { Markdown } from './Markdown'

interface AssistantPanelProps {
  documentId: number
  onJumpToBlock: (blockId: number, page: number) => void
}

interface StreamingAnswer {
  /** The model's chain-of-thought (Qwen3 / DeepSeek-R1 / o-series). */
  reasoning: string
  /** The final answer the user reads. */
  content: string
  citations: Citation[]
  /**
   * `true` while the answer is still streaming — used to keep the reasoning
   * block open so the user can watch progress, and collapse it on `done`.
   */
  thinking: boolean
}

const QUICK_PROMPTS = [
  '这篇文章讲了什么？',
  '它的核心方法是什么？',
  '实验结论有哪些？',
  '有哪些局限或未解决的问题？',
]

/** Read an image file into a base64 data URL so it can ride the ask request. */
function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('图片读取失败'))
    reader.readAsDataURL(file)
  })
}

export function AssistantPanel({ documentId, onJumpToBlock }: AssistantPanelProps) {
  const [summary, setSummary] = useState<string>('')
  const [summaryLoading, setSummaryLoading] = useState(false)
  const [history, setHistory] = useState<ChatMessage[]>([])
  const [question, setQuestion] = useState('')
  // Images (base64 data URLs) attached to the next question (pasted or picked).
  const [images, setImages] = useState<string[]>([])
  const [streaming, setStreaming] = useState<StreamingAnswer | null>(null)
  // The question that was just sent. It is shown immediately (instead of
  // waiting for the whole answer), so the user sees what they asked while the
  // reply streams in. Cleared once `done` reloads the authoritative history.
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null)
  // The images attached to the just-sent question. Kept until the server
  // re-loads history (with the images persisted) so the user bubble shows them
  // right away instead of waiting for the round-trip.
  const [pendingImages, setPendingImages] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController>()
  const logRef = useRef<HTMLDivElement>(null)
  // Summary/conversation split: a long summary and a long chat compete for the
  // same column, so which one gets the room has to be the reader's call.
  const split = useSplitter({
    storageKey: 'pdft:assistant-split',
    initial: 34,
    min: 12,
    max: 75,
    direction: 'vertical',
  })

  useEffect(() => {
    void api.getChatHistory(documentId).then(setHistory).catch(() => setHistory([]))
    // Show an existing summary for free; generating one is an explicit action.
    void api
      .getDocumentSummary(documentId, { cachedOnly: true })
      .then((result) => setSummary(result.summary))
      .catch(() => {})
    return () => abortRef.current?.abort()
  }, [documentId])

  // Keep the newest message in view as the answer streams in. For a fresh
  // user message we anchor it near the top so the question is never pushed
  // out of view by the assistant's long answer streaming in below.
  const lastUserMessageRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const log = logRef.current
    if (!log) return
    if (history.length > 0 && !streaming) {
      // Initial load / history refresh: snap to the bottom.
      log.scrollTo({ top: log.scrollHeight, behavior: 'auto' })
      return
    }
    if (lastUserMessageRef.current) {
      // A fresh user message is in the DOM: scroll it into view just below
      // the summary. The streaming answer will push the log taller; the
      // user message stays put because the new height grows downward.
      lastUserMessageRef.current.scrollIntoView({ block: 'start', behavior: 'smooth' })
    } else {
      log.scrollTo({ top: log.scrollHeight, behavior: 'smooth' })
    }
  }, [history.length, streaming])

  const loadSummary = useCallback(
    async (force = false) => {
      setSummaryLoading(true)
      setError(null)
      // Stream the summary so it fills in as the model talks. The endpoint
      // serves an existing cache instantly via a `cached` event, so this one
      // call covers both "regenerate" and "generate the first time".
      if (force) setSummary('')
      abortRef.current = new AbortController()
      try {
        await api.streamDocumentSummary(
          documentId,
          (event) => {
            if (event.type === 'delta') {
              setSummary((current) => current + event.text)
            } else if (event.type === 'cached') {
              setSummary(event.summary)
            } else if (event.type === 'error') {
              setError(event.message)
            }
          },
          { signal: abortRef.current.signal, force },
        )
      } catch (cause) {
        if (!(cause instanceof DOMException && cause.name === 'AbortError')) {
          setError(cause instanceof Error ? cause.message : '摘要生成失败')
        }
      } finally {
        setSummaryLoading(false)
      }
    },
    [documentId],
  )

  async function ask(text: string) {
    const trimmed = text.trim()
    // A bare image without text is not allowed — the model needs a prompt.
    if ((!trimmed && images.length === 0) || streaming) return

    setQuestion('')
    setError(null)
    // Show the question right away; the answer streams in beneath it. Without
    // this the user's own words would only appear once `done` reloaded history.
    const displayText = trimmed || '（附图片）'
    const sentImages = images
    setPendingQuestion(displayText)
    setPendingImages(sentImages)
    // Clear the composer previews immediately; the user bubble shows them via
    // `pendingImages` until history reloads.
    setImages([])
    setStreaming({ reasoning: '', content: '', citations: [], thinking: true })
    abortRef.current = new AbortController()

    try {
      await api.askAssistant(
        documentId,
        trimmed,
        (event) => {
          switch (event.type) {
            case 'citations':
              setStreaming((prev) => ({
                reasoning: prev?.reasoning ?? '',
                content: prev?.content ?? '',
                citations: event.citations,
                thinking: prev?.thinking ?? true,
              }))
              break
            case 'reasoning':
              setStreaming((prev) => ({
                reasoning: (prev?.reasoning ?? '') + event.text,
                content: prev?.content ?? '',
                citations: prev?.citations ?? [],
                thinking: true,
              }))
              break
            case 'delta':
              setStreaming((prev) => ({
                reasoning: prev?.reasoning ?? '',
                content: (prev?.content ?? '') + event.text,
                citations: prev?.citations ?? [],
                thinking: true,
              }))
              break
            case 'done':
              setStreaming(null)
              setPendingQuestion(null)
              setPendingImages([])
              // Reload from the server so ids and timestamps are authoritative.
              void api.getChatHistory(documentId).then(setHistory)
              break
            case 'error':
              setError(event.message)
              setStreaming(null)
              setPendingQuestion(null)
              setPendingImages([])
              break
          }
        },
        { signal: abortRef.current.signal, images: sentImages },
      )
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === 'AbortError')) {
        setError(cause instanceof Error ? cause.message : '提问失败')
      }
      setStreaming(null)
      setPendingQuestion(null)
      setPendingImages([])
    }
  }

  /** Attach an image file (from paste or the picker), appending to the list. */
  async function attachImage(file: File | undefined | null) {
    if (!file || !file.type.startsWith('image/')) return
    try {
      const dataUrl = await fileToDataUrl(file)
      setImages((prev) => (prev.length >= 10 ? prev : [...prev, dataUrl]))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '图片读取失败')
    }
  }

  async function clearHistory() {
    await api.clearChatHistory(documentId)
    setHistory([])
  }

  return (
    <section
      className={`assistant${split.dragging ? ' assistant--dragging' : ''}`}
      data-testid="assistant-panel"
      ref={split.containerRef}
    >
      <div className="assistant__summary" style={{ height: split.size }}>
        <header>
          <h3>文档摘要</h3>
          <div className="row">
            <button type="button" onClick={() => loadSummary(false)} disabled={summaryLoading}>
              {summaryLoading ? '生成中…' : summary ? '重新加载' : '生成摘要'}
            </button>
            {summary && (
              <button type="button" onClick={() => loadSummary(true)} disabled={summaryLoading}>
                强制重建
              </button>
            )}
            {summary && <CopyButton text={summary} label="复制摘要" />}
          </div>
        </header>
        {summary ? (
          <Markdown className="assistant__summary-body">{summary}</Markdown>
        ) : (
          <p className="muted small">摘要会作为后续提问的上下文，建议先生成一次。</p>
        )}
      </div>

      <div
        className="splitter splitter--horizontal"
        title="拖动调整摘要区高度，双击复位"
        aria-label="调整摘要与对话的高度比例"
        {...split.handleProps}
      />

      <div className="assistant__log" ref={logRef}>
        {history.length === 0 && !streaming && (
          <div className="assistant__prompts">
            <p className="muted small">试试这些问题：</p>
            {QUICK_PROMPTS.map((prompt) => (
              <button type="button" key={prompt} className="chip" onClick={() => void ask(prompt)}>
                {prompt}
              </button>
            ))}
          </div>
        )}

        {history.map((message, index) => (
          <Message
            key={message.id}
            role={message.role}
            content={message.content}
            reasoning={message.reasoning || undefined}
            images={message.images || undefined}
            citations={message.citations}
            onJumpToBlock={onJumpToBlock}
            ref={message.role === 'user' && index === history.length - 1 ? lastUserMessageRef : undefined}
          />
        ))}

        {pendingQuestion && (
          <Message
            role="user"
            content={pendingQuestion}
            images={pendingImages.length > 0 ? pendingImages : undefined}
            citations={[]}
            onJumpToBlock={onJumpToBlock}
            ref={lastUserMessageRef}
          />
        )}

        {streaming && (
          <Message
            role="assistant"
            content={streaming.content || '思考中…'}
            reasoning={streaming.reasoning || undefined}
            thinking={streaming.thinking}
            citations={streaming.citations}
            onJumpToBlock={onJumpToBlock}
            copyable={Boolean(streaming.content)}
          />
        )}
      </div>

      {error && (
        <div className="assistant__error" role="alert">
          <p className="error small">{error}</p>
          <button type="button" className="chip" onClick={() => setError(null)}>
            知道了
          </button>
        </div>
      )}

      <form
        className="assistant__composer"
        onSubmit={(event) => {
          event.preventDefault()
          void ask(question)
        }}
      >
        {images.length > 0 && (
          <div className="assistant__image-list">
            {images.map((src, i) => (
              <div className="assistant__image" key={i}>
                <img src={src} alt={`待提问图片 ${i + 1}`} />
                <button
                  type="button"
                  onClick={() => setImages((prev) => prev.filter((_, j) => j !== i))}
                  title="移除图片"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="针对这篇文档提问，Enter 发送，Shift+Enter 换行；可直接粘贴图片"
          rows={2}
          onPaste={(event) => {
            // Pasting an image auto-attaches it instead of dropping it on the floor.
            const item = Array.from(event.clipboardData.items).find((i) =>
              i.type.startsWith('image/'),
            )
            if (item) {
              event.preventDefault()
              void attachImage(item.getAsFile())
            }
          }}
          onKeyDown={(event) => {
            // `isComposing` is true while the IME is confirming a candidate:
            // that Enter should commit the字, not send the message.
            const composing = (event.nativeEvent as KeyboardEvent).isComposing
            if (event.key === 'Enter' && !event.shiftKey && !composing) {
              event.preventDefault()
              void ask(question)
            }
          }}
        />
        <div className="assistant__composer-actions">
          <label className="assistant__pick" title="添加图片">
            <input
              type="file"
              accept="image/*"
              onChange={(event) => void attachImage(event.target.files?.[0])}
            />
            🖼️
          </label>
          <button
            type="submit"
            disabled={(!question.trim() && images.length === 0) || Boolean(streaming)}
          >
            发送
          </button>
          {streaming && (
            <button type="button" onClick={() => abortRef.current?.abort()}>
              停止
            </button>
          )}
          {history.length > 0 && (
            <button type="button" onClick={() => void clearHistory()}>
              清空对话
            </button>
          )}
        </div>
      </form>
    </section>
  )
}

function Message({
  role,
  content,
  reasoning,
  images,
  thinking = false,
  citations,
  onJumpToBlock,
  copyable = true,
  ref,
}: {
  role: 'user' | 'assistant'
  content: string
  /** Optional chain-of-thought (Qwen3 / DeepSeek-R1 / o-series). */
  reasoning?: string
  /** Images attached to a user question (base64 data URLs). */
  images?: string[]
  /**
   * `true` while the answer is still streaming: the reasoning block stays open
   * so the user watches progress. Once `false` (history reload after `done`)
   * the block auto-collapses and the user sees only the final answer.
   */
  thinking?: boolean
  citations: Citation[]
  onJumpToBlock: (blockId: number, page: number) => void
  /** Assistant messages get a copy button; suppressed while the reply is still empty. */
  copyable?: boolean
  ref?: React.Ref<HTMLDivElement>
}) {
  return (
    <div ref={ref} className={`assistant__message assistant__message--${role}`}>
      <div className="assistant__message-role">{role === 'user' ? '我' : 'AI'}</div>
      {role === 'assistant' && reasoning ? (
        // `open` while streaming (the user wants to see progress), closed after
        // the message lands in history. The native <details> keeps state
        // across re-renders, so the user can manually re-expand at any time.
        <details
          className="assistant__reasoning"
          open={thinking}
          data-thinking={thinking ? 'open' : 'closed'}
        >
          <summary>思考过程{thinking ? '（生成中…）' : ''}</summary>
          <div className="assistant__reasoning-body">{reasoning}</div>
        </details>
      ) : null}
      {images && images.length > 0 && (
        <div className="assistant__message-images">
          {images.map((src, i) => (
            <img key={i} className="assistant__message-image" src={src} alt="提问图片" />
          ))}
        </div>
      )}
      {role === 'assistant' ? (
        <Markdown className="assistant__message-body assistant__message-body--md">{content}</Markdown>
      ) : (
        <div className="assistant__message-body">{content}</div>
      )}
      {role === 'assistant' && copyable && (
        <div className="assistant__message-footer">
          <CopyButton text={content} className="assistant__copy" />
        </div>
      )}
      {role === 'assistant' && citations.length > 0 && (
        <div className="assistant__citations">
          {citations.map((citation) => (
            <button
              type="button"
              key={citation.block_id}
              className="chip chip--citation"
              title={citation.snippet}
              onClick={() => onJumpToBlock(citation.block_id, citation.page)}
            >
              第 {citation.page} 页
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
