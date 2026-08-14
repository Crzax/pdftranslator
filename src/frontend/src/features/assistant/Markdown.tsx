/**
 * Minimal Markdown renderer for assistant output.
 *
 * Hand-written rather than pulling in a library: models emit a narrow, stable
 * subset (headings, bold/italic/code, lists, blockquotes, fences, rules,
 * tables), and building React elements directly means no `dangerouslySetInnerHTML`
 * and thus no HTML-injection surface for text that comes back from a remote model.
 *
 * The one exception is math: LaTeX is handed to KaTeX, whose output is the only
 * HTML we inject. KaTeX runs with `trust: false` (its default), so commands
 * that could carry markup (`\href`, `\htmlClass`, …) are refused and the source
 * text is escaped, keeping the injection surface closed.
 */

import type { ReactNode } from 'react'

import katex from 'katex'
import 'katex/dist/katex.min.css'

interface MarkdownProps {
  children: string
  className?: string
}

export function Markdown({ children, className }: MarkdownProps) {
  return <div className={className}>{renderBlocks(children)}</div>
}

// --- block level ------------------------------------------------------------

const HEADING = /^(#{1,6})\s+(.*)$/
const UNORDERED = /^\s*[-*+•]\s+(.*)$/
const ORDERED = /^\s*(\d{1,3})[.)]\s+(.*)$/
const QUOTE = /^\s*>\s?(.*)$/
const RULE = /^\s*(?:---+|\*\*\*+|___+)\s*$/
const FENCE = /^\s*```(\w*)\s*$/
// A GFM table row: pipe-separated cells, leading/trailing pipe optional.
const TABLE_ROW = /^\s*\|.*\|\s*$|^\s*[^\s|].*\|.*[^\s|]\s*$/
// The separator line under the header, with at least one --- segment.
const TABLE_DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$|^\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\s*$/

/** Leading-whitespace width, with a tab counted as two columns. */
const indentOf = (line: string): number => (/^(\s*)/.exec(line)?.[1] ?? '').replace(/\t/g, '  ').length

// Display math opens with `$$` or `\[`; group 2 captures the rest of the line,
// which may close the block on the same line (`$$x$$`).
const DISPLAY_MATH_OPEN = /^\s*(\$\$|\\\[)(.*)$/

// Display math embedded inside a paragraph: `\[...\]` or a same-line `$$...$$`.
// Models often put `\[ ... \]` in the middle of prose, not on its own line.
const DISPLAY_MATH_INLINE = /\\\[(.+?)\\\]|\$\$([^$]+)\$\$/g

/** Render a LaTeX expression. `throwOnError: false` degrades malformed input
 *  to red source text instead of throwing, so a half-streamed formula never
 *  crashes the panel. */
function renderMath(tex: string, display: boolean, key: number): ReactNode {
  const html = katex.renderToString(tex, {
    displayMode: display,
    throwOnError: false,
    strict: false,
  })
  return display ? (
    <div key={key} className="md-math md-math--block" dangerouslySetInnerHTML={{ __html: html }} />
  ) : (
    <span key={key} className="md-math" dangerouslySetInnerHTML={{ __html: html }} />
  )
}

function renderBlocks(source: string): ReactNode[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const out: ReactNode[] = []
  let index = 0
  let key = 0

  while (index < lines.length) {
    const line = lines[index] ?? ''

    // Fenced code: consumed verbatim, so nothing inside is treated as markup.
    const fence = FENCE.exec(line)
    if (fence) {
      const body: string[] = []
      index += 1
      while (index < lines.length && !FENCE.test(lines[index] ?? '')) {
        body.push(lines[index] ?? '')
        index += 1
      }
      index += 1 // closing fence
      out.push(
        <pre key={key++} className="md-pre">
          <code>{body.join('\n')}</code>
        </pre>,
      )
      continue
    }

    // Display math: `$$...$$` or `\[...\]`, on one line or spanning several.
    const mathOpen = DISPLAY_MATH_OPEN.exec(line)
    if (mathOpen) {
      const opener = mathOpen[1] ?? '$$'
      const closer = opener === '$$' ? '$$' : '\\]'
      const rest = mathOpen[2] ?? ''
      const body: string[] = []
      const closeAt = rest.indexOf(closer)
      if (closeAt >= 0) {
        // Single-line form: `$$x$$`.
        const tex = rest.slice(0, closeAt).trim()
        if (tex) body.push(tex)
        index += 1
      } else {
        if (rest.trim()) body.push(rest.trim())
        index += 1
        while (index < lines.length) {
          const current = lines[index] ?? ''
          const end = current.indexOf(closer)
          if (end >= 0) {
            const tex = current.slice(0, end).trim()
            if (tex) body.push(tex)
            index += 1
            break
          }
          body.push(current.trim())
          index += 1
        }
      }
      out.push(renderMath(body.join('\n'), true, key++))
      continue
    }

    if (!line.trim()) {
      index += 1
      continue
    }

    if (RULE.test(line)) {
      out.push(<hr key={key++} className="md-hr" />)
      index += 1
      continue
    }

    // Table: header row + divider + body rows. Need at least two lines
    // (header + divider) to be sure; otherwise a single |containing| line
    // should fall through to the paragraph branch.
    if (TABLE_ROW.test(line) && index + 1 < lines.length) {
      const divider = lines[index + 1] ?? ''
      if (TABLE_DIVIDER.test(divider)) {
        const headerCells = splitTableRow(line)
        const columnCount = headerCells.length
        const aligns = parseAlignment(divider)
        const bodyRows: string[][] = []
        index += 2
        while (index < lines.length) {
          const current = lines[index] ?? ''
          if (!TABLE_ROW.test(current)) break
          // Pad each body row to the header width so missing cells show as
          // empty rather than dropping the row's last column.
          bodyRows.push(padRow(splitTableRow(current), columnCount))
          index += 1
        }
        out.push(
          <table key={key++} className="md-table">
            <thead>
              <tr>
                {headerCells.map((cell, i) => (
                  <th key={i} style={aligns[i] ? { textAlign: aligns[i] } : undefined}>
                    {renderInline(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            {bodyRows.length > 0 && (
              <tbody>
                {bodyRows.map((row, i) => (
                  <tr key={i}>
                    {row.map((cell, j) => (
                      <td key={j} style={aligns[j] ? { textAlign: aligns[j] } : undefined}>
                        {renderInline(cell)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>,
        )
        continue
      }
    }

    const heading = HEADING.exec(line)
    if (heading) {
      const level = Math.min(heading[1]?.length ?? 1, 6)
      const Tag = `h${level}` as 'h1'
      out.push(
        <Tag key={key++} className={`md-h md-h${level}`}>
          {renderInline(heading[2] ?? '')}
        </Tag>,
      )
      index += 1
      continue
    }

    if (QUOTE.test(line)) {
      const body: string[] = []
      while (index < lines.length) {
        const quote = QUOTE.exec(lines[index] ?? '')
        if (!quote) break
        body.push(quote[1] ?? '')
        index += 1
      }
      out.push(
        <blockquote key={key++} className="md-quote">
          {renderInline(body.join(' '))}
        </blockquote>,
      )
      continue
    }

    if (UNORDERED.test(line) || ORDERED.test(line)) {
      const ordered = !UNORDERED.test(line)
      // Each item keeps its own nested children, so an indented "-" under a
      // numbered item renders as a real sub-list rather than inline text.
      const items: { text: string; children: string[] }[] = []
      const start = ORDERED.exec(line)
      // Honour the author's starting number, so a list that begins at 3 does.
      const startNumber = ordered ? Number(start?.[1] ?? 1) : 1

      while (index < lines.length) {
        const current = lines[index] ?? ''
        const match = ordered ? ORDERED.exec(current) : UNORDERED.exec(current)

        if (match && indentOf(current) === 0) {
          items.push({ text: (ordered ? match[2] : match[1]) ?? '', children: [] })
          index += 1
          continue
        }
        if (items.length) {
          // An indented bullet is a child of the current item.
          if (indentOf(current) > 0 && (UNORDERED.test(current) || ORDERED.test(current))) {
            items[items.length - 1]!.children.push(current.trim().replace(/^[-*+•]\s*/, ''))
            index += 1
            continue
          }
          // A plain indented line wraps the current item's own text.
          if (/^\s{2,}\S/.test(current)) {
            items[items.length - 1]!.text += ` ${current.trim()}`
            index += 1
            continue
          }
          // A single blank line inside a list is spacing, not a terminator —
          // models routinely separate items this way, and treating it as the end
          // restarted the numbering at 1 for every item.
          if (!current.trim()) {
            const next = lines[index + 1] ?? ''
            const continues = ordered ? ORDERED.test(next) : UNORDERED.test(next)
            if (continues) {
              index += 1
              continue
            }
          }
        }
        break
      }

      const ListTag = ordered ? 'ol' : 'ul'
      out.push(
        <ListTag
          key={key++}
          className="md-list"
          {...(ordered && startNumber > 1 ? { start: startNumber } : {})}
        >
          {items.map((item, i) => (
            <li key={i}>
              {renderInline(item.text)}
              {item.children.length > 0 && (
                <ul className="md-list md-list--nested">
                  {item.children.map((child, j) => (
                    <li key={j}>{renderInline(child)}</li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ListTag>,
      )
      continue
    }

    // Paragraph: consume until a blank line or the start of another construct.
    const paragraph: string[] = []
    while (index < lines.length) {
      const current = lines[index] ?? ''
      if (
        !current.trim() ||
        HEADING.test(current) ||
        UNORDERED.test(current) ||
        ORDERED.test(current) ||
        QUOTE.test(current) ||
        RULE.test(current) ||
        FENCE.test(current)
      ) {
        break
      }
      // Table divider rows carry no content; drop them instead of printing
      // "|---|---|" in the middle of a paragraph.
      if (!TABLE_DIVIDER.test(current)) paragraph.push(current.trim())
      index += 1
    }
    if (paragraph.length) {
      // A paragraph may embed display math (`\[...\]` / `$$...$$`) mid-sentence;
      // split it into prose paragraphs and centered math blocks.
      const text = paragraph.join(' ')
      let cursor = 0
      for (const match of text.matchAll(DISPLAY_MATH_INLINE)) {
        const start = match.index ?? 0
        const before = text.slice(cursor, start)
        if (before.trim()) {
          out.push(
            <p key={key++} className="md-p">
              {renderInline(before)}
            </p>,
          )
        }
        out.push(renderMath((match[1] ?? match[2] ?? '').trim(), true, key++))
        cursor = start + match[0].length
      }
      const tail = text.slice(cursor)
      if (tail.trim()) {
        out.push(
          <p key={key++} className="md-p">
            {renderInline(tail)}
          </p>,
        )
      }
    }
  }

  return out
}

// --- inline level -----------------------------------------------------------

// Order matters: inline math and code first so their contents are never
// re-parsed, then the longer bold markers before the single-character italic
// ones. `\(...\)` and `$...$` are the LaTeX inline delimiters; their bodies
// are opaque to the rest of the parser. The lookarounds on `$...$` keep
// `$100` (currency) from being mis-read as a 4-character formula.
const INLINE =
  /(\\\((?:\\.|[^\\])*?\\\))|(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*\n]+\*)|(\[[^\]]+\]\([^)]+\))|(?<![$\d])\$([^$\n]+?)\$(?!\d)/g

function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = []
  let cursor = 0
  let key = 0

  for (const match of text.matchAll(INLINE)) {
    const start = match.index ?? 0
    if (start > cursor) out.push(text.slice(cursor, start))
    const token = match[0]

    if (token.startsWith('\\(')) {
      out.push(renderMath(token.slice(2, -2), false, key++))
    } else if (token.startsWith('`')) {
      out.push(
        <code key={key++} className="md-code">
          {token.slice(1, -1)}
        </code>,
      )
    } else if (token.startsWith('**') || token.startsWith('__')) {
      // Recurse into the body: models routinely bold a line that contains math
      // or code (`**步骤1：计算 \(\nabla_\theta \log \pi_\theta(A)\)**`), and
      // treating it as raw text printed the delimiters verbatim.
      out.push(<strong key={key++}>{renderInline(token.slice(2, -2))}</strong>)
    } else if (token.startsWith('*')) {
      out.push(<em key={key++}>{renderInline(token.slice(1, -1))}</em>)
    } else if (token.startsWith('$')) {
      out.push(renderMath(token.slice(1, -1), false, key++))
    } else {
      // Links are rendered as plain text: assistant answers are grounded in the
      // document, so any URL a model invents is not worth making clickable.
      const label = token.slice(1, token.indexOf(']'))
      out.push(label)
    }
    cursor = start + token.length
  }

  if (cursor < text.length) out.push(text.slice(cursor))
  return out
}

