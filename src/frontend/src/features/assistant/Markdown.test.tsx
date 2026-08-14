import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Markdown } from './Markdown'

/** The rendered container, for structural assertions. */
function renderMarkdown(source: string): HTMLElement {
  const { container } = render(<Markdown>{source}</Markdown>)
  return container.firstElementChild as HTMLElement
}

describe('Markdown', () => {
  it('renders headings at the right level', () => {
    const root = renderMarkdown('# 一级\n## 二级\n### 三级')
    expect(root.querySelector('h1')).toHaveTextContent('一级')
    expect(root.querySelector('h2')).toHaveTextContent('二级')
    expect(root.querySelector('h3')).toHaveTextContent('三级')
    // The markers themselves must not survive into the text.
    expect(root.textContent).not.toContain('#')
  })

  it('renders six hashes as the deepest heading', () => {
    expect(renderMarkdown('###### 六级').querySelector('h6')).toHaveTextContent('六级')
  })

  it('treats seven hashes as a paragraph, as CommonMark specifies', () => {
    const root = renderMarkdown('####### 太深了')
    expect(root.querySelector('h6')).toBeNull()
    expect(root.querySelector('p.md-p')).toHaveTextContent('####### 太深了')
  })

  it('renders bold and italic', () => {
    const root = renderMarkdown('这是 **重点** 与 *强调* 内容')
    expect(root.querySelector('strong')).toHaveTextContent('重点')
    expect(root.querySelector('em')).toHaveTextContent('强调')
    expect(root.textContent).not.toContain('**')
  })

  it('supports underscore bold', () => {
    expect(renderMarkdown('__粗体__').querySelector('strong')).toHaveTextContent('粗体')
  })

  it('renders inline code without parsing its contents', () => {
    const root = renderMarkdown('调用 `foo(**bar**)` 即可')
    const code = root.querySelector('code.md-code')
    expect(code).toHaveTextContent('foo(**bar**)')
    // The asterisks inside code must not become a <strong>.
    expect(root.querySelector('strong')).toBeNull()
  })

  it('renders unordered lists', () => {
    const root = renderMarkdown('- 第一项\n- 第二项\n- 第三项')
    expect(root.querySelectorAll('ul > li')).toHaveLength(3)
    expect(root.querySelectorAll('li')[1]).toHaveTextContent('第二项')
  })

  it('renders ordered lists', () => {
    const root = renderMarkdown('1. 研究问题\n2. 方法\n3. 结论')
    expect(root.querySelectorAll('ol > li')).toHaveLength(3)
    expect(root.textContent).not.toMatch(/^\s*1\./)
  })

  it('joins a wrapped list item instead of starting a paragraph', () => {
    const root = renderMarkdown('- 这一条很长\n  继续这一条\n- 下一条')
    const items = root.querySelectorAll('li')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('这一条很长 继续这一条')
  })

  it('renders fenced code verbatim', () => {
    const root = renderMarkdown('```python\nx = 1\n# 注释\n```')
    const pre = root.querySelector('pre.md-pre')
    expect(pre).toHaveTextContent('x = 1')
    // A "#" inside a fence is code, not a heading.
    expect(root.querySelector('h1')).toBeNull()
  })

  it('renders blockquotes', () => {
    const root = renderMarkdown('> 引用内容\n> 第二行')
    expect(root.querySelector('blockquote')).toHaveTextContent('引用内容 第二行')
  })

  it('renders horizontal rules', () => {
    expect(renderMarkdown('上文\n\n---\n\n下文').querySelector('hr')).toBeInTheDocument()
  })

  it('groups consecutive lines into one paragraph', () => {
    const root = renderMarkdown('第一行\n第二行\n\n另一段')
    const paragraphs = root.querySelectorAll('p.md-p')
    expect(paragraphs).toHaveLength(2)
    expect(paragraphs[0]).toHaveTextContent('第一行 第二行')
  })

  it('drops table divider rows', () => {
    // Models sometimes emit tables; the divider row is pure noise as text.
    const root = renderMarkdown('| 列 | 值 |\n| --- | --- |\n| a | b |')
    expect(root.textContent).not.toContain('---')
  })

  it('shows link text without making it clickable', () => {
    // A model may invent URLs, so they are deliberately not rendered as links.
    const root = renderMarkdown('参见 [某文档](http://example.com/x)')
    expect(root).toHaveTextContent('参见 某文档')
    expect(root.querySelector('a')).toBeNull()
  })

  it('does not render raw HTML', () => {
    const root = renderMarkdown('<img src=x onerror=alert(1)> 之后')
    expect(root.querySelector('img')).toBeNull()
    // The tag is shown as text, which is the safe outcome.
    expect(root.textContent).toContain('<img')
  })

  it('handles an empty string without crashing', () => {
    expect(renderMarkdown('').children).toHaveLength(0)
  })

  it('renders plain prose unchanged', () => {
    render(<Markdown>这是一段没有任何标记的普通文本。</Markdown>)
    expect(screen.getByText('这是一段没有任何标记的普通文本。')).toBeInTheDocument()
  })

  it('renders a partial stream without breaking', () => {
    // Answers arrive incrementally, so half-finished markers are normal.
    const root = renderMarkdown('## 标题\n\n这里 **还没闭合')
    expect(root.querySelector('h2')).toHaveTextContent('标题')
    expect(root.textContent).toContain('还没闭合')
  })
})

