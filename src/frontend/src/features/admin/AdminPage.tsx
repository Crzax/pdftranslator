/**
 * Admin console: user management and the shared global configuration.
 *
 * Only reachable by admins; the backend enforces the check, this view just
 * surfaces the management actions (registration switch, AI defaults, users).
 */

import { useCallback, useEffect, useState } from 'react'

import * as api from '@/api/client'
import type { AdminUser, GlobalConfig } from '@/api/client'

export function AdminPage() {
  const [users, setUsers] = useState<AdminUser[]>([])
  const [config, setConfig] = useState<GlobalConfig | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const [userList, cfg] = await Promise.all([api.listAdminUsers(), api.getGlobalConfig()])
      setUsers(userList)
      setConfig(cfg)
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载失败')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败')
    } finally {
      setBusy(false)
    }
  }

  async function toggleRegistration(open: boolean) {
    if (!config) return
    await run(() => api.updateGlobalConfig({ registration_open: open }))
  }

  return (
    <div className="admin">
      <header className="admin__header">
        <h1>管理后台</h1>
        <p className="muted small">仅管理员可见：注册开关、全局 AI 默认值与用户管理。</p>
      </header>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {config && (
        <>
          <RegistrationCard
            open={config.registration_open}
            busy={busy}
            onToggle={(v) => void toggleRegistration(v)}
          />
          <GlobalAiCard
            config={config}
            busy={busy}
            onSave={(patch) => run(() => api.updateGlobalConfig(patch))}
          />
        </>
      )}

      <AddUserCard
        busy={busy}
        onAdd={(username, password) =>
          run(async () => {
            await api.createAdminUser({ username, password })
          })
        }
      />

      <section className="admin__section">
        <h2>用户（{users.length}）</h2>
        <table className="admin__table">
          <thead>
            <tr>
              <th>用户名</th>
              <th>角色</th>
              <th>允许全局 AI</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td>{u.username}</td>
                <td>{u.role === 'admin' ? '管理员' : '普通用户'}</td>
                <td>
                  <input
                    type="checkbox"
                    checked={u.allow_global_ai}
                    disabled={busy || u.role === 'admin'}
                    onChange={(e) => void run(() => api.updateAdminUser(u.id, { allow_global_ai: e.target.checked }))}
                    aria-label={`允许 ${u.username} 使用全局 AI`}
                  />
                </td>
                <td>{u.is_active ? '正常' : '已停用'}</td>
                <td>
                  <div className="admin__actions">
                    <button
                      type="button"
                      disabled={busy || u.role === 'admin'}
                      onClick={() => void run(() => api.updateAdminUser(u.id, { is_active: !u.is_active }))}
                    >
                      {u.is_active ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="danger"
                      disabled={busy || u.role === 'admin'}
                      onClick={() => {
                        if (window.confirm(`确定删除用户 ${u.username}？其文档将被一并删除。`)) {
                          void run(() => api.deleteAdminUser(u.id))
                        }
                      }}
                    >
                      删除
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  )
}

/** Registration on/off toggle. */
function RegistrationCard({
  open,
  busy,
  onToggle,
}: {
  open: boolean
  busy: boolean
  onToggle: (v: boolean) => void
}) {
  return (
    <section className="admin__section">
      <h2>注册设置</h2>
      <label className="admin__switch">
        <input type="checkbox" checked={open} disabled={busy} onChange={(e) => onToggle(e.target.checked)} />
        <span>开放注册</span>
      </label>
      <p className="muted small">
        {open ? '任何访客都可以注册新账号。' : '已关闭注册：仅管理员和既有账号可登录。'}
      </p>
    </section>
  )
}

/** Global AI config shared with users the admin has granted access to. */
function GlobalAiCard({
  config,
  busy,
  onSave,
}: {
  config: GlobalConfig
  busy: boolean
  onSave: (patch: Partial<GlobalConfig> & { ai_api_key?: string }) => Promise<void>
}) {
  const [baseUrl, setBaseUrl] = useState(config.ai_base_url)
  const [model, setModel] = useState(config.ai_model)
  const [scheme, setScheme] = useState(config.ai_auth_scheme)
  const [headers, setHeaders] = useState(config.ai_extra_headers)
  const [apiKey, setApiKey] = useState('')

  // Keep the draft in sync when the server config reloads.
  useEffect(() => {
    setBaseUrl(config.ai_base_url)
    setModel(config.ai_model)
    setScheme(config.ai_auth_scheme)
    setHeaders(config.ai_extra_headers)
  }, [config])

  return (
    <section className="admin__section">
      <h2>全局 AI 配置</h2>
      <p className="muted small">
        管理员维护、保存即时生效。仅对「允许全局 AI」的用户可见并可用；被授权用户在「设置」页可
        选择使用这份配置或自己的接口。全局配置的密钥等细节不会暴露给普通用户。
      </p>

      <div className="admin__ai-form">
        <label>
          <span>Base URL</span>
          <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" />
        </label>
        <label>
          <span>模型</span>
          <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="gpt-4o-mini" />
        </label>
        <label>
          <span>鉴权方式</span>
          <select value={scheme} onChange={(e) => setScheme(e.target.value)}>
            <option value="bearer">Bearer Token</option>
            <option value="none">仅自定义请求头</option>
          </select>
        </label>
        <label>
          <span>API Key {config.ai_key_set && <em className="admin__set">已配置</em>}</span>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={config.ai_key_set ? '留空保持不变' : '输入新密钥'}
            autoComplete="off"
          />
        </label>
        <label>
          <span>自定义请求头（名称: 值，每行一个）</span>
          <textarea
            rows={3}
            value={headers}
            onChange={(e) => setHeaders(e.target.value)}
            placeholder="X-Trace-ID: abc&#10;X-Token: xyz"
          />
        </label>
      </div>

      <div className="admin__row" style={{ marginTop: 12 }}>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void onSave({
              ai_base_url: baseUrl.trim(),
              ai_model: model.trim(),
              ai_auth_scheme: scheme,
              ai_extra_headers: headers,
              ...(apiKey ? { ai_api_key: apiKey } : {}),
            }).then(() => setApiKey(''))
          }
        >
          保存全局 AI 配置
        </button>
      </div>
    </section>
  )
}

/** Add a user. */
function AddUserCard({
  busy,
  onAdd,
}: {
  busy: boolean
  onAdd: (username: string, password: string) => Promise<void>
}) {
  const [name, setName] = useState('')
  const [pass, setPass] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<string | null>(null)

  async function submit() {
    const n = name.trim()
    if (!n) return setError('用户名必填')
    if (pass.length < 6) return setError('密码至少 6 位')
    if (pass !== confirm) return setError('两次输入的密码不一致')
    setError(null)
    await onAdd(n, pass)
    setName('')
    setPass('')
    setConfirm('')
  }

  return (
    <section className="admin__section">
      <h2>添加用户</h2>
      <div className="admin__ai-form">
        <label>
          <span>用户名</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="用户名" />
        </label>
        <label>
          <span>密码</span>
          <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} placeholder="密码（至少 6 位）" />
        </label>
        <label>
          <span>确认密码</span>
          <input
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            placeholder="再次输入密码"
          />
        </label>
      </div>
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <div className="admin__row" style={{ marginTop: 12 }}>
        <button type="button" onClick={() => void submit()} disabled={busy}>
          添加
        </button>
      </div>
    </section>
  )
}
