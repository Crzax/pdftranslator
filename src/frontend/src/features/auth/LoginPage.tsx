/**
 * Login screen.
 *
 * A real page rather than the browser's Basic-auth dialog: that dialog cannot be
 * styled, gives no room for an error message, and has no clean way to log out.
 */

import { useEffect, useRef, useState } from 'react'

import * as api from '@/api/client'

interface LoginPageProps {
  onAuthenticated: () => void
}

export function LoginPage({ onAuthenticated }: LoginPageProps) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!password || submitting) return

    setSubmitting(true)
    setError(null)
    try {
      await api.login(password)
      onAuthenticated()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '登录失败')
      setPassword('')
      inputRef.current?.focus()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="login">
      <form className="login__card" onSubmit={submit}>
        <div className="login__brand" aria-hidden="true">
          📖
        </div>
        <h1 className="login__title">PDF 翻译阅读器</h1>
        <p className="login__subtitle">请输入访问密码</p>

        <input
          ref={inputRef}
          className="login__input"
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder="访问密码"
          autoComplete="current-password"
          aria-label="访问密码"
          aria-invalid={Boolean(error)}
        />

        {/* Reserve the row so the card does not jump when an error appears. */}
        <p className="login__error" role="alert">
          {error ?? ' '}
        </p>

        <button className="login__submit" type="submit" disabled={!password || submitting}>
          {submitting ? '验证中…' : '进入'}
        </button>
      </form>
    </div>
  )
}