describe('Markdown lists as models actually emit them', () => {
  it('keeps one list when items are separated by blank lines', () => {
    // Models routinely put a blank line between numbered items. Treating that
    // as the end of the list made every item render as "1.".
    const root = renderMarkdown('1. 研究问题\n\n2. 方法\n\n3. 结论')
    expect(root.querySelectorAll('ol')).toHaveLength(1)
    expect(root.querySelectorAll('ol > li')).toHaveLength(3)
  })

  it('nests an indented bullet under its numbered parent', () => {
    const root = renderMarkdown('1. 关键贡献:\n   - 第一点\n   - 第二点\n2. 下一条')
    const top = root.querySelectorAll('ol > li')
    expect(top).toHaveLength(2)
    const nested = top[0]!.querySelectorAll('ul > li')
    expect(nested).toHaveLength(2)
    expect(nested[0]).toHaveTextContent('第一点')
    // The dash must not survive as literal text.
    expect(top[0]!.textContent).not.toContain('- 第一点')
  })

  it('honours a list that does not start at one', () => {
    const root = renderMarkdown('3. 第三项\n4. 第四项')
    expect(root.querySelector('ol')).toHaveAttribute('start', '3')
  })

  it('ends the list at a following paragraph', () => {
    const root = renderMarkdown('- 一项\n- 二项\n\n这是新的一段。')
    expect(root.querySelectorAll('li')).toHaveLength(2)
    expect(root.querySelector('p.md-p')).toHaveTextContent('这是新的一段。')
  })

  it('renders the exact summary shape the assistant produced', () => {
    const root = renderMarkdown(
      '1. **研究问题**: 探讨注意力机制。\n\n' +
        '2. **方法**: 对比循环网络。\n\n' +
        '3. **关键贡献**:\n   - 强调核心地位。\n   - 指出局限性。',
    )
    const items = root.querySelectorAll('ol > li')
    expect(items).toHaveLength(3)
    expect(items[0]!.querySelector('strong')).toHaveTextContent('研究问题')
    expect(items[2]!.querySelectorAll('ul > li')).toHaveLength(2)
  })

  it('renders a GFM table with the right header and body cells', () => {
    const root = renderMarkdown(
      [
        '| 指标 | DeepSeek-V4-Pro vs V3.2 | DeepSeek-V4-Flash vs V3.2 |',
        '| --- | --- | :---: |',
        '| FLOPs | 27% | 10% |',
        '| KV 缓存 | 10% | 7% |',
      ].join('\n'),
    )
    const table = root.querySelector('table.md-table')
    expect(table).not.toBeNull()
    const headers = table?.querySelectorAll('thead th')
    expect(headers).toHaveLength(3)
    expect(headers?.[0]).toHaveTextContent('指标')
    expect(headers?.[1]).toHaveTextContent('DeepSeek-V4-Pro vs V3.2')
    const rows = table?.querySelectorAll('tbody tr')
    expect(rows).toHaveLength(2)
    const firstRow = rows?.[0]
    const lastRow = rows?.[1]
    expect(firstRow?.querySelector('td:nth-child(2)')).toHaveTextContent('27%')
    expect(lastRow?.querySelector('td:nth-child(3)')).toHaveTextContent('7%')
    // Center-alignment from the divider row's :---: makes the cell center.
    const centerHeader = headers?.[2]
    expect(centerHeader?.getAttribute('style')).toContain('center')
  })

  it('does not treat a single |containing| line as a table', () => {
    // No divider row underneath, so this should render as a plain paragraph.
    const root = renderMarkdown('a | b | c')
    expect(root.querySelector('table.md-table')).toBeNull()
    expect(root.querySelector('p.md-p')).toHaveTextContent('a | b | c')
  })
})

