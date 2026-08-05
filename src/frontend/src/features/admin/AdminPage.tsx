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
  const [newName, setNewName] = useState('')
  const [newPass, setNewPass] = useState('')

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

  async function addUser() {
    const name = newName.trim()
    if (!name || newPass.length < 6) {
      setError('用户名和密码（至少 6 位）必填')
      return
    }
    await run(async () => {
      await api.createAdminUser({ username: name, password: newPass })
      setNewName('')
      setNewPass('')
    })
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

      {/* Registration & global AI defaults */}
      {config && (
        <section className="admin__section">
          <h2>全局设置</h2>
          <label className="admin__switch">
            <input
              type="checkbox"
              checked={config.registration_open}
              disabled={busy}
              onChange={(e) => void toggleRegistration(e.target.checked)}
            />
            <span>开放注册</span>
          </label>
          <p className="muted small">
            {config.registration_open ? '任何访客都可以注册新账号。' : '已关闭注册：仅管理员和既有账号可登录。'}
          </p>
          <p className="muted small">
            AI 默认配置仅管理员使用；普通用户需在「设置」页自行填写自己的接口。
          </p>
        </section>
      )}

      {/* Add user */}
      <section className="admin__section">
        <h2>添加用户</h2>
        <div className="admin__row">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="用户名"
            aria-label="新用户名"
          />
          <input
            type="password"
            value={newPass}
            onChange={(e) => setNewPass(e.target.value)}
            placeholder="密码（至少 6 位）"
            aria-label="新密码"
          />
          <button type="button" onClick={() => void addUser()} disabled={busy}>
            添加
          </button>
        </div>
      </section>

      {/* User list */}
      <section className="admin__section">
        <h2>用户（{users.length}）</h2>
        <table className="admin__table">
          <thead>
            <tr>
              <th>用户名</th>
              <th>角色</th>
              <th>文档</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td>{u.username}</td>
                <td>{u.role === 'admin' ? '管理员' : '普通用户'}</td>
                <td>{u.document_count}</td>
                <td>{u.is_active ? '正常' : '已停用'}</td>
                <td>
                  <div className="admin__actions">
                    <button
                      type="button"
                      disabled={busy || u.username === 'root'}
                      onClick={() => void run(() => api.updateAdminUser(u.id, { is_active: !u.is_active }))}
                    >
                      {u.is_active ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="danger"
                      disabled={busy || u.username === 'root'}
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
