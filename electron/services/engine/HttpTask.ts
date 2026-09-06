/**
 * HTTP/HTTPS 多线程分块下载任务。
 *
 * 生命周期: waiting → probing → downloading ⇄ paused → completed / failed
 *
 * - 探测: HEAD（失败退化 GET+Range:0-0），取大小 / Accept-Ranges / 文件名 / ETag
 * - 分段: 按连接数均分，worker 完成后动态二分剩余最大块（IDM 风格）
 * - 续传: 分块进度节流落盘 SQLite；恢复时 ETag/Last-Modified 校验，变更则重下
 * - 限速: 任务级令牌桶 + 全局令牌桶串联
 * - 重试: 单连接指数退避重试，服务器忽略 Range 时自动退化为单流
 */
import * as fs from 'node:fs'

/** fs.write 的 Promise 封装（避免 fs/promises 在不同模块系统下的互操作差异） */
function fsWrite(fd: number, buf: Buffer, pos: number): Promise<void> {
  return new Promise((resolve, reject) => {
    fs.write(fd, buf, 0, buf.length, pos, (err) => (err ? reject(err) : resolve()))
  })
}

function fsRename(from: string, to: string): Promise<void> {
  return new Promise((resolve, reject) => {
    fs.rename(from, to, (err) => (err ? reject(err) : resolve()))
  })
}
import * as http from 'node:http'
import * as https from 'node:https'
import { join } from 'node:path'
import type { TaskRecord, SegmentSnapshot, TaskStatus } from '../../shared/types'
import { httpRequest } from './probe'
import { buildProxyAgent } from './probe'
import { TokenBucket, sleep } from './TokenBucket'
import { Speedometer } from './speed'
import { SegmentWorker } from './SegmentWorker'
import type { Segment, EngineEvents, TaskCtx } from './types'
import { segRemaining } from './types'
import * as db from '../db'
import { dedupeFilename, diskFree, sanitizeFilename } from '../util'
import { createLogger } from '../logger'

const log = createLogger('http-task')
const PERSIST_INTERVAL_MS = 700

export class HttpTask {
  readonly record: TaskRecord
  private ctx: TaskCtx
  private segs: Segment[] = []
  private workers: SegmentWorker[] = []
  private workerPromises: Promise<void>[] = []
  private fd: number = -1
  private running = false
  private finalizing = false
  private taskBucket: TokenBucket | null = null
  private meter = new Speedometer()
  private lastPersist = 0
  private logLines: string[] = []
  private abortAll = false

  constructor(record: TaskRecord, ctx: TaskCtx) {
    this.record = record
    this.ctx = ctx
    this.applyLimit()
  }

  /* ============ 状态辅助 ============ */

  private addLog(line: string) {
    const ts = new Date().toLocaleTimeString()
    this.logLines.push(`[${ts}] ${line}`)
    if (this.logLines.length > 200) this.logLines.shift()
    this.ctx.events.onLog(this.record.id, line)
  }

  private async setStatus(s: TaskStatus, err?: string) {
    this.record.status = s
    if (err !== undefined) this.record.error = err
    if (s === 'completed') this.record.completedAt = Date.now()
    db.updateTaskFields(this.record.id, { status: s, error: this.record.error, completedAt: this.record.completedAt })
    this.ctx.events.onStatus({ ...this.record })
  }

  private applyLimit() {
    const kb = this.record.speedLimitKB
    if (kb > 0) {
      if (!this.taskBucket) this.taskBucket = new TokenBucket(kb * 1024)
      else this.taskBucket.setRate(kb * 1024)
    } else {
      this.taskBucket = null
    }
  }

  updateLimit() {
    this.applyLimit()
  }

  /** 重新下载：清空内存分块，下次 start() 重新探测 */
  resetInternal() {
    this.segs = []
    this.finalizing = false
    this.logLines = []
  }

  isRunning(): boolean {
    return this.running
  }

  getSpeed(): number {
    return Math.round(this.meter.value)
  }

  logs(): string[] {
    return this.logLines
  }

  snapshot(): import('../../shared/types').TaskProgress {
    return {
      id: this.record.id,
      received: this.record.received,
      totalSize: this.record.totalSize,
      speed: this.getSpeed(),
      eta: this.eta(),
      status: this.record.status,
      segments: this.segSnapshots()
    }
  }