describe('Markdown math', () => {
  it('renders an inline formula with KaTeX', () => {
    const root = renderMarkdown('期望值 \\( \\mathbb{E}[r(y|x)] \\) 的梯度')
    const katex = root.querySelector('.md-math')
    expect(katex).not.toBeNull()
    expect(katex?.querySelector('.katex')).not.toBeNull()
    // The delimiters must not survive into the visible text.
    expect(root.textContent).not.toContain('\\(')
  })

  it('renders a single-line display formula', () => {
    const root = renderMarkdown('$$ \\nabla_\\theta J(\\theta) = 0 $$')
    const block = root.querySelector('.md-math--block')
    expect(block).not.toBeNull()
    expect(block?.querySelector('.katex-display')).not.toBeNull()
  })

  it('renders a multi-line display formula', () => {
    const root = renderMarkdown('$$\nE = mc^2\n$$')
    const block = root.querySelector('.md-math--block')
    expect(block).not.toBeNull()
    expect(block?.querySelector('.katex-display')).not.toBeNull()
    expect(root.textContent).not.toContain('$$')
  })

  it('renders the LaTeX bracket display form', () => {
    const root = renderMarkdown('\\[\n\\sum_{i=1}^{n} x_i\n\\]')
    expect(root.querySelector('.md-math--block')).not.toBeNull()
    expect(root.textContent).not.toContain('\\[')
  })

  it('renders a bracket display formula embedded mid-sentence', () => {
    // Models put `\[ ... \]` inside prose rather than on its own line.
    const root = renderMarkdown(
      '该等式利用了恒等式：\\[ \\nabla_\\theta \\log \\pi_\\theta(y|x) = \\frac{\\nabla_\\theta \\pi_\\theta(y|x)}{\\pi_\\theta(y|x)} \\] 因此：',
    )
    const block = root.querySelector('.md-math--block')
    expect(block).not.toBeNull()
    expect(block?.querySelector('.katex-display')).not.toBeNull()
    // Surrounding prose survives, and the delimiters do not.
    expect(root.textContent).toContain('该等式利用了恒等式')
    expect(root.textContent).toContain('因此：')
    expect(root.textContent).not.toContain('\\[')
  })

  it('renders several bracket formulas in one paragraph', () => {
    const root = renderMarkdown(
      '由 \\[ a = b \\] 与 \\[ c = d \\] 可知结果成立。',
    )
    expect(root.querySelectorAll('.md-math--block')).toHaveLength(2)
  })

  it('does not crash on malformed math', () => {
    const root = renderMarkdown('这一段 \\( \\frac{1}{2 没有闭合')
    expect(root.querySelector('p.md-p')).not.toBeNull()
    expect(root.textContent).toContain('这一段')
  })

  it('does not let math swallow a bold marker that follows it', () => {
    const root = renderMarkdown('\\( x \\) 之后是 **重点**')
    expect(root.querySelector('.md-math')).not.toBeNull()
    expect(root.querySelector('strong')).toHaveTextContent('重点')
  })

  it('renders math nested inside a bold span', () => {
    const root = renderMarkdown('**步骤1：计算 \\(\\nabla_\\theta \\log \\pi_\\theta(A)\\)**')
    const strong = root.querySelector('strong')
    expect(strong).not.toBeNull()
    expect(strong?.querySelector('.md-math .katex')).not.toBeNull()
    expect(root.textContent).not.toContain('\\(')
  })

  it('renders code nested inside a bold span', () => {
    const root = renderMarkdown('**注意 `foo()` 的返回值**')
    expect(root.querySelector('strong > code.md-code')).toHaveTextContent('foo()')
  })

  it('renders dollar-delimited inline math (e.g. $\\pi_\\theta$)', () => {
    const root = renderMarkdown('策略梯度 $\\pi_\\theta$ 的形式')
    const math = root.querySelector('.md-math .katex')
    expect(math).not.toBeNull()
    expect(root.textContent).not.toContain('$')
  })

  it('does not treat currency like $100 as inline math', () => {
    // Lookaround guards against the obvious misread: "$100" stays text.
    const root = renderMarkdown('价格 $100 与 $5 美元')
    expect(root.querySelector('.katex')).toBeNull()
    expect(root.textContent).toContain('100')
  })
})
