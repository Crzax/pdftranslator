import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CopyButton } from './CopyButton'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('CopyButton', () => {
  it('writes the text to the clipboard and confirms', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })

    render(<CopyButton text="AI 输出" />)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('AI 输出'))
    expect(await screen.findByRole('button', { name: '已复制' })).toBeInTheDocument()
  })

  it('falls back to execCommand when the clipboard API is unavailable', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
    const exec = vi.fn().mockReturnValue(true)
    Object.defineProperty(document, 'execCommand', { configurable: true, value: exec })

    render(<CopyButton text="回退路径" />)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))

    await waitFor(() => expect(exec).toHaveBeenCalledWith('copy'))
    expect(await screen.findByRole('button', { name: '已复制' })).toBeInTheDocument()
    // The helper textarea must not linger in the DOM.
    expect(document.querySelector('body > textarea')).toBeNull()
  })

  it('reports a failure instead of pretending it copied', async () => {
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    })
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: vi.fn().mockReturnValue(false),
    })

    render(<CopyButton text="x" />)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))

    expect(await screen.findByRole('button', { name: '复制失败' })).toBeInTheDocument()
  })
})
