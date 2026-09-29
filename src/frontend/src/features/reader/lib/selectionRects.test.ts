import { describe, expect, it } from 'vitest'

import { lineBoxes, textRects, unionBox } from './selectionRects'

const page = { left: 100, top: 50, right: 700, bottom: 850 } // 600 x 800
const r = (left: number, top: number, right: number, bottom: number) => ({
  left,
  top,
  right,
  bottom,
})

describe('lineBoxes', () => {
  it('normalizes against the page and merges words on the same line', () => {
    const boxes = lineBoxes([r(100, 50, 250, 70), r(260, 52, 400, 70)], page)
    expect(boxes).toHaveLength(1)
    expect(boxes[0]).toEqual([0, 0, 0.5, 20 / 800])
  })

  it('keeps separate lines separate', () => {
    // Two 20px-tall lines touching at y=70: no vertical overlap.
    const boxes = lineBoxes([r(100, 50, 700, 70), r(100, 70, 300, 90)], page)
    expect(boxes).toHaveLength(2)
  })

  it('clips rects that stick out of the page', () => {
    const [box] = lineBoxes([r(0, 40, 800, 60)], page)
    expect(box).toEqual([0, 0, 1, 10 / 800])
  })

  it('returns nothing for a zero-sized page', () => {
    expect(lineBoxes([r(0, 0, 10, 10)], r(0, 0, 0, 0))).toEqual([])
  })
})

describe('unionBox', () => {
  it('bounds all boxes', () => {
    expect(unionBox([
      [0.1, 0.2, 0.5, 0.25],
      [0.05, 0.25, 0.3, 0.3],
    ])).toEqual([0.05, 0.2, 0.5, 0.3])
  })

  it('is null when empty', () => {
    expect(unionBox([])).toBeNull()
  })
})

describe('textRects', () => {
  it('measures only text nodes, never whole element boxes', () => {
    // A range ending at an element boundary (as pdf.js endOfContent does) must
    // not contribute that element's full-page box.
    const root = document.createElement('div')
    root.innerHTML = '<span>alpha</span><span>beta</span><div class="end"></div>'
    document.body.append(root)
    const measured: Node[] = []
    const original = Range.prototype.getClientRects
    Range.prototype.getClientRects = function (this: Range) {
      measured.push(this.startContainer)
      return [{ left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }] as never
    }
    try {
      const range = document.createRange()
      range.setStart(root.firstChild!.firstChild!, 2)
      range.setEnd(root, 3)
      expect(textRects(range)).toHaveLength(2)
      expect(measured.every((n) => n.nodeType === Node.TEXT_NODE)).toBe(true)
    } finally {
      Range.prototype.getClientRects = original
      root.remove()
    }
  })
})
