/**
 * PDF outline (bookmarks) sidebar.
 *
 * Pulls the document's native outline via pdf.js's `getOutline()`. Each entry's
 * `dest` is a PDFDest object; we only need the `pageNumber`. The outline is a
 * tree with nested children — flattened for a vertical list with indentation.
 */

import { useEffect, useState } from 'react'

import type { PDFDocumentProxy } from '../lib/pdfjs'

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

/** Resolve a raw outline entry into the shape we render.
 *
 * `dest` has several shapes depending on the PDF:
 *  - `[pageRef, ...]` — pageRef is `{num, gen}` (indirect reference). Resolve
 *    via `getPageIndex`.
 *  - `[name, ...]` — named destination, where `name` is a string. Need to look
 *    the name up in `getDestination()` first to get the real pageRef.
 *  - `"name"` — bare named destination.
 *  - `{pageNumber: N}` — already-resolved object (rare, but seen in the wild).
 */
async function resolvePage(pdf: PDFDocumentProxy, raw: unknown): Promise<number | null> {
  if (!raw) return null

  // Bare named destination string.
  if (typeof raw === 'string') {
    return resolveNamed(pdf, raw)
  }

  // Explicit pageNumber (rare but simple).
  if (typeof raw === 'object' && raw !== null && 'pageNumber' in raw) {
    const page = (raw as { pageNumber?: number }).pageNumber
    return typeof page === 'number' ? page : null
  }

  if (!Array.isArray(raw) || raw.length === 0) return null
  const first = raw[0]

  // `[name, ...]` — named destination inside an array.
  if (typeof first === 'string') {
    return resolveNamed(pdf, first)
  }

  // `[pageRef, ...]` — pageRef is an object like {num, gen}.
  if (typeof first === 'object' && first !== null) {
    if ('pageNumber' in first) {
      const page = (first as { pageNumber?: number }).pageNumber
      return typeof page === 'number' ? page : null
    }
    try {
      const index = await pdf.getPageIndex(
        first as unknown as Parameters<typeof pdf.getPageIndex>[0],
      )
      return index >= 0 ? index + 1 : null
    } catch {
      return null
    }
  }
  return null
}

/** Resolve a named destination through the catalog's `/Dests` dictionary. */
async function resolveNamed(pdf: PDFDocumentProxy, name: string): Promise<number | null> {
  try {
    // pdf.js exposes getDestination(name) which returns the dest array.
    const dest = await (pdf as unknown as {
      getDestination?: (id: string) => Promise<unknown[] | null>
    }).getDestination?.(name)
    if (!dest || !Array.isArray(dest) || dest.length === 0) return null
    const first = dest[0]
    if (typeof first === 'object' && first !== null) {
      if ('pageNumber' in first) {
        const page = (first as { pageNumber?: number }).pageNumber
        return typeof page === 'number' ? page : null
      }
      const index = await pdf.getPageIndex(
        first as unknown as Parameters<typeof pdf.getPageIndex>[0],
      )
      return index >= 0 ? index + 1 : null
    }
    return null
  } catch {
    return null
  }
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

/** An outline entry with its tree path, e.g. `[1, 2]` → "1.2". */
type FlattenedItem = OutlineItem & {
  depth: number
  /** Numbering path of this entry within the outline tree. */
  path: number[]
}

function flatten(
  items: OutlineItem[],
  depth: number,
  path: number[],
  out: FlattenedItem[],
): FlattenedItem[] {
  items.forEach((item, index) => {
    const childPath = [...path, index + 1]
    out.push({ ...item, depth, path: childPath })
    flatten(item.items, depth + 1, childPath, out)
  })
  return out
}

/** `[1, 2]` → "1.2" — the breadcrumb shown in front of the title. */
function formatNumber(path: number[]): string {
  return path.join('.')
}

/** True when the title already carries a number, e.g. "1. Introduction" or
 *  "Chapter 3 — Title", so we don't double-prefix it. */
const HAS_LEADING_NUMBER = /^\s*(?:\d+(?:\.\d+)*[.)]?\s+|(?:第\s*\d+\s*[章节部分篇]\s*))/
function hasOwnNumber(title: string): boolean {
  return HAS_LEADING_NUMBER.test(title)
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
  const flat = flatten(items, 0, [], [])
  if (flat.length === 0) {
    return <p className="outline-panel__empty">该 PDF 没有书签</p>
  }
  return (
    <ul className="outline-panel">
      {flat.map((item, index) => {
        // Only prefix a number when the title lacks one of its own, so
        // "1. Introduction" or "Chapter 3" do not show "1.1. Introduction".
        const numberPrefix = hasOwnNumber(item.title) ? null : formatNumber(item.path)
        return (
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
              {numberPrefix && <span className="outline-panel__number">{numberPrefix}</span>}
              <span className={item.bold ? 'outline-panel__title--bold' : 'outline-panel__title'}>
                {item.title}
              </span>
              {item.page != null && (
                <span className="outline-panel__page">p.{item.page}</span>
              )}
            </button>
          </li>
        )
      })}
    </ul>
  )
}
