/**
 * HLS(m3u8) 下载任务：
 * - 解析主清单(挑最高码率) / 媒体清单
 * - AES-128 加密分片解密（IV 缺省取媒体序列号）
 * - 多连接并行下载分片，按序写入（TS/fMP4 直接拼接合并）
 * - 可选调用系统 ffmpeg 转封装为 MP4
 * 仅支持 VOD 清单（含 #EXT-X-ENDLIST 或点播特征）。
 */
import * as fs from 'node:fs'
import { join } from 'node:path'

function fsRename(from: string, to: string): Promise<void> {
  return new Promise((resolve, reject) => {
    fs.rename(from, to, (err) => (err ? reject(err) : resolve()))
  })
}
import crypto from 'node:crypto'
import { execFile, spawnSync } from 'node:child_process'
import type { TaskRecord, TaskProgress, SegmentSnapshot, AppSettings } from '../../shared/types'
import { Speedometer } from './speed'
import type { TaskCtx } from './types'
import * as db from '../db'
import { httpRequest } from './probe'
import { dedupeFilename } from '../util'
import { createLogger } from '../logger'

const log = createLogger('hls-task')

/**
 * AES-128-CBC 解密（HLS 标准 PKCS7 填充）。
 * 只调 update() 不调 final() 会扣留最后一个 16 字节块且不剥填充，
 * 每个分片丢 16 字节 → TS 包 188 字节对齐被破坏，产物花屏/无法播放。
 */
function decryptAesCbc(data: Buffer, key: Buffer, iv: Buffer): Buffer {
  try {
    const d = crypto.createDecipheriv('aes-128-cbc', key, iv)
    return Buffer.concat([d.update(data), d.final()])
  } catch {
    // 个别分片填充非法/长度非 16 倍数：退化为不校验填充，手动按末字节剥离
    const d = crypto.createDecipheriv('aes-128-cbc', key, iv)
    d.setAutoPadding(false)
    const aligned = data.subarray(0, data.length - (data.length % 16))
    const out = Buffer.concat([d.update(aligned), d.final()])
    const pad = out.length > 0 ? out[out.length - 1] : 0
    if (pad > 0 && pad <= 16 && out.length >= pad) return out.subarray(0, out.length - pad)
    return out
  }
}

interface HlsSeg {
  url: string
  seq: number
  duration: number
  byterange?: { start: number; len: number }
}

interface Playlist {
  segments: HlsSeg[]
  key?: { method: string; uri: string; iv?: Buffer }
  initSegment?: string   // EXT-X-MAP (fMP4)
  mediaSequence: number
  isLive: boolean
}

export class HlsTask {
  readonly record: TaskRecord
  private ctx: TaskCtx
  private running = false
  private meter = new Speedometer()
  private logLines: string[] = []
  private totalSegs = 0
  private doneSegs = 0
  /** 本次启动前已完成的分片数（断点续传基线），估算剩余时间时只按新增进度算速率 */
  private baseSegs = 0
  private lastEmit = 0
  private pausedFlag = false
  private startTime = 0
  private finalizing = false
  /** 任务已从管理器删除：run() 看到该标记就不再改名落盘 */
  private abandoned = false

  constructor(record: TaskRecord, ctx: TaskCtx) {
    this.record = record
    this.ctx = ctx
  }

  private addLog(line: string) {
    const ts = new Date().toLocaleTimeString()
    this.logLines.push(`[${ts}] ${line}`)
    if (this.logLines.length > 200) this.logLines.shift()
    this.ctx.events.onLog(this.record.id, line)
  }

  private async setStatus(s: TaskRecord['status'], err?: string) {
    // 进入非活跃状态时把速度计归零，避免任务结束后界面仍显示残存速度
    if (s !== 'downloading' && s !== 'probing' && s !== 'waiting') this.meter.reset()
    this.record.status = s
    if (err !== undefined) this.record.error = err
    if (s === 'completed') this.record.completedAt = Date.now()
    db.updateTaskFields(this.record.id, { status: s, error: this.record.error, completedAt: this.record.completedAt })
    this.ctx.events.onStatus({ ...this.record })
  }

