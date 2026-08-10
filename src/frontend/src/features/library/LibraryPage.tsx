/** The library: import PDFs, resume reading, manage the collection. */

import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'

import * as api from '@/api/client'
import type { DocumentSummary } from '@/api/types'

const PARSE_POLL_MS = 1500

export function LibraryPage() {
  const [documents, setDocuments] = useState<DocumentSummary[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)

  const load = useCallback(async (search?: string) => {
    try {
      setDocuments(await api.listDocuments(search))
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载图书馆失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(query)
  }, [load, query])

  // Keep polling while any document is still being parsed.
  const hasPending = documents.some((d) => d.parse_status === 'pending' || d.parse_status === 'parsing')
  useEffect(() => {
    if (!hasPending) return
    const timer = window.setInterval(() => void load(query), PARSE_POLL_MS)
    return () => window.clearInterval(timer)
  }, [hasPending, load, query])

  async function upload(files: FileList | File[]) {
    const pdfs = Array.from(files).filter((file) => file.type === 'application/pdf' || file.name.endsWith('.pdf'))
    if (!pdfs.length) {
      setError('请选择 PDF 文件')
      return
    }
    setUploading(true)
    setError(null)
    try {
      for (const file of pdfs) {
        await api.uploadDocument(file)
      }
      await load(query)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '导入失败')
    } finally {
      setUploading(false)
      if (fileInput.current) fileInput.current.value = ''
    }
  }

  async function remove(document: DocumentSummary) {
    if (!window.confirm(`确定从图书馆删除《${document.title}》？此操作不可撤销。`)) return
    try {
      await api.deleteDocument(document.id)
      await load(query)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除失败')
    }
  }

  async function rename(document: DocumentSummary) {
    const title = window.prompt('新的标题', document.title)
    if (!title?.trim()) return
    await api.updateDocument(document.id, { title: title.trim() })
    await load(query)
  }

  return (
    <div className="library">
      <header className="library__header">
        <div>
          <h1>我的图书馆</h1>
          <p className="muted small">导入的 PDF 会长期保存，可随时继续阅读。</p>
        </div>
        <nav className="library__nav">
          <a
            className="library__github"
            href="https://github.com/Crzax/pdftranslator"
            target="_blank"
            rel="noreferrer"
            title="GitHub 开源仓库"
            aria-label="GitHub 开源仓库"
          >
            <GitHubIcon />
            <span>GitHub</span>
          </a>
          <Link to="/vocabulary">单词本</Link>
          <Link to="/settings">设置</Link>
          <SessionNav />
        </nav>
      </header>

      <div
        className={`library__dropzone${dragging ? ' library__dropzone--active' : ''}`}
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          void upload(event.dataTransfer.files)
        }}
      >
        <p>{uploading ? '正在导入…' : '将 PDF 拖放到此处，或'}</p>
        <button type="button" onClick={() => fileInput.current?.click()} disabled={uploading}>
          选择文件
        </button>
        <input
          ref={fileInput}
          type="file"
          accept="application/pdf"
          multiple
          hidden
          onChange={(event) => event.target.files && void upload(event.target.files)}
        />
      </div>

      <div className="library__toolbar">
        <input
          type="search"
          value={query}
          placeholder="搜索标题…"
          onChange={(event) => setQuery(event.target.value)}
          aria-label="搜索文档"
        />
      </div>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {loading ? (
        <p className="page-state">加载中…</p>
      ) : documents.length === 0 ? (
        <p className="page-state">图书馆还是空的，先导入一篇 PDF 吧。</p>
      ) : (
        <ul className="library__grid">
          {documents.map((document) => (
            <li key={document.id} className="doc-card" data-testid={`doc-card-${document.id}`}>
              <Link to={`/read/${document.id}`} className="doc-card__main">
                <h2 title={document.title}>{document.title}</h2>
                <p className="muted small">
                  {document.author ? `${document.author} · ` : ''}
                  {document.page_count || '?'} 页 · {formatSize(document.file_size)}
                </p>
                <StatusLine document={document} />
              </Link>
              <div className="doc-card__actions">
                <button type="button" onClick={() => void rename(document)}>
                  重命名
                </button>
                <button type="button" className="danger" onClick={() => void remove(document)}>
                  删除
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Session-aware header actions: admin console (when admin) + logout. */
function SessionNav() {
  const [isAdmin, setIsAdmin] = useState(false)

  useEffect(() => {
    void api
      .getAuthStatus()
      .then((s) => setIsAdmin(s.is_admin))
      .catch(() => setIsAdmin(false))
  }, [])

  return (
    <>
      {isAdmin && <Link to="/admin">管理</Link>}
      <button
        type="button"
        className="library__logout"
        onClick={async () => {
          await api.logout()
          window.location.reload()
        }}
      >
        退出登录
      </button>
    </>
  )
}

function StatusLine({ document }: { document: DocumentSummary }) {
  if (document.parse_status === 'failed') {
    return <p className="error small">解析失败：{document.parse_error}</p>
  }
  if (document.parse_status !== 'ready') {
    return <p className="muted small">正在解析段落…</p>
  }

  const translated =
    document.translate_status === 'done'
      ? `已翻译 ${document.translated_blocks} 段`
      : document.translate_status === 'running' || document.translate_status === 'queued'
        ? `翻译中（${document.translated_blocks} 段）`
        : document.translate_status === 'failed'
          ? '翻译失败'
          : '未翻译'

  return (
    <p className="muted small">
      {translated}
      {document.last_opened_at && ` · 上次读到第 ${document.last_read_page} 页`}
    </p>
  )
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** GitHub mark icon (the standard octocat logo path). */
function GitHubIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
    </svg>
  )
}
