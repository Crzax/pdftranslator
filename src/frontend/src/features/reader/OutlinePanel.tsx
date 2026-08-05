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

/** Resolve a raw outline entry into the shape we render. `dest` may be a
 * `[pageRef, ...]` array (page reference) or an object with `pageNumber`. */
async function resolvePage(pdf: PDFDocumentProxy, raw: unknown): Promise<number | null> {
  if (!raw) return null
  if (Array.isArray(raw) && raw.length > 0) {
    const target = raw[0] as { pageNumber?: number } | { num?: number; gen?: number } | object
    if (typeof target === 'object' && target && 'pageNumber' in target) {
      return (target as { pageNumber?: number }).pageNumber ?? null
    }
    // Named destination: resolve via pdf.js getPageIndex.
    try {
      // pdf.js types this loosely; cast through unknown so the cast survives a
      // future tightening of the public types.
      const index = await pdf.getPageIndex(target as unknown as Parameters<typeof pdf.getPageIndex>[0])
      return index >= 0 ? index + 1 : null
    } catch {
      return null
    }
  }
  if (typeof raw === 'object' && raw !== null && 'pageNumber' in raw) {
    return (raw as { pageNumber?: number }).pageNumber ?? null
  }
  return null
}

async function toItem(
  pdf: PDFDocumentProxy,
  raw: unknown,
): Promise<OutlineItem> {
  const source = raw as {
    title?: string
    bold?: boolean
    italic?: boolean
    dest?: { pageNumber?: number } | unknown[]
    items?: unknown[]
  }
  const page = await resolvePage(pdf, source.dest)
  const items = Array.isArray(source.items) ? await Promise.all(source.items.map((i) => toItem(pdf, i))) : []
  return {
    title: source.title ?? '',
    page,
    items,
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
      .then(async (raw) => {
        if (cancelled || !Array.isArray(raw)) {
          if (!cancelled) setLoaded(true)
          return
        }
        // Resolve named destinations asynchronously (needs the page index map).
        const resolved = await Promise.all(raw.map((entry) => toItem(pdf, entry)))
        if (cancelled) return
        setItems(resolved)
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
