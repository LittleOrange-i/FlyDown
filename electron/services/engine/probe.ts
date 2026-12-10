/**
 * HTTP 探测与请求辅助：
 * - 手动跟随重定向（保留 Range/自定义头）
 * - HEAD 优先，失败退化 GET + Range: bytes=0-0
 * - Content-Disposition 文件名解析（RFC 5987）
 * - 代理 / UA / Referer / Cookie 支持
 */
import * as http from 'node:http'
import * as https from 'node:https'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import type { Agent } from 'node:http'
import type { ProxyConfig } from '../../shared/types'
import { sanitizeFilename } from '../util'

export interface RequestOpts {
  url: string
  method?: 'GET' | 'HEAD'
  headers?: Record<string, string>
  proxy?: ProxyConfig | null
  timeoutSec?: number
  maxRedirects?: number
  signal?: AbortSignal
}

export interface HttpResponse {
  status: number
  headers: http.IncomingHttpHeaders
  res: http.IncomingMessage
  finalUrl: string
}

export function buildProxyAgent(proxy?: ProxyConfig | null): Agent | undefined {
  if (!proxy || proxy.mode !== 'manual' || !proxy.host || !proxy.port) return undefined
  const auth = proxy.username ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password)}@` : ''
  if (proxy.protocol === 'socks5') {
    return new SocksProxyAgent(`socks5://${auth}${proxy.host}:${proxy.port}`) as unknown as Agent
  }
  return new HttpsProxyAgent(`http://${auth}${proxy.host}:${proxy.port}`) as unknown as Agent
}

export function httpRequest(opts: RequestOpts): Promise<HttpResponse> {
  const {
    method = 'GET',
    headers = {},
    proxy,
    timeoutSec = 30,
    maxRedirects = 6,
    signal
  } = opts
  let currentUrl = opts.url

  return new Promise<HttpResponse>((resolve, reject) => {
    let settled = false
    const doRequest = (url: string, redirectsLeft: number) => {
      let u: URL
      try {
        u = new URL(url)
      } catch {
        fail(new Error(`无效的 URL: ${url}`))
        return
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        fail(new Error(`不支持的协议: ${u.protocol}`))
        return
      }
      const mod = u.protocol === 'https:' ? https : http
      const agent = buildProxyAgent(proxy)
      const req = mod.request(u, {
        method,
        headers: { 'accept-encoding': 'identity', ...headers },
        agent,
        // 不自动跟随重定向，手动处理以保留 Range 等请求头
      } as https.RequestOptions, (res) => {
        const status = res.statusCode ?? 0
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirectsLeft > 0) {
          res.resume() // 丢弃 body
          const next = new URL(res.headers.location, u).toString()
          doRequest(next, redirectsLeft - 1)
          return
        }
        settled || resolve2(res, u.toString())
      })

      req.setTimeout(timeoutSec * 1000, () => {
        req.destroy(new Error(`连接超时 (${timeoutSec}s)`))
      })
      req.on('error', (e) => fail(e))
      if (signal) {
        const onAbort = () => {
          req.destroy()
          fail(new DOMException('Aborted', 'AbortError'))
        }
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
      }
      req.end()
    }

    const resolve2 = (res: http.IncomingMessage, finalUrl: string) => {
      settled = true
      resolve({ status: res.statusCode ?? 0, headers: res.headers, res, finalUrl })
    }
    const fail = (e: Error) => {
      if (settled) return
      settled = true
      reject(e)
    }

    doRequest(currentUrl, maxRedirects)
  })
}