// --- tables ------------------------------------------------------------------

/** Split a `| a | b |` row into cells, trimming each cell and dropping
 *  any leading/trailing pipe. Empty cells survive as `""`. */
function splitTableRow(line: string): string[] {
  let body = line.trim()
  if (body.startsWith('|')) body = body.slice(1)
  if (body.endsWith('|')) body = body.slice(0, -1)
  // Split on `|` that is not inside backticks — code-containing cells are
  // rare but appear in the wild (e.g. an AI quoting `a|b`).
  const cells: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]
    if (ch === '`') depth = depth ? 0 : 1
    else if (ch === '|' && !depth) {
      cells.push(body.slice(start, i).trim())
      start = i + 1
    }
  }
  cells.push(body.slice(start).trim())
  return cells
}

/** Per-column text-align from the divider: `:---` = left, `---:` = right,
 *  `:---:` = center, `---` = default. Returns a sparse array. */
function parseAlignment(divider: string): Array<'left' | 'right' | 'center' | undefined> {
  return splitTableRow(divider).map((cell) => {
    const trimmed = cell.trim()
    const starts = trimmed.startsWith(':')
    const ends = trimmed.endsWith(':')
    if (starts && ends) return 'center'
    if (ends) return 'right'
    if (starts) return 'left'
    return undefined
  })
}

/** Pad a row with empty cells so its length matches the header. */
function padRow(row: string[], width: number): string[] {
  if (row.length >= width) return row
  return [...row, ...Array(width - row.length).fill('')]
}