  private eta(): number {
    const sp = this.meter.value
    if (sp <= 0 || this.record.totalSize < 0) return -1
    return Math.max(0, Math.round((this.record.totalSize - this.record.received) / sp))
  }

  private segSnapshots(): SegmentSnapshot[] {
    return this.segs.map((s) => ({
      idx: s.idx, start: s.start, end: s.end, downloaded: s.downloaded,
      speed: Math.round(s.speed), worker: s.worker
    }))
  }

  /** 每秒采样：任务速度 + 各连接速度 */
  sample() {
    this.meter.sample()
    for (const w of this.workers) {
      w.meter.speed = w.meter.acc - w.meter.lastAcc
      w.meter.lastAcc = w.meter.acc
    }
    for (const s of this.segs) {
      const w = this.workers.find((x) => x.id === s.worker)
      s.speed = w ? w.meter.speed : 0
    }
    this.ctx.events.onDirty(this.record.id)
  }

  private recomputeReceived() {
    this.record.received = this.segs.reduce((a, s) => a + s.downloaded, 0)
  }

  /* ============ 生命周期 ============ */

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.abortAll = false
    this.finalizing = false
    this.meter = new Speedometer()
    try {
      await this.prepare()
      if (!this.running) return // prepare 期间被暂停
      await this.openFileAndSpawn()
    } catch (e) {
      this.running = false
      const msg = e instanceof Error ? e.message : String(e)
      this.addLog(`启动失败: ${msg}`)
      await this.setStatus('failed', msg)
      this.closeFd()
    }
  }

  /** 探测 + 分段（新任务）或校验资源一致性（续传） */
  private async prepare(): Promise<void> {
    const st = this.ctx.getSettings()
    const fresh = this.segs.length === 0 && db.getSegments(this.record.id).length === 0
    await this.setStatusInternal(fresh ? 'probing' : this.record.status === 'waiting' ? 'probing' : this.record.status)

    if (fresh) {
      await this.probeAndInit(st)
    } else {
      // 续传：校验远端资源是否变化
      await this.revalidate(st)
    }
  }

  private async setStatusInternal(s: TaskStatus) {
    if (this.record.status !== s) await this.setStatus(s)
  }

  private async probeAndInit(st: import('../../shared/types').AppSettings) {
    this.addLog(`探测资源: ${this.record.url}`)
    const proxy = st.proxy.mode === 'manual' ? st.proxy : null
    const p = await import('./probe').then((m) =>
      m.probeUrl(this.record.url, {
        ua: this.record.ua || st.download.userAgent,
        referer: this.record.referer,
        cookies: this.record.cookies,
        proxy,
        timeoutSec: st.download.timeoutSec
      })
    )
    if (!this.running) return
    this.record.finalUrl = p.finalUrl
    this.record.totalSize = p.size
    this.record.etag = p.etag
    this.record.lastModified = p.lastModified
    // 服务器提供了更准确的文件名：仅在用户未手动指定时替换
    if (p.filename && !this.record.userNamed && this.record.received === 0 && p.filename !== this.record.filename) {
      const oldPath = join(this.record.savePath, this.record.filename)
      if (!fs.existsSync(join(this.record.savePath, p.filename)) || !fs.existsSync(oldPath)) {
        this.addLog(`文件名: ${this.record.filename} → ${p.filename}`)
        this.record.filename = p.filename
      }
    }
    this.record.filePath = join(this.record.savePath, this.record.filename)
    db.updateTaskFields(this.record.id, {
      finalUrl: p.finalUrl, totalSize: p.size, etag: p.etag, lastModified: p.lastModified,
      filename: this.record.filename
    })
    this.addLog(`大小: ${p.size < 0 ? '未知' : formatSize(p.size)}，Range: ${p.acceptRanges ? '支持' : '不支持'}`)

    // 磁盘空间预检
    if (p.size > 0) {
      const free = diskFree(this.record.savePath)
      const threshold = st.storage.diskThresholdMB * 1024 * 1024
      if (free >= 0 && free - p.size < Math.max(threshold, 0)) {
        throw new Error(`磁盘空间不足（剩余 ${formatSize(Math.max(free, 0))}，需要 ${formatSize(p.size)}）`)
      }
    }

    // 决定分段数
    let n = Math.max(1, this.record.segmentCount || st.download.defaultSegments)
    if (p.size > 0 && p.acceptRanges) {
      const minSplit = st.download.minSplitSizeMB * 1024 * 1024
      const cap = Math.max(1, Math.floor(p.size / Math.max(minSplit, 1)))
      n = Math.min(n, st.download.maxSegments, Math.max(cap, 1))
    } else {
      n = 1 // 不支持 Range 或大小未知 → 单流
    }
    this.record.segmentCount = n
    this.initSegments(n, p.size)
    db.updateTaskFields(this.record.id, { segmentCount: n })
  }

  private initSegments(n: number, totalSize: number) {
    this.segs = []
    if (totalSize <= 0) {
      // 大小未知 → 单一流式段
      this.segs.push(this.makeSeg(0, 0, -1))
      db.insertSegments(this.record.id, [{ idx: 0, start: 0, end: -1, downloaded: 0 }])
      return
    }
    const base = Math.floor(totalSize / n)
    const extra = totalSize % n
    let start = 0
    const rows: Array<{ idx: number; start: number; end: number; downloaded: number }> = []
    for (let i = 0; i < n; i++) {
      const size = base + (i < extra ? 1 : 0)
      const end = start + size - 1
      this.segs.push(this.makeSeg(i, start, end))
      rows.push({ idx: i, start, end, downloaded: 0 })
      start = end + 1
    }
    db.insertSegments(this.record.id, rows)
    this.recomputeReceived()
  }

  private makeSeg(idx: number, start: number, end: number): Segment {
    return { idx, start, end, downloaded: 0, worker: -1, bytesAccum: 0, lastBytes: 0, speed: 0 }
  }

  /** 续传前校验 ETag / Last-Modified */
  private async revalidate(st: import('../../shared/types').AppSettings) {
    if (!this.record.etag && !this.record.lastModified) return // 无法校验，直接续
    if (this.record.totalSize < 0) return
    try {
      const proxy = st.proxy.mode === 'manual' ? st.proxy : null
      const p = await import('./probe').then((m) =>
        m.probeUrl(this.record.url, {
          ua: this.record.ua || st.download.userAgent,
          referer: this.record.referer, cookies: this.record.cookies,
          proxy, timeoutSec: Math.min(st.download.timeoutSec, 15)
        })
      )
      if (!this.running) return
      const changed =
        (this.record.etag && p.etag && this.record.etag !== p.etag) ||
        (this.record.lastModified && p.lastModified && this.record.lastModified !== p.lastModified) ||
        (p.size > 0 && this.record.totalSize > 0 && p.size !== this.record.totalSize)
      if (changed) {
        this.addLog('远端资源已变化，重新下载')
        this.resetForRestart()
      } else {
        // 从 DB 恢复分块
        this.loadSegmentsFromDb()
      }
    } catch {
      // 探测失败（如断网）→ 仍然尝试按本地进度续传
      this.loadSegmentsFromDb()
    }
  }

  private loadSegmentsFromDb() {
    if (this.segs.length) return
    const rows = db.getSegments(this.record.id)
    this.segs = rows.map((r) => this.makeSeg(r.idx, r.start, r.end))
    for (const s of this.segs) {
      const row = rows.find((r) => r.idx === s.idx)
      if (row) s.downloaded = row.downloaded
    }
    this.recomputeReceived()
    this.addLog(`续传: 已完成 ${formatSize(this.record.received)} / ${this.record.totalSize < 0 ? '?' : formatSize(this.record.totalSize)}`)
  }

  private resetForRestart() {
    this.record.received = 0
    this.record.totalSize = -1
    this.record.etag = ''
    this.record.lastModified = ''
    this.segs = []
    db.clearSegments(this.record.id)
    db.updateTaskFields(this.record.id, { received: 0, totalSize: -1, etag: '', lastModified: '' })
    // 重新走完整探测
    return this.probeAndInit(this.ctx.getSettings())
  }

  private async openFileAndSpawn() {
    fs.mkdirSync(this.record.savePath, { recursive: true })
    const partPath = this.partPath()
    const totalSize = this.record.totalSize
    if (this.record.received > 0 && fs.existsSync(partPath)) {
      this.fd = fs.openSync(partPath, 'r+')
    } else {
      this.fd = fs.openSync(partPath, 'w')
      if (totalSize > 0) fs.ftruncateSync(this.fd, totalSize) // 预分配
      else fs.ftruncateSync(this.fd, 0)
      if (this.record.received > 0 && !fs.existsSync(partPath)) {
        // .part 丢失但进度存在 → 重置
        this.addLog('.part 文件丢失，重新下载')
        this.record.received = 0
        for (const s of this.segs) s.downloaded = 0
        this.persistAllSegments()
      }
    }

    await this.setStatus('downloading')
    this.spawnWorkers()
  }

  private spawnWorkers() {
    const activeSegs = this.segs.filter((s) => segRemaining(s) !== 0)
    const want = Math.min(this.record.segmentCount, Math.max(activeSegs.length, 1))
    this.workers = []
    this.workerPromises = []
    for (let i = 0; i < want; i++) {
      const w = new SegmentWorker(i, this)
      this.workers.push(w)
      this.workerPromises.push(w.run())
    }
    Promise.all(this.workerPromises).catch(() => { /* fail() 已处理 */ })
  }

  private partPath(): string {
    return this.record.filePath + '.part'
  }

  /* ============ 分块调度 ============ */

  claimSegment(workerId: number): Segment | null {
    let seg = this.segs.find((s) => s.worker === -1 && segRemaining(s) !== 0)
    if (seg) {
      seg.worker = workerId
      return seg
    }
    // 动态分段：抢剩余最大块的后半段
    return this.trySplitLargest(workerId)
  }

  private trySplitLargest(workerId: number): Segment | null {
    const st = this.ctx.getSettings()
    const minSplit = Math.max(1, st.download.minSplitSizeMB) * 1024 * 1024
    let best: Segment | null = null
    let bestRemain = 0
    for (const s of this.segs) {
      const r = segRemaining(s)
      if (r > bestRemain) {
        bestRemain = r
        best = s
      }
    }
    if (!best || bestRemain < minSplit * 2) return null
    const newSeg: Segment = {
      idx: this.segs.length,
      start: best.start + best.downloaded + Math.floor(bestRemain / 2),
      end: best.end,
      downloaded: 0,
      worker: workerId,
      bytesAccum: 0, lastBytes: 0, speed: 0
    }
    best.end = newSeg.start - 1
    this.segs.push(newSeg)
    db.updateSegmentRange(this.record.id, best.idx, best.start, best.end)
    db.insertSegments(this.record.id, [{ idx: newSeg.idx, start: newSeg.start, end: newSeg.end, downloaded: 0 }])
    this.addLog(`动态分段 #${best.idx} → 新块 #${newSeg.idx} (${formatSize(bestRemain / 2)})`)
    return newSeg
  }

  releaseSegment(seg: Segment) {
    seg.worker = -1
    if (this.record.received === this.record.totalSize) return
    // 完成的块不再需要（保持 seg 记录以便详情展示）
  }

  onWorkerExit(_w: SegmentWorker) {
    // 所有 worker 都退出且全部分块完成 → finalize
    const allDone = this.segs.length > 0 && this.segs.every((s) => segRemaining(s) === 0)
    const anyRunning = this.segs.some((s) => s.worker !== -1)
    if (this.running && allDone && !anyRunning && !this.finalizing) {
      this.finalizing = true
      this.finalize().catch((e) => {
        this.addLog(`收尾失败: ${e instanceof Error ? e.message : e}`)
        this.finalizing = false
        this.fail(e instanceof Error ? e : new Error(String(e)))
      })
    }
  }

  /* ============ 下载 ============ */

  /** 下载一个分块（内部含指数退避重试）。抛出 = 重试耗尽或致命错误 */
  async downloadSegment(seg: Segment, worker: SegmentWorker): Promise<void> {
    const st = this.ctx.getSettings()
    const maxRetry = st.download.retryCount
    let attempt = 0
    for (;;) {
      if (!this.running || this.abortAll) return
      const ac = new AbortController()
      worker.bindAbort(ac)
      try {
        await this.requestRange(seg, worker, ac, st)
        return
      } catch (e) {
        if (!this.running || this.abortAll || (e instanceof Error && e.name === 'AbortError')) return
        const msg = e instanceof Error ? e.message : String(e)
        if (e instanceof RangeNotSupportedError) {
          this.addLog('服务器不支持 Range，退化为单流下载')
          await this.convertToSingleStream()
          return
        }
        attempt++
        if (attempt > maxRetry) throw new Error(`重试 ${maxRetry} 次后仍失败: ${msg}`)
        const delay = Math.min(60, st.download.retryDelaySec * Math.pow(2, attempt - 1)) * 1000
        this.addLog(`块 #${seg.idx} 错误: ${msg}，${delay / 1000}s 后第 ${attempt}/${maxRetry} 次重试`)
        await sleep(delay)
      } finally {
        worker.bindAbort(new AbortController()) // 解绑
      }
    }
  }

  private async requestRange(seg: Segment, worker: SegmentWorker, ac: AbortController, st: import('../../shared/types').AppSettings) {
    const url = this.record.finalUrl || this.record.url
    const offset = seg.start + seg.downloaded
    const headers: Record<string, string> = {
      'user-agent': this.record.ua || st.download.userAgent,
      accept: '*/*',
      'accept-encoding': 'identity'
    }
    if (this.record.referer) headers.referer = this.record.referer
    if (this.record.cookies) headers.cookie = this.record.cookies
    const expectRange = seg.end >= 0 || offset > 0
    if (expectRange) {
      headers.range = seg.end >= 0 ? `bytes=${offset}-${seg.end}` : `bytes=${offset}-`
    }

    const r = await httpRequest({
      url, method: 'GET', headers,
      proxy: st.proxy.mode === 'manual' ? st.proxy : null,
      timeoutSec: st.download.timeoutSec,
      signal: ac.signal
    })

    // 状态校验
    if (expectRange && offset > 0 && r.status === 200) {
      r.res.destroy()
      // 服务器忽略 Range：若是整文件段（offset=0 不可能到这里），否则需要退化
      if (seg.start === 0) {
        seg.downloaded = 0
        this.recomputeReceived()
        throw new RangeNotSupportedError()
      }
      throw new RangeNotSupportedError()
    }
    if (expectRange && r.status !== 206 && r.status !== 200) {
      r.res.destroy()
      throw new Error(`HTTP ${r.status} ${r.status === 403 ? '(403 可能需要 Referer/Cookie)' : r.status === 429 ? '(429 请求过于频繁)' : ''}`)
    }
    if (!expectRange && r.status !== 200) {
      r.res.destroy()
      throw new Error(`HTTP ${r.status}`)
    }
    if (r.status === 200 && expectRange && offset === 0 && seg.end >= 0) {
      // 服务器对 0-x 的 Range 返回完整 200 → 不支持 Range
      throw new RangeNotSupportedError()
    }

    const stream = r.res
    ac.signal.addEventListener('abort', () => stream.destroy())

    const fd = this.fd
    let pos = seg.start + seg.downloaded
    const segEnd = seg.end

    try {
      for await (const raw of stream) {
        if (!this.running || this.abortAll) return
        let chunk = raw as Buffer
        // 防止越界（服务器多发的数据）
        if (segEnd >= 0) {
          const remain = segEnd + 1 - pos
          if (remain <= 0) break
          if (chunk.length > remain) chunk = chunk.subarray(0, remain)
        }
        // 限速（任务桶 + 全局桶）
        if (this.taskBucket) await this.taskBucket.acquire(chunk.length)
        await this.ctx.globalBucket.acquire(chunk.length)
        await this.writeChunk(fd, chunk, pos)
        pos += chunk.length
        const got = pos - seg.start
        const delta = got - seg.downloaded
        seg.downloaded = got
        this.record.received += delta
        worker.addBytes(delta)
        this.meter.add(delta)
        this.maybePersist(seg)
      }
      // 流自然结束
      if (segEnd >= 0 && seg.downloaded < segEnd - seg.start + 1) {
        throw new Error(`连接提前中断（块 #${seg.idx} 已下载 ${formatSize(seg.downloaded)} / ${formatSize(segEnd - seg.start + 1)}）`)
      }
      this.persistSegmentNow(seg)
      this.ctx.events.onDirty(this.record.id)
    } catch (e) {
      if (!this.running || this.abortAll || (e instanceof Error && e.name === 'AbortError')) return
      throw e
    }
  }

  private writeBufs = new Map<number, Promise<void>>()
  private async writeChunk(fd: number, chunk: Buffer, pos: number) {
    await fsWrite(fd, chunk, pos)
  }

  private maybePersist(seg: Segment) {
    const now = Date.now()
    if (now - this.lastPersist > PERSIST_INTERVAL_MS) {
      this.lastPersist = now
      this.persistSegmentNow(seg)
      db.updateTaskFields(this.record.id, { received: this.record.received })
    }
  }

  private persistSegmentNow(seg: Segment) {
    try {
      db.updateSegment(this.record.id, seg.idx, seg.start, seg.end, seg.downloaded)
    } catch (e) {
      log.warn('persist segment failed:', e)
    }
  }

  private persistAllSegments() {
    for (const s of this.segs) db.updateSegment(this.record.id, s.idx, s.start, s.end, s.downloaded)
    db.updateTaskFields(this.record.id, { received: this.record.received })
  }

  /** 服务器不支持 Range → 重置为单流 */
  private async convertToSingleStream() {
    this.running = false
    for (const w of this.workers) w.abort()
    await Promise.allSettled(this.workerPromises)
    this.closeFd()
    this.record.segmentCount = 1
    this.record.received = 0
    this.record.totalSize = -1
    this.segs = []
    db.clearSegments(this.record.id)
    db.updateTaskFields(this.record.id, { segmentCount: 1, received: 0, totalSize: -1 })
    this.running = true
    this.initSegments(1, -1)
    const partPath = this.partPath()
    if (this.fd < 0) this.fd = fs.openSync(partPath, 'w')
    fs.ftruncateSync(this.fd, 0)
    this.spawnWorkers()
  }

  /* ============ 收尾 ============ */

  private async finalize() {
    this.recomputeReceived()
    this.persistAllSegments()
    this.closeFd()
    // 大小校验
    if (this.record.totalSize >= 0 && this.record.received !== this.record.totalSize) {
      throw new Error(`大小校验失败: 已下载 ${formatSize(this.record.received)}，应为 ${formatSize(this.record.totalSize)}`)
    }
    // .part → 正式文件（冲突自动加序号）
    const partPath = this.partPath()
    if (fs.existsSync(partPath)) {
      const finalName = dedupeFilename(this.record.savePath, this.record.filename)
      if (finalName !== this.record.filename) {
        this.record.filename = finalName
        this.record.filePath = join(this.record.savePath, finalName)
      }
      await fsRename(partPath, this.record.filePath)
    }
    db.updateTaskFields(this.record.id, {
      filename: this.record.filename, received: this.record.received
    })
    this.addLog(`下载完成: ${this.record.filePath}`)
    await this.setStatus('completed')
    this.running = false
  }

  fail(e: Error) {
    if (!this.running && this.record.status === 'failed') return
    this.running = false
    this.addLog(`任务失败: ${e.message}`)
    this.closeFd()
    void this.setStatus('failed', e.message)
  }

  /* ============ 暂停 / 取消 ============ */

  async pause(): Promise<void> {
    if (!this.running) return
    this.running = false
    this.abortAll = true
    for (const w of this.workers) w.abort()
    await Promise.allSettled(this.workerPromises)
    this.persistAllSegments()
    this.closeFd()
    await this.setStatus('paused')
  }

  async cancel(): Promise<void> {
    this.running = false
    this.abortAll = true
    for (const w of this.workers) w.abort()
    await Promise.allSettled(this.workerPromises)
    this.closeFd()
    try { fs.rmSync(this.partPath(), { force: true }) } catch { /* ignore */ }
    await this.setStatus('canceled')
  }

  /** 删除文件（删除任务且不保留文件时调用） */
  removeFile() {
    try { fs.rmSync(this.partPath(), { force: true }) } catch { /* ignore */ }
    try { fs.rmSync(this.record.filePath, { force: true }) } catch { /* ignore */ }
  }

  private closeFd() {
    if (this.fd >= 0) {
      try { fs.closeSync(this.fd) } catch { /* ignore */ }
      this.fd = -1
    }
  }
}

class RangeNotSupportedError extends Error {
  constructor() {
    super('服务器不支持 Range 分块')
    this.name = 'RangeNotSupportedError'
  }
}

function formatSize(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '?'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`
}

export { HttpTask as default }
export type { Segment as HttpSegment }
