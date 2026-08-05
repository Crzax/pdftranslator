/** Settings: default engine, target language, and the AI endpoint. */

import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'

import * as api from '@/api/client'
import type { AppSettings, Engine } from '@/api/types'

const TARGET_LANGUAGES = [
  { code: 'zh-CN', label: '简体中文' },
  { code: 'zh-TW', label: '繁體中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
]

export function SettingsPage() {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [engines, setEngines] = useState<Engine[]>([])
  const [apiKey, setApiKey] = useState('')
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    void Promise.all([api.getSettings(), api.listEngines()])
      .then(([loaded, engineList]) => {
        setSettings(loaded)
        setEngines(engineList)
      })
      .catch((cause) => setError(cause instanceof Error ? cause.message : '加载设置失败'))
  }, [])

  async function save(patch: Partial<AppSettings> & { ai_api_key?: string }) {
    setError(null)
    setStatus(null)
    try {
      setSettings(await api.updateSettings(patch))
      setStatus('已保存')
      // The key is write-only; clear the field so it is never shown back.
      if (patch.ai_api_key) setApiKey('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败')
    }
  }

  async function recheckEngines() {
    setChecking(true)
    try {
      setEngines(await api.listEngines())
      setStatus('引擎状态已刷新')
    } finally {
      setChecking(false)
    }
  }

  if (!settings) {
    return <p className="page-state">{error ?? '加载中…'}</p>
  }

  return (
    <div className="settings">
      <header className="settings__header">
        <h1>设置</h1>
        <nav>
          <Link to="/">图书馆</Link>
        </nav>
      </header>

      {status && <p className="success" role="status">{status}</p>}
      {error && <p className="error" role="alert">{error}</p>}

      <section className="settings__section">
        <h2>翻译</h2>
        <label>
          默认引擎
          <select
            value={settings.default_engine}
            onChange={(event) => void save({ default_engine: event.target.value })}
          >
            {engines.map((engine) => (
              <option key={engine.name} value={engine.name}>
                {engine.label}
                {engine.available ? '' : '（不可用）'}
              </option>
            ))}
          </select>
        </label>

        <label>
          目标语言
          <select
            value={settings.default_target_lang}
            onChange={(event) => void save({ default_target_lang: event.target.value })}
          >
            {TARGET_LANGUAGES.map((language) => (
              <option key={language.code} value={language.code}>
                {language.label}
              </option>
            ))}
          </select>
        </label>

        <div className="settings__engines">
          <div className="row">
            <h3>引擎状态</h3>
            <button type="button" onClick={() => void recheckEngines()} disabled={checking}>
              {checking ? '检测中…' : '重新检测'}
            </button>
          </div>
          <ul>
            {engines.map((engine) => (
              <li key={engine.name}>
                <span className={engine.available ? 'badge badge--ok' : 'badge badge--off'}>
                  {engine.available ? '可用' : '不可用'}
                </span>
                <strong>{engine.label}</strong>
                <span className="muted small">{engine.kind === 'ai' ? 'AI' : '免费'}</span>
                {engine.detail && <span className="muted small">{engine.detail}</span>}
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="settings__section">
        <h2>AI 接口</h2>
        <p className="muted small">
          兼容 OpenAI 协议的任意服务：OpenAI、NVIDIA NIM、DeepSeek、Moonshot、SiliconFlow、
          Ollama、vLLM 等。填写 base_url 与 api_key 后即可启用 AI 翻译与小助手。
        </p>

        {settings.allow_global_ai && (
          <label className="settings__switch">
            <input
              type="checkbox"
              checked={settings.use_global_ai}
              onChange={(event) => void save({ use_global_ai: event.target.checked })}
            />
            <span>使用管理员提供的全局 AI 配置</span>
            {settings.use_global_ai && <em className="muted small">（当前使用全局配置，无需自行填写）</em>}
          </label>
        )}

        <form
          onSubmit={(event) => {
            event.preventDefault()
            const form = new FormData(event.currentTarget)
            void save({
              ai_base_url: String(form.get('ai_base_url') ?? ''),
              ai_model: String(form.get('ai_model') ?? ''),
              ai_extra_headers: String(form.get('ai_extra_headers') ?? ''),
              ai_auth_scheme: form.get('ai_auth_scheme') === 'none' ? 'none' : 'bearer',
              ...(apiKey ? { ai_api_key: apiKey } : {}),
            })
          }}
        >
          <label>
            base_url
            <input
              name="ai_base_url"
              defaultValue={settings.ai_base_url}
              placeholder="https://integrate.api.nvidia.com/v1"
            />
          </label>
          <label>
            模型
            <input name="ai_model" defaultValue={settings.ai_model} placeholder="gpt-4o-mini" />
          </label>
          <label>
            鉴权方式
            <select name="ai_auth_scheme" defaultValue={settings.ai_auth_scheme}>
              <option value="bearer">Bearer Token（标准 api_key）</option>
              <option value="none">仅自定义请求头（内部网关）</option>
            </select>
          </label>
          <label>
            api_key
            <input
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder={settings.ai_key_set ? '已配置，留空表示不修改' : '请输入密钥'}
              autoComplete="off"
            />
          </label>
          <label>
            自定义请求头
            <textarea
              name="ai_extra_headers"
              defaultValue={settings.ai_extra_headers}
              rows={4}
              spellCheck={false}
              placeholder={'每行一个，格式 名称: 值\nX-Trace-ID: abc\nX-Token: xxx'}
            />
          </label>
          <p className="muted small">
            部分内部网关不使用 Bearer Token，而是要求若干自定义请求头。此时把「鉴权方式」
            设为「仅自定义请求头」，并在上面按 <code>名称: 值</code> 逐行填写即可。
          </p>
          <button type="submit">保存 AI 配置</button>
        </form>

        {settings.proxy && <p className="muted small">出网代理：{settings.proxy}</p>}
      </section>

      <ChangePasswordCard />
    </div>
  )
}

/** Change the logged-in account's password (verify the current one first). */
function ChangePasswordCard() {
  const [oldPw, setOldPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [confirm, setConfirm] = useState('')
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (newPw.length < 6) return setError('新密码至少 6 位')
    if (newPw !== confirm) return setError('两次输入的新密码不一致')
    setBusy(true)
    setStatus(null)
    setError(null)
    try {
      await api.changePassword(oldPw, newPw)
      setStatus('密码已修改')
      setOldPw('')
      setNewPw('')
      setConfirm('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '修改失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="settings__section">
      <h2>修改密码</h2>
      <p className="muted small">忘记密码时可通过邮箱找回（登录页「忘记密码」）。</p>
      {status && <p className="success" role="status">{status}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <form onSubmit={submit}>
        <label>
          原密码
          <input type="password" value={oldPw} onChange={(e) => setOldPw(e.target.value)} autoComplete="current-password" />
        </label>
        <label>
          新密码
          <input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} autoComplete="new-password" />
        </label>
        <label>
          确认新密码
          <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
        </label>
        <button type="submit" disabled={busy || !oldPw || !newPw || !confirm}>
          {busy ? '提交中…' : '修改密码'}
        </button>
      </form>
    </section>
  )
}
