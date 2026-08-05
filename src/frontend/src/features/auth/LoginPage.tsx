/**
 * Login / register screen.
 *
 * A real page rather than the browser's Basic-auth dialog: that dialog cannot be
 * styled, gives no room for an error message, and has no clean way to log out.
 */

import { useEffect, useRef, useState } from 'react'

import * as api from '@/api/client'

interface LoginPageProps {
  onAuthenticated: () => void
}

type Mode = 'login' | 'register'

export function LoginPage({ onAuthenticated }: LoginPageProps) {
  const [mode, setMode] = useState<Mode>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [mode])

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!username || !password || submitting) return

    setSubmitting(true)
    setError(null)
    try {
      if (mode === 'login') {
        await api.login(username, password)
      } else {
        await api.register(username, password)
      }
      onAuthenticated()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败')
      inputRef.current?.focus()
    } finally {
      setSubmitting(false)
    }
  }

  const isLogin = mode === 'login'

  return (
    <div className="login">
      <form className="login__card" onSubmit={submit}>
        <div className="login__brand" aria-hidden="true">
          📖
        </div>
        <h1 className="login__title">PDF 翻译阅读器</h1>
        <p className="login__subtitle">多用户 · 数据与 AI 配置各自隔离</p>

        <div className="login__tabs" role="tablist">
          {(['login', 'register'] as Mode[]).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              className={`login__tab${mode === m ? ' login__tab--active' : ''}`}
              onClick={() => {
                setMode(m)
                setError(null)
              }}
            >
              {m === 'login' ? '登录' : '注册'}
            </button>
          ))}
        </div>

        <input
          ref={inputRef}
          className="login__input login__input--text"
          type="text"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          placeholder="用户名"
          autoComplete="username"
          aria-label="用户名"
          aria-invalid={Boolean(error)}
        />

        <input
          className="login__input"
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder={isLogin ? '密码' : '密码（至少 6 位）'}
          autoComplete={isLogin ? 'current-password' : 'new-password'}
          aria-label="密码"
          aria-invalid={Boolean(error)}
        />

        {/* Reserve the row so the card does not jump when an error appears. */}
        <p className="login__error" role="alert">
          {error ?? ' '}
        </p>

        <button className="login__submit" type="submit" disabled={!username || !password || submitting}>
          {submitting ? '请稍候…' : isLogin ? '登录' : '创建账号'}
        </button>
      </form>
    </div>
  )
}
