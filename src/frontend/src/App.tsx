/**
 * Application shell: decides between the login screen and the app.
 *
 * The session lives in an HttpOnly cookie, so the browser attaches it
 * automatically; the app only needs to know whether one is valid.
 */

import { useCallback, useEffect, useState } from 'react'
import { RouterProvider } from 'react-router-dom'

import * as api from '@/api/client'
import { LoginPage } from '@/features/auth/LoginPage'
import { router } from './router'

type Gate = 'checking' | 'locked' | 'open'

export function App() {
  const [gate, setGate] = useState<Gate>('checking')

  const check = useCallback(async () => {
    try {
      const status = await api.getAuthStatus()
      setGate(!status.required || status.authenticated ? 'open' : 'locked')
    } catch {
      // If the status call itself fails the backend is unreachable; showing the
      // app is more useful than a login form nothing can satisfy.
      setGate('open')
    }
  }, [])

  useEffect(() => {
    void check()
  }, [check])

  // A 401 from any later request means the session expired mid-session.
  useEffect(() => {
    const onUnauthorized = () => setGate('locked')
    window.addEventListener('pdft:unauthorized', onUnauthorized)
    return () => window.removeEventListener('pdft:unauthorized', onUnauthorized)
  }, [])

  if (gate === 'checking') {
    return <p className="page-state">正在加载…</p>
  }
  if (gate === 'locked') {
    return <LoginPage onAuthenticated={() => setGate('open')} />
  }
  return <RouterProvider router={router} />
}
