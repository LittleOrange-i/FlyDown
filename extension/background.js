/**
 * FlyDown 扩展后台 Service Worker：
 * - 与本机 FlyDown 应用维持 WebSocket（ws://127.0.0.1:port）
 * - 拦截浏览器下载（规则匹配后取消原生下载并发送 TAKEOVER）
 * - 通过 webRequest 观察媒体响应（video/m3u8/mpd）供嗅探
 * - MV3 SW 生命周期：alarms 唤醒 + 心跳保持
 */

const APP_HOST = '127.0.0.1'
const RECONNECT_MIN_MS = 2000
const RECONNECT_MAX_MS = 30000

/* ---------------- 状态 ---------------- */
let ws = null
let wsPort = 21510
let enabled = true
let config = {
  mode: 'ask',
  extWhitelist: [],
  minSizeMB: 1,
  excludedDomains: []
}
let reconnectDelay = RECONNECT_MIN_MS
let appToken = '' // 访问令牌：与应用"设置 → 浏览器接管"中的令牌配对（留空不校验）
let mediaList = [] // 嗅探到的媒体 {url, pageUrl, filename, mediaType, size, ts}
const MAX_MEDIA = 100
/** reqId -> 浏览器下载 id：接管确认（auto 或用户点确认）到达后再取消原生下载 */
const pendingTakeovers = new Map()
const PENDING_TTL_MS = 10 * 60 * 1000

init()

async function init() {
  const stored = await chrome.storage.local.get(['enabled', 'port', 'mediaList', 'token'])
  enabled = stored.enabled !== false
  if (typeof stored.port === 'number') wsPort = stored.port
  if (Array.isArray(stored.mediaList)) mediaList = stored.mediaList
  if (typeof stored.token === 'string') appToken = stored.token

  // 令牌在弹窗里被修改 → 断开当前连接，用新令牌重新握手
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.token) {
      appToken = changes.token.newValue || ''
      if (ws) {
        try { ws.close() } catch { /* ignore */ }
      }
    }
  })

  chrome.alarms.create('keepalive', { periodInMinutes: 0.5 })
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === 'keepalive') {
      ensureConnected()
    }
  })

  // 下载拦截
  chrome.downloads.onCreated.addListener(onDownloadCreated)

  // 媒体嗅探（观察响应头）
  chrome.webRequest.onHeadersReceived.addListener(
    onHeadersReceived,
    { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] },
    ['responseHeaders']
  )

  // 来自 content script / popup 的消息
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    ;(async () => {
      if (msg.type === 'DOM_MEDIA' && Array.isArray(msg.items)) {
        let added = 0
        for (const item of msg.items) {
          if (addMedia(item)) added++
        }
        sendResponse({ added })
      } else if (msg.type === 'GET_STATE') {
        sendResponse({ enabled, connected: !!ws && ws.readyState === WebSocket.OPEN, mediaList, config })
      } else if (msg.type === 'TOGGLE_ENABLED') {
        enabled = msg.value
        await chrome.storage.local.set({ enabled })
        if (enabled) ensureConnected()
        sendResponse({ enabled })
      } else if (msg.type === 'SEND_MEDIA') {
        const item = mediaList.find((m) => m.url === msg.url)
        if (item) {
          sendToApp({ type: 'MEDIA_FOUND', reqId: genId(), ...item })
          sendResponse({ ok: true })
        } else {
          sendResponse({ ok: false })
        }
      } else if (msg.type === 'CLEAR_MEDIA') {
        mediaList = []
        await chrome.storage.local.set({ mediaList })
        updateBadge()
        sendResponse({ ok: true })
      } else {
        sendResponse({})
      }
    })()
    return true // async
  })

  ensureConnected()
}

/* ---------------- WebSocket ---------------- */

function ensureConnected() {
  if (!enabled) return
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return
  connect()
}

function connect() {
  try {
    ws = new WebSocket(`ws://${APP_HOST}:${wsPort}`)
  } catch {
    scheduleReconnect()
    return
  }
  ws.onopen = () => {
    reconnectDelay = RECONNECT_MIN_MS
    sendToApp({ type: 'HELLO', version: 1, client: 'flydown-extension', token: appToken })
    setBadge()
  }
  ws.onmessage = (ev) => {
    let msg
    try {
      msg = JSON.parse(ev.data)
    } catch {
      return
    }
    if (msg.type === 'HELLO_ACK') {
      if (msg.ok === false) {
        // 应用配置了访问令牌但本地没有/不匹配：提示去弹窗粘贴
        notifyOnce('FlyDown', '连接被拒绝：访问令牌不匹配，请在扩展弹窗中粘贴应用设置里的令牌')
        return
      }
      if (msg.config) {
        config = msg.config
        void chrome.storage.local.set({ config })
      }
    } else if (msg.type === 'CANCEL_DOWNLOAD') {
      // 应用已为该请求建好任务（自动模式）或用户点了"接管下载"（确认模式）：
      // 此时才取消浏览器原生下载。此前是先取消再询问，用户点"忽略"文件就丢了
      const id = pendingTakeovers.get(msg.reqId)
      if (id != null) {
        pendingTakeovers.delete(msg.reqId)
        try {
          chrome.downloads.cancel(id, () => void chrome.runtime.lastError)
        } catch { /* 下载可能已结束 */ }
      }
    }
  }
  ws.onclose = () => {
    ws = null
    scheduleReconnect()
    setBadge()
  }
  ws.onerror = () => {
    try { ws && ws.close() } catch { /* ignore */ }
  }
  // 心跳：保持 SW 与 WS 活跃
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  heartbeatTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) sendToApp({ type: 'PING' })
  }, 20000)
}
let heartbeatTimer = null

