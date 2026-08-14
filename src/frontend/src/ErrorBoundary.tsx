/**
 * Top-level error boundary.
 *
 * A render crash anywhere in the tree would otherwise unmount everything and
 * leave a blank page. Catching it here surfaces the real JS error (instead of
 * a generic "something broke" screen), which is essential when an AI stream
 * brings back content that trips up the markdown renderer.
 */

import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Surface the stack to the console so it survives the page reload.
    // eslint-disable-next-line no-console
    console.error('应用崩溃：', error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      return (
        <div className="crash-screen">
          <h1>页面出错了</h1>
          <p className="crash-screen__message">{String(this.state.error.message || this.state.error)}</p>
          <details className="crash-screen__stack">
            <summary>错误详情</summary>
            <pre>{this.state.error.stack}</pre>
          </details>
          <button type="button" onClick={() => window.location.reload()}>
            重新加载
          </button>
        </div>
      )
    }
    return this.props.children
  }
}
