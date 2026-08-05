/**
 * PDF outline (bookmarks) sidebar.
 *
 * Pulls the document's native outline via pdf.js's `getOutline()`. Each entry's
 * `dest` is a PDFDest object; we only need the `pageNumber`. The outline is a
 * tree with nested children — flattened for a vertical list with indentation.
 */

import { useEffect, useState } from 'react'

import type { PDFDocumentProxy } from './pdfjs'

interface OutlineItem {
  title: string
  page: number | null
  items: OutlineItem[]
  bold: boolean
  italic: boolean
}

interface Props {
  pdf: PDFDocumentProxy | null
  onJump: (page: number) => void
}

/** Resolve a raw outline entry into the shape we render. */
function toItem(raw: unknown): OutlineItem {
  // pdf.js types are loose here; we only need a few fields defensively.
  const source = raw as {
    title?: string
    bold?: boolean
    italic?: boolean
    dest?: { pageNumber?: number } | unknown[]
    items?: unknown[]
  }
  let page: number | null = null
  if (source.dest && typeof source.dest === 'object' && 'pageNumber' in source.dest) {
    page = (source.dest as { pageNumber?: number }).pageNumber ?? null
  }
  return {
    title: source.title ?? '',
    page,
    items: Array.isArray(source.items) ? source.items.map(toItem) : [],
    bold: Boolean(source.bold),
    italic: Boolean(source.italic),
  }
}

function flatten(items: OutlineItem[], depth: number, out: (OutlineItem & { depth: number })[]) {
  for (const item of items) {
    out.push({ ...item, depth })
    flatten(item.items, depth + 1, out)
  }
  return out
}

export function OutlinePanel({ pdf, onJump }: Props) {
  const [items, setItems] = useState<OutlineItem[]>([])
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (!pdf) return
    let cancelled = false
    pdf
      .getOutline()
      .then((raw) => {
        if (cancelled) return
        setItems(Array.isArray(raw) ? raw.map(toItem) : [])
        setLoaded(true)
      })
      .catch(() => {
        if (!cancelled) setLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [pdf])

  if (!loaded) {
    return <p className="outline-panel__empty">正在加载书签…</p>
  }
  const flat = flatten(items, 0, [])
  if (flat.length === 0) {
    return <p className="outline-panel__empty">该 PDF 没有书签</p>
  }
  return (
    <ul className="outline-panel">
      {flat.map((item, index) => (
        <li
          key={index}
          className="outline-panel__item"
          style={{ paddingLeft: 8 + item.depth * 14 }}
        >
          <button
            type="button"
            disabled={item.page == null}
            onClick={() => item.page != null && onJump(item.page)}
            className="outline-panel__link"
          >
            <span className={item.bold ? 'outline-panel__title--bold' : 'outline-panel__title'}>
              {item.title}
            </span>
            {item.page != null && (
              <span className="outline-panel__page">p.{item.page}</span>
            )}
          </button>
        </li>
      ))}
    </ul>
  )
}
