/**
 * Login / register / password-reset screen.
 *
 * A real page rather than the browser's Basic-auth dialog: that dialog cannot be
 * styled, gives no room for an error message, and has no clean way to log out.
 */

import { useEffect, useRef, useState } from 'react'

import * as api from '@/api/client'

interface LoginPageProps {
  onAuthenticated: () => void
}

type Mode = 'login' | 'register' | 'forgot' | 'reset'

export function LoginPage({ onAuthenticated }: LoginPageProps) {
  const [mode, setMode] = useState<Mode>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [token, setToken] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [sendingCode, setSendingCode] = useState(false)
  const [challengeId, setChallengeId] = useState<number | null>(null)
  const [captchaA, setCaptchaA] = useState(0)
  const [captchaB, setCaptchaB] = useState(0)
  const [captchaAnswer, setCaptchaAnswer] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  /**
   * A server-issued human-check: "a + b = ?". The answer is verified on the
   * backend, so a script calling the API directly cannot fabricate one — this
   * is what keeps `/request-code` from becoming a free email-flooding vector.
   */
  function newCaptcha() {
    void api
      .fetchCaptcha()
      .then((challenge) => {
        setChallengeId(challenge.challenge_id)
        const [a = 0, b = 0] = challenge.expression
          .split('+')
          .map((part) => Number(part.trim()))
        setCaptchaA(Number.isFinite(a) ? a : 0)
        setCaptchaB(Number.isFinite(b) ? b : 0)
        setCaptchaAnswer('')
      })
      .catch(() => {
        setChallengeId(null)
        setCaptchaAnswer('')
      })
  }

  useEffect(() => {
    newCaptcha()
  }, [])

  /** True when the user has solved the current human-check. */
  const captchaSolved = () => captchaAnswer === String(captchaA + captchaB)

  useEffect(() => {
    inputRef.current?.focus()
  }, [mode])

  async function sendCode() {
    if (!email || sendingCode) return
    // The human-check gates sending the email itself: answering the arithmetic
    // is what proves a real person is here, not just the final registration.
    if (!captchaSolved()) {
      setError('请先完成人机验证')
      return
    }
    if (challengeId == null) {
      setError('人机验证未加载，请刷新')
      return
    }
    setSendingCode(true)
    setError(null)
    try {
      await api.requestEmailCode(email, challengeId, captchaAnswer)
      setError('验证码已发送到该邮箱')
      newCaptcha() // each send needs a fresh human-check
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '发送失败')
      newCaptcha()
    } finally {
      setSendingCode(false)
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (submitting) return

    if (mode === 'register' && password !== confirm) {
      setError('两次输入的密码不一致')
      return
    }
    if (mode === 'register' && (!email || !code)) {
      setError('请填写邮箱并输入验证码')
      return
    }
    if ((mode === 'register' || mode === 'forgot') && !captchaSolved()) {
      setError('请先完成人机验证')
      newCaptcha()
      return
    }
    if ((mode === 'register' || mode === 'forgot') && challengeId == null) {
      setError('人机验证未加载，请刷新')
      return
    }
    if (mode === 'forgot' && !email) {
      setError('请填写邮箱')
      return
    }
    if (mode === 'reset' && (!token || password.length < 6)) {
      setError('请填写重置链接与至少 6 位新密码')
      return
    }

    setSubmitting(true)
    setError(null)
    try {
      if (mode === 'login') {
        await api.login(username, password)
      } else if (mode === 'register') {
        await api.register(username, password, email, code, challengeId ?? undefined, captchaAnswer)
      } else if (mode === 'forgot') {
        await api.requestPasswordReset(email, challengeId ?? 0, captchaAnswer)
        setMode('reset')
        setError('重置链接已发送到邮箱，请粘贴邮件中的链接并设置新密码')
        return
      } else {
        await api.resetPassword(token.trim(), password)
      }
      onAuthenticated()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败')
      newCaptcha()
      inputRef.current?.focus()
    } finally {
      setSubmitting(false)
    }
  }

  const isRegister = mode === 'register'

  /** The arithmetic human-check input, shared by register and forgot. */
  function captchaRow() {
    return (
      <div className="login__code-row">
        <input
          className="login__input login__input--text login__input--code"
          type="text"
          value={captchaAnswer}
          onChange={(e) => setCaptchaAnswer(e.target.value)}
          placeholder="验证结果"
          inputMode="numeric"
          autoComplete="off"
          aria-label="人机验证"
        />
        <span className="login__captcha">{captchaA} + {captchaB} = ?</span>
      </div>
    )
  }

  return (
    <div className="login">
      <form className="login__card" onSubmit={submit}>
        <div className="login__brand" aria-hidden="true">
          📖
        </div>
        <h1 className="login__title">PDF 翻译阅读器</h1>
        <p className="login__subtitle">
          {mode === 'login' && '登录以继续'}
          {mode === 'register' && '注册新账号'}
          {mode === 'forgot' && '通过邮箱重置密码'}
          {mode === 'reset' && '设置新密码'}
        </p>

        {mode === 'login' || mode === 'register' ? (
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
                  if (m === 'register') newCaptcha()
                }}
              >
                {m === 'login' ? '登录' : '注册'}
              </button>
            ))}
          </div>
        ) : (
          <button type="button" className="login__toggle" onClick={() => { setMode('login'); setError(null); }}>
            ← 返回登录
          </button>
        )}

        {isRegister && (
          <>
            <input
              className="login__input login__input--text"
              type="text"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="邮箱"
              autoComplete="email"
              aria-label="邮箱"
            />
            {/* 顺序：先过人机验证，才能发验证码邮件 */}
            {captchaRow()}
            <div className="login__code-row">
              <input
                className="login__input login__input--text login__input--code"
                type="text"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="验证码"
                autoComplete="one-time-code"
                aria-label="验证码"
              />
              <button
                type="button"
                className="login__code-btn"
                onClick={() => void sendCode()}
                disabled={!email || sendingCode || !captchaSolved()}
              >
                {sendingCode ? '发送中…' : '发送验证码'}
              </button>
            </div>
          </>
        )}

        {mode === 'forgot' && (
          <>
            <input
              className="login__input login__input--text"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="输入账号绑定的邮箱"
              autoComplete="email"
              aria-label="邮箱"
            />
            {captchaRow()}
          </>
        )}

        {mode === 'reset' && (
          <input
            className="login__input login__input--text"
            type="text"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="邮件中的重置链接"
            aria-label="重置链接"
          />
        )}

        {mode !== 'forgot' && (
          <>
            <input
              ref={inputRef}
              className="login__input login__input--text"
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="用户名"
              autoComplete="username"
              aria-label="用户名"
            />
            <input
              className="login__input"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={isRegister ? '密码（至少 6 位）' : '密码'}
              autoComplete={isRegister ? 'new-password' : 'current-password'}
              aria-label="密码"
            />
          </>
        )}

        {isRegister && (
          <input
            className="login__input"
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            placeholder="确认密码"
            autoComplete="new-password"
            aria-label="确认密码"
          />
        )}

        {mode === 'reset' && (
          <input
            className="login__input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="新密码（至少 6 位）"
            autoComplete="new-password"
            aria-label="新密码"
          />
        )}

        {/* Reserve the row so the card does not jump when an error appears. */}
        <p className="login__error" role="alert">
          {error ?? ' '}
        </p>

        <button className="login__submit" type="submit" disabled={submitting}>
          {submitting
            ? '请稍候…'
            : mode === 'login'
              ? '登录'
              : mode === 'register'
                ? '创建账号'
                : mode === 'forgot'
                  ? '发送重置链接'
                  : '重置密码'}
        </button>

        {mode === 'login' && (
          <button
            type="button"
            className="login__toggle"
            onClick={() => {
              setMode('forgot')
              setError(null)
            }}
          >
            忘记密码？
          </button>
        )}
      </form>
    </div>
  )
}
