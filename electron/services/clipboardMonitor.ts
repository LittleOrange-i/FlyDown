/** 剪贴板监控：检测到新的 URL 时推送渲染进程弹窗 */
import { clipboard } from 'electron'
import { getSettings } from './settings'

let timer: NodeJS.Timeout | null = null
let lastUrl = ''
let enabled = false
let onUrl: ((url: string) => void) | null = null

const URL_RE = /https?:\/\/[^\s"'<>【】（）]+/i

export function initClipboardMonitor(cb: (url: string) => void) {
  onUrl = cb
  enabled = getSettings().system.clipboardMonitor
  if (enabled) start()
}

export function setClipboardMonitorEnabled(v: boolean) {
  enabled = v
  if (v) start()
  else stop()
}

function start() {
  if (timer) return
  timer = setInterval(poll, 800)
}

function stop() {
  if (timer) clearInterval(timer)
  timer = null
}

function poll() {
  try {
    const text = clipboard.readText()
    if (!text || text.length > 2000 || text === lastUrl) return
    const m = URL_RE.exec(text)
    if (!m) return
    const url = m[0]
    if (url === lastUrl) return
    lastUrl = url
    onUrl?.(url)
  } catch { /* ignore */ }
}

/** 外部已处理该 URL（如用户取消了弹窗），避免重复提示 */
export function markProcessed(url: string) {
  lastUrl = url
}
