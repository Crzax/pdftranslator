import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { ErrorBoundary } from './ErrorBoundary'

function Boom(): React.JSX.Element {
  throw new Error('渲染炸了')
}

describe('ErrorBoundary', () => {
  it('renders children when nothing throws', () => {
    render(
      <ErrorBoundary>
        <p>正常内容</p>
      </ErrorBoundary>,
    )
    expect(screen.getByText('正常内容')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新加载' })).toBeNull()
  })

  it('catches a render crash and shows the error message', () => {
    // React logs the error to console; silence it to keep the test output clean.
    const originalError = console.error
    console.error = () => {}
    try {
      render(
        <ErrorBoundary>
          <Boom />
        </ErrorBoundary>,
      )
    } finally {
      console.error = originalError
    }
    expect(screen.getByText('页面出错了')).toBeInTheDocument()
    expect(screen.getByText('渲染炸了')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新加载' })).toBeInTheDocument()
  })
})