/** 解析 Content-Disposition 中的文件名 */
export function filenameFromDisposition(cd: string | undefined): string | null {
  if (!cd) return null
  // RFC 5987: filename*=UTF-8''%e4%b8%ad.ext
  const star = /filename\*\s*=\s*(?:([^']*)')?([^']*)'([^;]+)/i.exec(cd)
  if (star) {
    try {
      const charset = (star[1] || 'utf-8').toLowerCase()
      let name = decodeURIComponent(star[3].trim().replace(/^"|"$/g, ''))
      if (charset.includes('gb')) {
        // Node 无内置 GBK 解码，交给 TextDecoder
        try {
          name = new TextDecoder('gb18030').decode(
            Uint8Array.from(name.split('').map((c) => c.charCodeAt(0) & 0xff))
          )
        } catch { /* 保留 utf-8 解码结果 */ }
      }
      if (name) return sanitizeFilename(name)
    } catch { /* fallthrough */ }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(cd)
  if (plain) {
    const name = plain[1].trim()
    if (name) {
      try {
        // 服务器可能未按 RFC 5987 而是直接发送了 URL 编码的 UTF-8
        if (/%[0-9a-f]{2}/i.test(name)) return sanitizeFilename(decodeURIComponent(name))
        // 也可能是 GBK 字节 —— 尝试 latin1 → gb18030
        if (/[\u0080-\u00ff]/.test(name)) {
          try {
            return sanitizeFilename(new TextDecoder('gb18030').decode(
              Uint8Array.from(name.split('').map((c) => c.charCodeAt(0) & 0xff))
            ))
          } catch { /* 保留 */ }
        }
        return sanitizeFilename(name)
      } catch {
        return sanitizeFilename(name)
      }
    }
  }
  return null
}

export interface ProbeResult {
  finalUrl: string
  filename: string | null
  size: number          // -1 未知
  acceptRanges: boolean
  etag: string
  lastModified: string
  mime: string
  statusCode: number
}

/**
 * 只取响应头，随后立刻中断连接（而不是 resume 把 body 读完）。
 * 探测用 GET + Range: bytes=0-0 时，若服务器忽略 Range 会回 200 并把整个文件推过来，
 * 原来的 resume() 会在后台把几 GB 的文件"偷偷"下完，直接抢占正式下载的带宽。
 */
function discardBody(res: http.IncomingMessage): void {
  try {
    res.on('error', () => { /* 主动中断导致的错误无需处理 */ })
    res.destroy()
  } catch { /* ignore */ }
}

/**
 * 判断探测结果是否可用：只有拿到确定大小才算成功。
 *
 * 典型场景：modelscope/HuggingFace 这类"resovle/redirect 型"下载链接，
 * 对 HEAD 直接返回 200（不重定向、不带 Content-Length / Accept-Ranges），
 * 只有 GET 才会 302 到真正的 CDN 地址。若此时就采纳 HEAD 的结果，
 * 任务会拿着"未重定向的源站地址 + 未知大小"去下载 → 单线程、拿不到大小、速度拉满也上不去。
 */
function isProbeUsable(p: ProbeResult): boolean {
  return p.size > 0
}

/**
 * 由响应状态与响应头构造可读错误。
 * HTTP 错误页也有 Content-Length，若不看状态码直接取大小，会把"201 字节的错误页"
 * 当成文件大小开始下载（HF/HF-Mirror 的 GatedRepo 403 就是 201 B）。
 * HF 网关会通过 X-Error-Code / X-Error-Message 返回具体原因，直接透出给用户。
 */
export function httpErrorMessage(status: number, headers: http.IncomingHttpHeaders): string {
  const code = String(headers['x-error-code'] || '').trim()
  const detail = String(headers['x-error-message'] || '').trim()
  let msg: string
  if (code === 'GatedRepo') {
    msg = status === 401
      ? 'HTTP 401 未授权：该模型是受限（Gated）仓库，请在 huggingface.co 仓库页申请访问，并使用有权限的 Access Token'
      : 'HTTP 403 无权访问：该模型是受限（Gated）仓库，当前账号未被授权，请在 huggingface.co 仓库页点击 Request access 申请访问'
  } else if (status === 401) {
    msg = 'HTTP 401 未授权（Token 无效或已过期）'
  } else if (status === 403) {
    msg = 'HTTP 403 禁止访问（可能需要登录、Token 无效或需要 Referer/Cookie）'
  } else if (status === 404) {
    msg = 'HTTP 404 资源不存在（文件可能已被删除或仓库无访问权限）'
  } else if (status === 429) {
    msg = 'HTTP 429 请求过于频繁（被限流，请稍后重试）'
  } else {
    msg = `HTTP ${status} 请求失败`
  }
  return detail ? `${msg}；服务器信息：${detail}` : msg
}

/** 探测 URL 的资源信息（大小 / 是否支持 Range / 文件名 / 重定向后的最终地址） */
export async function probeUrl(
  url: string,
  opts: { ua?: string; referer?: string; cookies?: string; authHeader?: string; proxy?: ProxyConfig | null; timeoutSec?: number; signal?: AbortSignal }
): Promise<ProbeResult> {
  const headers: Record<string, string> = {
    'user-agent': opts.ua || 'Mozilla/5.0 FlyDown',
    accept: '*/*'
  }
  if (opts.referer) headers.referer = opts.referer
  if (opts.cookies) headers.cookie = opts.cookies
  if (opts.authHeader) headers['Authorization'] = opts.authHeader

  // 第一步：HEAD。仅在结果可用时提前返回，否则必须继续用 GET 走完重定向。
  // HEAD 的 4xx/5xx 不做判定（部分站点禁止 HEAD），鉴权/权限错误统一由 GET 暴露
  try {
    const r = await httpRequest({ url, method: 'HEAD', headers, proxy: opts.proxy, timeoutSec: opts.timeoutSec, signal: opts.signal })
    discardBody(r.res)
    if (r.status >= 200 && r.status < 300) {
      const p = fromHeaders(r, url, headers)
      if (isProbeUsable(p)) return p
    }
  } catch {
    /* HEAD 失败不致命，继续 GET 探测 */
  }

  // 第二步：GET + Range: bytes=0-0。
  // 这一跳是关键：手动跟随重定向后拿到真正的最终地址（finalUrl），
  // 后续所有分块连接都直连该地址，不再每次请求都走一次源站跳转
  const r2 = await httpRequest({
    url, method: 'GET', headers: { ...headers, range: 'bytes=0-0' },
    proxy: opts.proxy, timeoutSec: opts.timeoutSec, signal: opts.signal
  })
  // 只接受 2xx（416 说明空文件，大小从 Content-Range 解析）。
  // 其它状态（3xx 重定向耗尽、4xx、5xx）一律视为失败：
  // 错误页的正文大小会被误当成文件大小，随后所有分块请求都会失败/写出损坏文件
  const ok = r2.status === 200 || r2.status === 206
  if (!ok && r2.status !== 416) {
    discardBody(r2.res)
    throw new Error(httpErrorMessage(r2.status, r2.headers))
  }
  const out = fromHeaders(r2, url, headers)
  if (r2.status === 206) out.acceptRanges = true
  discardBody(r2.res)
  return out
}

function fromHeaders(r: HttpResponse, originalUrl: string, headers: Record<string, string>): ProbeResult {
  const h = r.headers
  let size = -1
  const cr = h['content-range']
  if (cr) {
    const m = /\/(\d+)$/.exec(String(cr))
    if (m) size = parseInt(m[1], 10)
  }
  if (size < 0 && h['content-length']) {
    const cl = parseInt(String(h['content-length']), 10)
    if (!Number.isNaN(cl) && cl > 0) size = cl
  }
  // HEAD 带 Range 头时的 content-length 是总大小；普通 GET+Range 0-0 时是 1，已被 content-range 覆盖
  // 出现 content-range 本身就说明服务端支持 Range（即便没回 accept-ranges 头）
  const acceptRanges =
    String(h['accept-ranges'] || '').toLowerCase().includes('bytes') || !!cr
  return {
    finalUrl: r.finalUrl,
    filename: filenameFromDisposition(h['content-disposition'] as string | undefined),
    size,
    acceptRanges,
    etag: String(h.etag || ''),
    lastModified: String(h['last-modified'] || ''),
    mime: String(h['content-type'] || '').split(';')[0].trim(),
    statusCode: r.status
  }
}
