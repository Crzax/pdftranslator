/**
 * Copy-to-clipboard button for assistant output.
 *
 * `navigator.clipboard` only exists on secure origins, and a self-hosted
 * deployment is often reached over plain http, so fall back to the legacy
 * hidden-textarea + `execCommand` path instead of silently doing nothing.
 */

import { useEffect, useRef, useState } from 'react'

interface CopyButtonProps {
  /** The raw text to put on the clipboard (markdown source, not rendered HTML). */
  text: string
  className?: string
  label?: string
}

export function CopyButton({ text, className, label = '复制' }: CopyButtonProps) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle')
  const timer = useRef<ReturnType<typeof setTimeout>>()

  useEffect(() => () => clearTimeout(timer.current), [])

  async function copy() {
    setState((await writeClipboard(text)) ? 'done' : 'failed')
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setState('idle'), 1600)
  }

  return (
    <button type="button" className={className} onClick={() => void copy()} title="复制内容">
      {state === 'done' ? '已复制' : state === 'failed' ? '复制失败' : label}
    </button>
  )
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Permission denied or insecure origin: try the legacy path below.
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}