function scheduleReconnect() {
  if (!enabled) return
  setTimeout(() => ensureConnected(), reconnectDelay)
  reconnectDelay = Math.min(RECONNECT_MAX_MS, reconnectDelay * 1.6)
}

function sendToApp(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj))
  }
}

/* ---------------- 下载接管 ---------------- */

function hostOf(url) {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

function extOf(urlOrName) {
  const clean = urlOrName.split('?')[0].split('#')[0]
  const m = /\.([a-z0-9]{1,8})$/i.exec(clean)
  return m ? m[0].toLowerCase() : ''
}

function matchRules(url, filename, sizeBytes) {
  if (!enabled) return false
  const host = hostOf(url)
  if (!host) return false
  if (host === 'localhost' || host.startsWith('127.')) return false
  if (config.excludedDomains.some((d) => host === d || host.endsWith('.' + d))) return false
  const ext = extOf(filename || url)
  const list = config.extWhitelist || []
  const extOk = list.length === 0 || (ext && list.includes(ext))
  if (!extOk) return false
  const minSize = (config.minSizeMB || 0) * 1024 * 1024
  if (minSize > 0 && sizeBytes > 0 && sizeBytes < minSize) return false
  return true
}

async function onDownloadCreated(downloadItem) {
  if (!enabled) return
  const url = downloadItem.finalUrl || downloadItem.url
  if (!/^https?:/i.test(url)) return
  if (!matchRules(url, downloadItem.filename || '', downloadItem.totalBytes || 0)) return

  // 两阶段接管：这里不取消原生下载（确认模式下用户点"忽略"时浏览器下载要能继续），
  // 只记录 reqId -> downloadId；应用建好任务或用户确认后再按 reqId 取消
  const reqId = genId()
  pendingTakeovers.set(reqId, downloadItem.id)
  setTimeout(() => pendingTakeovers.delete(reqId), PENDING_TTL_MS)
  sendToApp({
    type: 'TAKEOVER',
    reqId,
    url,
    filename: downloadItem.filename || '',
    size: downloadItem.totalBytes || 0,
    mime: downloadItem.mime || '',
    referrer: downloadItem.referrer || '',
    fromPage: downloadItem.referrer || ''
  })
  if (config.mode !== 'ask') {
    notifyOnce('FlyDown', `已接管下载: ${downloadItem.filename || url}`)
  }
}

/* ---------------- 媒体嗅探 ---------------- */

const MEDIA_TYPES = {
  'video/': 'video',
  'audio/': 'audio',
  'application/vnd.apple.mpegurl': 'm3u8',
  'application/x-mpegurl': 'm3u8',
  'application/dash+xml': 'mpd'
}

function onHeadersReceived(details) {
  if (!enabled) return
  const headers = details.responseHeaders || []
  const ct = (headers.find((h) => h.name.toLowerCase() === 'content-type')?.value || '').toLowerCase()
  const cl = parseInt(headers.find((h) => h.name.toLowerCase() === 'content-length')?.value || '0', 10)
  let mediaType = null
  for (const [prefix, mt] of Object.entries(MEDIA_TYPES)) {
    if (ct.includes(prefix)) {
      mediaType = mt
      break
    }
  }
  if (!mediaType) {
    // 无 content-type 时按扩展名判断 m3u8/mp4
    const ext = extOf(details.url)
    if (ext === '.m3u8') mediaType = 'm3u8'
    else if (ext === '.mpd') mediaType = 'mpd'
  }
  if (!mediaType) return
  const pageUrl = details.initiator || details.originUrl || details.url
  addMedia({
    url: details.url,
    pageUrl,
    filename: guessFilename(details.url, mediaType),
    mediaType,
    size: cl || 0
  })
}

function guessFilename(url, mediaType) {
  try {
    const p = new URL(url).pathname
    const base = decodeURIComponent(p.split('/').pop() || '')
    if (base && /\.[a-z0-9]{1,8}$/i.test(base)) return base
  } catch { /* ignore */ }
  if (mediaType === 'm3u8') return 'stream_' + Date.now() + '.ts'
  return 'media_' + Date.now() + '.mp4'
}

function addMedia(item) {
  if (!item || !item.url || !/^https?:/i.test(item.url)) return false
  if (mediaList.some((m) => m.url === item.url)) return false
  mediaList.unshift({ ...item, ts: Date.now() })
  if (mediaList.length > MAX_MEDIA) mediaList.length = MAX_MEDIA
  void chrome.storage.local.set({ mediaList })
  updateBadge()
  return true
}

function updateBadge() {
  setBadge(mediaList.length)
}

async function setBadge(count) {
  const n = typeof count === 'number' ? count : mediaList.length
  try {
    await chrome.action.setBadgeText({ text: n > 0 ? String(n) : '' })
    if (n > 0) await chrome.action.setBadgeBackgroundColor({ color: '#4f7cff' })
  } catch { /* ignore */ }
}

function notifyOnce(title, message) {
  try {
    void chrome.notifications.create({
      type: 'basic',
      iconUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      title,
      message
    })
  } catch { /* ignore */ }
}

function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}