  updateLimit() { /* 限速通过全局桶生效 */ }
  resetInternal() { this.doneSegs = 0; this.totalSegs = 0; this.baseSegs = 0; this.finalizing = false; this.abandoned = false }
  isRunning() { return this.running }
  getSpeed() { return Math.round(this.meter.value) }
  logs() { return this.logLines }

  snapshot(): TaskProgress {
    const sp = this.meter.value
    // 以分片为单位估算剩余时间：平均完成速率 × 剩余分片
    // 启动不足 3 秒时分片速率不可信，先报"未知"，避免刚起步算出离谱的剩余时间
    let eta = -1
    if (
      this.totalSegs > 0 && this.startTime > 0 &&
      this.doneSegs > this.baseSegs && Date.now() - this.startTime >= 3000
    ) {
      const rate = (this.doneSegs - this.baseSegs) / ((Date.now() - this.startTime) / 1000) // seg/s
      if (rate > 0) eta = Math.round((this.totalSegs - this.doneSegs) / rate)
    }
    return {
      id: this.record.id,
      received: this.doneSegs,
      totalSize: this.totalSegs, // HLS 用分片数代替字节
      speed: this.getSpeed(),
      eta,
      status: this.record.status,
      segments: []
    }
  }

  sample() {
    this.meter.sample()
    this.ctx.events.onDirty(this.record.id)
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.pausedFlag = false
    this.finalizing = false
    try {
      const st = this.ctx.getSettings()
      await this.setStatus('probing')
      await this.run(st)
    } catch (e) {
      this.running = false
      const msg = e instanceof Error ? e.message : String(e)
      this.addLog(`失败: ${msg}`)
      await this.setStatus('failed', msg)
    }
  }

  /* ---------------- 清单解析 ---------------- */

  private async fetchText(url: string, st: AppSettings): Promise<string> {
    // 请求头必须按需拼装：referer/cookie 为空时传 undefined 会让 Node 抛
    // 'Invalid value "undefined" for header'，无 Referer 的 HLS 任务会全部秒失败
    const headers: Record<string, string> = {
      'user-agent': this.record.ua || st.download.userAgent,
      accept: '*/*'
    }
    if (this.record.referer) headers.referer = this.record.referer
    if (this.record.cookies) headers.cookie = this.record.cookies
    if (this.record.authHeader) headers['Authorization'] = this.record.authHeader
    const r = await httpRequest({
      url, method: 'GET', headers,
      proxy: st.proxy.mode === 'manual' ? st.proxy : null,
      timeoutSec: st.download.timeoutSec
    })
    if (r.status !== 200) {
      r.res.destroy()
      throw new Error(`HTTP ${r.status} 获取清单失败`)
    }
    const chunks: Buffer[] = []
    for await (const c of r.res) chunks.push(c as Buffer)
    // m3u8 是文本；服务端可能声明 charset
    return Buffer.concat(chunks).toString('utf8')
  }

