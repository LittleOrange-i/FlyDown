/**
 * 浏览器扩展通信服务：本机 WebSocket 服务。
 * 扩展(background service worker)连接后：
 *  - HELLO → HELLO_ACK 下发接管规则
 *  - TAKEOVER → 校验规则 → 直接建任务(auto) / 推送渲染进程确认(ask)
 *  - MEDIA_FOUND → 视频嗅探结果入库并推送
 */
import { WebSocketServer, WebSocket } from 'ws'
import type { AppSettings, MediaItem, WsClientMessage, WsServerMessage } from '../shared/types'
import { WS_PROTOCOL_VERSION } from '../shared/constants'
import * as db from './db'
import { createLogger } from './logger'
import { randomId } from './util'

const log = createLogger('ws-server')

interface Deps {
  getSettings: () => AppSettings
  createTask: (url: string, filename?: string, referer?: string) => Promise<boolean>
  pushMedia: (item: MediaItem) => void
  pushTakeoverAsk: (info: { url: string; filename: string; size: number; fromPage: string }) => void
}

let wss: WebSocketServer | null = null
let deps: Deps | null = null
let clientCount = 0

export function startWsServer(d: Deps): void {
  deps = d
  restartWsServer()
}

export function restartWsServer(): void {
  stopWsServer()
  if (!deps) return
  const st = deps.getSettings()
  if (!st.capture.enabled) {
    log.info('capture disabled, ws server not started')
    return
  }
  const port = st.capture.port
  try {
    wss = new WebSocketServer({ host: '127.0.0.1', port })
    wss.on('listening', () => log.info(`ws server listening on ws://127.0.0.1:${port}`))
    wss.on('error', (e) => log.error('ws server error:', e))
    wss.on('connection', (ws, req) => {
      clientCount++
      const remote = req.socket.remoteAddress
      log.info(`extension connected from ${remote} (clients=${clientCount})`)
      ws.on('message', (data) => {
        let msg: WsClientMessage
        try {
          msg = JSON.parse(String(data))
        } catch {
          return
        }
        void handleMessage(ws, msg)
      })
      ws.on('close', () => {
        clientCount = Math.max(0, clientCount - 1)
        log.info(`extension disconnected (clients=${clientCount})`)
      })
      ws.on('error', () => { /* ignore */ })
    })
  } catch (e) {
    log.error('start ws server failed:', e)
  }
}

export function stopWsServer(): void {
  if (wss) {
    try { wss.close() } catch { /* ignore */ }
    wss = null
  }
}

export function captureStatus(): { listening: boolean; port: number; clients: number } {
  const st = deps?.getSettings()
  return {
    listening: !!wss,
    port: st?.capture.port ?? 0,
    clients: clientCount
  }
}

async function handleMessage(ws: WebSocket, msg: WsClientMessage): Promise<void> {
  if (!deps) return
  const reply = (m: WsServerMessage) => {
    try { ws.send(JSON.stringify(m)) } catch { /* ignore */ }
  }
  switch (msg.type) {
    case 'HELLO': {
      const st = deps.getSettings()
      reply({
        type: 'HELLO_ACK',
        ok: true,
        config: {
          mode: st.capture.mode,
          extWhitelist: st.capture.extWhitelist,
          minSizeMB: st.capture.minSizeMB,
          excludedDomains: st.capture.excludedDomains
        }
      })
      break
    }
    case 'TAKEOVER': {
      const st = deps.getSettings()
      const url = msg.url || ''
      if (!/^https?:\/\//i.test(url)) {
        reply({ type: 'TAKEOVER_ACK', reqId: msg.reqId, accepted: false, reason: '不支持的协议' })
        return
      }
      // 服务端再做一次规则校验（防伪造）
      let host = ''
      try { host = new URL(url).hostname } catch { /* ignore */ }
      const excluded = st.capture.excludedDomains.some((d) => host === d || host.endsWith('.' + d))
      const ext = (/\.[a-z0-9]{1,8}$/i.exec(msg.filename || url)?.[0] || '').toLowerCase()
      const extOk = !st.capture.extWhitelist.length || st.capture.extWhitelist.includes(ext)
      const sizeOk = st.capture.minSizeMB <= 0 || msg.size <= 0 || msg.size >= st.capture.minSizeMB * 1024 * 1024
      if (excluded || !extOk || !sizeOk) {
        reply({ type: 'TAKEOVER_ACK', reqId: msg.reqId, accepted: false, reason: '不符合接管规则' })
        return
      }
      if (st.capture.mode === 'ask') {
        deps.pushTakeoverAsk({ url, filename: msg.filename || '', size: msg.size || 0, fromPage: msg.fromPage || '' })
        reply({ type: 'TAKEOVER_ACK', reqId: msg.reqId, accepted: true })
      } else {
        const ok = await deps.createTask(url, msg.filename || undefined, msg.referrer || undefined)
        reply({ type: 'TAKEOVER_ACK', reqId: msg.reqId, accepted: ok, reason: ok ? undefined : '创建任务失败' })
      }
      break
    }
    case 'MEDIA_FOUND': {
      const item: MediaItem = {
        id: randomId(),
        url: msg.url,
        pageUrl: msg.pageUrl,
        filename: msg.filename || randomId() + '.mp4',
        mediaType: msg.mediaType,
        size: msg.size || 0,
        createdAt: Date.now()
      }
      db.insertMedia(item)
      deps.pushMedia(item)
      reply({ type: 'PONG' }) // 占位确认
      break
    }
    case 'PING':
      reply({ type: 'PONG' })
      break
  }
}
