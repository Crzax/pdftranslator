import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { ReaderErrorBanner } from './ReaderErrorBanner'

describe('ReaderErrorBanner', () => {
  it('renders nothing when there is no message', () => {
    const { container } = render(
      <ReaderErrorBanner message={null} onDismiss={() => {}} />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the message', () => {
    render(<ReaderErrorBanner message="MyMemory 请求失败" onDismiss={() => {}} />)
    expect(screen.getByRole('alert')).toHaveTextContent('MyMemory 请求失败')
  })

  it('hides a message that has already been dismissed', () => {
    const { container } = render(
      <ReaderErrorBanner
        message="MyMemory 请求失败"
        dismissed="MyMemory 请求失败"
        onDismiss={() => {}}
      />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('reports the dismiss action with the current message', async () => {
    const onDismiss = vi.fn()
    render(<ReaderErrorBanner message="限流了" onDismiss={onDismiss} />)
    await userEvent.click(screen.getByRole('button', { name: '关闭错误提示' }))
    expect(onDismiss).toHaveBeenCalledWith('限流了')
  })

  it('shows a new message even after an older one was dismissed', () => {
    render(
      <ReaderErrorBanner
        message="新的错误"
        dismissed="旧的错误"
        onDismiss={() => {}}
      />,
    )
    expect(screen.getByRole('alert')).toHaveTextContent('新的错误')
  })
})