  private async parsePlaylist(url: string, st: AppSettings, depth = 0): Promise<{ playlist: Playlist; baseUrl: string }> {
    if (depth > 3) throw new Error('清单嵌套过深')
    const text = await this.fetchText(url, st)
    const lines = text.split(/\r?\n/).map((l) => l.trim())
    if (lines[0]?.startsWith('#EXTM3U') === false && !text.includes('#EXTM3U')) {
      throw new Error('不是有效的 m3u8 清单')
    }
    // 主清单 → 选最高带宽
    if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
      let bestUrl = ''
      let bestBw = -1
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
          const bw = /BANDWIDTH=(\d+)/.exec(lines[i])?.[1]
          const next = lines[i + 1]
          if (next && !next.startsWith('#')) {
            const v = parseInt(bw || '0', 10)
            if (v >= bestBw) {
              bestBw = v
              bestUrl = new URL(next, url).toString()
            }
          }
        }
      }
      if (!bestUrl) throw new Error('主清单中未找到可用流')
      this.addLog(`主清单 → 最高码率 ${Math.round(bestBw / 1000)}kbps`)
      return this.parsePlaylist(bestUrl, st, depth + 1)
    }

    const playlist: Playlist = { segments: [], mediaSequence: 0, isLive: false }
    let seq = 0
    let pendingDuration = 0
    let pendingByterange: { start: number; len: number } | undefined
    // EXT-X-BYTERANGE 不带 @offset 时，偏移延续上一个分片区间的末尾（同一资源的切分）
    let byterangeNext = -1
    for (const line of lines) {
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        playlist.mediaSequence = parseInt(line.split(':')[1], 10) || 0
      } else if (line.startsWith('#EXTINF:')) {
        pendingDuration = parseFloat(line.slice(8).split(',')[0]) || 0
      } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
        // 此前正则强制要求 @offset，"延续上一区间"的写法解析不出来，会整段重复下载拼接导致流损坏
        const m = /(\d+)(?:@(\d+))?/.exec(line)
        if (m) {
          const len = parseInt(m[1], 10)
          const off = m[2] !== undefined ? parseInt(m[2], 10) : byterangeNext
          if (len > 0 && off >= 0) {
            pendingByterange = { start: off, len }
            byterangeNext = off + len
          }
        }
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const method = /METHOD=([^,]+)/.exec(line)?.[1] || 'NONE'
        const uri = /URI="([^"]+)"/.exec(line)?.[1]
        const ivHex = /IV=0[xX]([0-9a-fA-F]+)/.exec(line)?.[1]
        if (method !== 'NONE' && uri) {
          playlist.key = {
            method,
            uri: new URL(uri, url).toString(),
            iv: ivHex ? Buffer.from(ivHex, 'hex') : undefined
          }
        }
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const uri = /URI="([^"]+)"/.exec(line)?.[1]
        if (uri) playlist.initSegment = new URL(uri, url).toString()
      } else if (line.startsWith('#EXT-X-ENDLIST')) {
        playlist.isLive = false
      } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:EVENT')) {
        playlist.isLive = true
      } else if (line && !line.startsWith('#')) {
        playlist.segments.push({
          url: new URL(line, url).toString(),
          seq: seq++,
          duration: pendingDuration,
          byterange: pendingByterange
        })
        pendingDuration = 0
        // 该分片未使用 byterange → "同一资源延续区间"的推断被打断
        if (!pendingByterange) byterangeNext = -1
        pendingByterange = undefined
      }
    }
    if (!lines.includes('#EXT-X-ENDLIST') && playlist.segments.length > 0 && lines.some((l) => l.startsWith('#EXT-X-TARGETDURATION'))) {
      // 直播流：只抓当前窗口（一次性）
      playlist.isLive = true
    }
    return { playlist, baseUrl: url }
  }

  /* ---------------- 下载 ---------------- */

  private async run(st: AppSettings) {
    this.startTime = Date.now()
    const playlistUrl = this.record.url
    const { playlist } = await this.parsePlaylist(playlistUrl, st)
    if (!this.running) return
    this.totalSegs = playlist.segments.length
    // 断点续传校验依据要在覆盖前取：上次记录的分片总数与本次清单一致才允许续传
    const prevTotal = this.record.totalSize
    const prevReceived = this.record.received
    this.record.totalSize = this.totalSegs
    db.updateTaskFields(this.record.id, { totalSize: this.totalSegs })
    if (playlist.isLive) this.addLog('注意: 直播流，仅抓取当前窗口的分片')
    this.addLog(`共 ${this.totalSegs} 个分片${playlist.key ? `（${playlist.key.method} 加密）` : ''}`)

    // 输出文件
    fs.mkdirSync(this.record.savePath, { recursive: true })
    const outName = this.record.filename
    const outPath = join(this.record.savePath, outName)
    const tmpPath = outPath + '.part'
    // 分片级断点续传：分片总数没变且 .part 还在 → 跳过已写分片，追加写入。
    // 此前任何暂停/恢复都从头重下，长视频一次暂停就前功尽弃
    const canResume =
      prevReceived > 0 && prevReceived < this.totalSegs && prevTotal === this.totalSegs && fs.existsSync(tmpPath)
    const startIdx = canResume ? prevReceived : 0
    if (!canResume && prevReceived > 0) {
      this.record.received = 0
      db.updateTaskFields(this.record.id, { received: 0 })
    }
    this.doneSegs = startIdx
    this.baseSegs = startIdx
    if (canResume) this.addLog(`断点续传: 已完成 ${startIdx}/${this.totalSegs} 个分片`)
    const out = fs.openSync(tmpPath, canResume ? 'a' : 'w')

    // 解密 key
    let keyBuf: Buffer | null = null
    if (playlist.key && playlist.key.method.toUpperCase() === 'AES-128') {
      const r = await httpRequest({
        url: playlist.key.uri, method: 'GET',
        headers: { 'user-agent': this.record.ua || st.download.userAgent } as Record<string, string>,
        proxy: st.proxy.mode === 'manual' ? st.proxy : null,
        timeoutSec: st.download.timeoutSec
      })
      if (r.status !== 200) {
        r.res.destroy()
        fs.closeSync(out)
        throw new Error('获取解密 KEY 失败')
      }
      const chunks: Buffer[] = []
      for await (const c of r.res) chunks.push(c as Buffer)
      keyBuf = Buffer.concat(chunks)
      if (keyBuf.length !== 16) {
        this.addLog(`KEY 长度异常(${keyBuf.length})，尝试仍按 16 字节使用`)
      }
    }

    // fMP4 init 段（续传时已写在文件头部，跳过）
    if (playlist.initSegment && !canResume) {
      const data = await this.downloadSegBuffer(playlist.initSegment, undefined, st)
      fs.writeSync(out, data)
      this.meter.add(data.length)
      this.addLog('写入 fMP4 init 段')
    }

    // 并行下载、按序写入
    const segs = playlist.segments
    const concurrency = Math.max(1, Math.min(this.record.segmentCount || 8, 16, segs.length || 1))
    let cursor = startIdx
    const buffers = new Map<number, Buffer>()
    // 按序写出的游标必须用"分片索引"：此前用字节长度推进游标、却拿它当分片索引查表，
    // 写完第 0 片后游标变成字节数，永远匹配不到下一个分片 → 产物只有第 1 片且任务假完成
    let nextWrite = startIdx
    let failed: Error | null = null

    const worker = async () => {
      while (this.running && !failed) {
        const i = cursor++
        if (i >= segs.length) return
        try {
          let data = await this.downloadSegBuffer(segs[i].url, segs[i].byterange, st)
          if (keyBuf && playlist.key) {
            const iv = playlist.key.iv ?? Buffer.from(segs[i].seq.toString(16).padStart(32, '0'), 'hex')
            data = decryptAesCbc(data, keyBuf, iv)
          }
          buffers.set(i, data)
          // 按序写出
          while (buffers.has(nextWrite)) {
            const b = buffers.get(nextWrite)!
            buffers.delete(nextWrite)
            fs.writeSync(out, b)
            this.meter.add(b.length)
            nextWrite++
            this.doneSegs++
            // 内存记录同步：否则完成后的 task:status 推送里 received 仍是 0
            this.record.received = this.doneSegs
            const now = Date.now()
            if (now - this.lastEmit > 500) {
              this.lastEmit = now
              db.updateTaskFields(this.record.id, { received: this.doneSegs })
              this.ctx.events.onDirty(this.record.id)
            }
          }
        } catch (e) {
          failed = e instanceof Error ? e : new Error(String(e))
        }
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker))
    if (!this.running) {
      // 暂停/取消中断：保留 .part 供断点续传（取消流程会自行删除临时文件）
      fs.closeSync(out)
      return
    }
    if (failed) {
      fs.closeSync(out)
      throw failed
    }
    fs.closeSync(out)

    // 任务已被删除：不再改名落盘，直接清理临时文件
    if (this.abandoned) {
      try { fs.rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
      return
    }

    // 合并后处理：mp4 转封装（检测到 ffmpeg 才执行）
    this.finalizing = true
    let finalPath = outPath
    if (outName.toLowerCase().endsWith('.mp4') && this.hasFfmpeg()) {
      this.addLog('调用 ffmpeg 转封装为 MP4 ...')
      const ok = await this.remuxToMp4(tmpPath, outPath)
      if (ok) {
        try { fs.rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
        finalPath = outPath
      } else {
        this.addLog('ffmpeg 转封装失败，保留 .ts 文件')
        finalPath = dedupeFilename(this.record.savePath, outName.replace(/\.mp4$/i, '.ts'))
        await fsRename(tmpPath, join(this.record.savePath, finalPath))
        this.record.filename = finalPath
      }
    } else {
      const fixed = dedupeFilename(this.record.savePath, this.record.filename)
      if (fixed !== this.record.filename) this.record.filename = fixed
      finalPath = join(this.record.savePath, fixed)
      await fsRename(tmpPath, finalPath)
    }
    this.record.filePath = finalPath
    db.updateTaskFields(this.record.id, { filename: this.record.filename, received: this.doneSegs })
    this.addLog(`完成: ${finalPath}`)
    await this.setStatus('completed')
    this.running = false
    this.finalizing = false
  }

  private async downloadSegBuffer(url: string, byterange: { start: number; len: number } | undefined, st: AppSettings): Promise<Buffer> {
    let attempt = 0
    for (;;) {
      try {
        const headers: Record<string, string> = {
          'user-agent': this.record.ua || st.download.userAgent,
          accept: '*/*'
        }
        if (this.record.referer) headers.referer = this.record.referer
        if (this.record.cookies) headers.cookie = this.record.cookies
        if (this.record.authHeader) headers['Authorization'] = this.record.authHeader
        if (byterange) headers.range = `bytes=${byterange.start}-${byterange.start + byterange.len - 1}`
        const r = await httpRequest({
          url, method: 'GET', headers,
          proxy: st.proxy.mode === 'manual' ? st.proxy : null,
          timeoutSec: st.download.timeoutSec
        })
        if (r.status !== 200 && r.status !== 206) {
          r.res.destroy()
          throw new Error(`HTTP ${r.status}`)
        }
        const chunks: Buffer[] = []
        for await (const c of r.res) {
          if (!this.running) throw new DOMException('paused', 'AbortError')
          chunks.push(c as Buffer)
          this.meter.add((c as Buffer).length)
        }
        return Buffer.concat(chunks)
      } catch (e) {
        if (!this.running || (e instanceof Error && e.name === 'AbortError')) throw e
        attempt++
        if (attempt > st.download.retryCount) throw e
        await new Promise((res) => setTimeout(res, Math.min(30, st.download.retryDelaySec * attempt) * 1000))
      }
    }
  }

  private hasFfmpeg(): boolean {
    try {
      const r = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', shell: process.platform === 'win32' })
      return !r.error
    } catch {
      return false
    }
  }

  private remuxToMp4(srcTs: string, dstMp4: string): Promise<boolean> {
    return new Promise((resolve) => {
      execFile(
        'ffmpeg',
        ['-y', '-i', srcTs, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', dstMp4],
        { timeout: 10 * 60 * 1000, shell: process.platform === 'win32' },
        (err) => resolve(!err)
      )
    })
  }

  /* ---------------- 控制 ---------------- */

  async pause(): Promise<void> {
    // 收尾(改名/转封装)阶段点暂停 → 让它按"已完成"收尾，避免收尾一半被压回暂停态
    if (this.finalizing) return
    this.pausedFlag = true
    this.running = false
    await this.setStatus('paused')
  }

  async cancel(): Promise<void> {
    if (this.finalizing) return
    this.running = false
    await this.setStatus('canceled')
    // 取消即放弃：清掉临时文件与进度，避免残留 .part 被"重新下载"误续传
    try { fs.rmSync(join(this.record.savePath, this.record.filename + '.part'), { force: true }) } catch { /* ignore */ }
    this.record.received = 0
  }

  /** 删除文件（删除任务且不保留文件时调用） */
  removeFile() {
    this.abandoned = true
    this.clearFiles()
  }

  /** 仅清理磁盘文件、不打废弃标记（"重新下载"用） */
  clearFiles() {
    try { fs.rmSync(join(this.record.savePath, this.record.filename + '.part'), { force: true }) } catch { /* ignore */ }
    try { fs.rmSync(this.record.filePath, { force: true }) } catch { /* ignore */ }
  }
}
