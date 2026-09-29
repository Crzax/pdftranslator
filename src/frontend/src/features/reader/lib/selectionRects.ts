/**
 * Turn a DOM selection into per-line highlight boxes, normalized to a page.
 *
 * `range.getBoundingClientRect()` is the union of everything in the range; in a
 * pdf.js text layer that includes whole-element boxes (the layer itself,
 * `endOfContent`) whenever an endpoint lands between spans, so a highlight can
 * swell to cover the entire page. Measuring only the selected text nodes and
 * merging them per line keeps the boxes tight to the glyphs.
 */

export type Box = [x0: number, y0: number, x1: number, y1: number]

interface Rectish {
  left: number
  top: number
  right: number
  bottom: number
}

/** Client rects of the selected text only — never of element boxes. */
export function textRects(range: Range): Rectish[] {
  const root = range.commonAncestorContainer
  const out: Rectish[] = []
  const visit = (node: Text) => {
    const part = document.createRange()
    part.selectNodeContents(node)
    if (node === range.startContainer) part.setStart(node, range.startOffset)
    if (node === range.endContainer) part.setEnd(node, range.endOffset)
    if (part.collapsed) return
    for (const r of part.getClientRects()) if (r.width > 0 && r.height > 0) out.push(r)
  }
  if (root.nodeType === Node.TEXT_NODE) {
    visit(root as Text)
    return out
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (range.intersectsNode(n)) visit(n as Text)
  }
  return out
}

/**
 * Normalize rects to `page` (0..1), clip to it, and merge those sharing a line.
 * Two rects share a line when they overlap vertically by at least half the
 * shorter one's height — enough to join words, not adjacent lines.
 */
export function lineBoxes(rects: Rectish[], page: Rectish): Box[] {
  const w = page.right - page.left
  const h = page.bottom - page.top
  if (w <= 0 || h <= 0) return []
  const clip = (v: number) => Math.min(1, Math.max(0, v))

  const boxes = rects
    .map((r): Box => [
      clip((r.left - page.left) / w),
      clip((r.top - page.top) / h),
      clip((r.right - page.left) / w),
      clip((r.bottom - page.top) / h),
    ])
    .filter(([x0, y0, x1, y1]) => x1 > x0 && y1 > y0)
    .sort((a, b) => a[1] - b[1] || a[0] - b[0])

  const lines: Box[] = []
  for (const box of boxes) {
    const line = lines.find((l) => {
      const overlap = Math.min(l[3], box[3]) - Math.max(l[1], box[1])
      return overlap >= Math.min(l[3] - l[1], box[3] - box[1]) / 2
    })
    if (line) {
      line[0] = Math.min(line[0], box[0])
      line[1] = Math.min(line[1], box[1])
      line[2] = Math.max(line[2], box[2])
      line[3] = Math.max(line[3], box[3])
    } else {
      lines.push([...box])
    }
  }
  return lines
}

/** Bounding box of `boxes`, or null when empty. */
export function unionBox(boxes: Box[]): Box | null {
  if (!boxes.length) return null
  return [
    Math.min(...boxes.map((b) => b[0])),
    Math.min(...boxes.map((b) => b[1])),
    Math.max(...boxes.map((b) => b[2])),
    Math.max(...boxes.map((b) => b[3])),
  ]
}
