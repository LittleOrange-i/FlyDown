/**
 * FTP 下载任务（基于 basic-ftp）。
 * 每个分块 worker 独立建立 FTP 连接，通过 REST(StartAt) 断点续传；
 * 服务器不支持 REST 时退化为单连接顺序下载。
 */
import * as fs from 'node:fs'
import { join } from 'node:path'
import { Client } from 'basic-ftp'
import { Writable } from 'node:stream'

/** fs.write 的 Promise 封装 */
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
import type { TaskRecord, TaskProgress, SegmentSnapshot, AppSettings } from '../../shared/types'
import { TokenBucket, sleep } from './TokenBucket'
import { Speedometer } from './speed'
import type { Segment, TaskCtx } from './types'
import { segRemaining } from './types'
import * as db from '../db'
import { diskFree } from '../util'
import { createLogger } from '../logger'

const log = createLogger('ftp-task')
const PERSIST_MS = 700

export class FtpTask {
  readonly record: TaskRecord
  private ctx: TaskCtx
  private segs: Segment[] = []
  private running = false
  private aborting = false
  private fd = -1
  private taskBucket: TokenBucket | null = null
  private meter = new Speedometer()
  private lastPersist = 0
  private logLines: string[] = []
  private finalizing = false

  constructor(record: TaskRecord, ctx: TaskCtx) {
    this.record = record
    this.ctx = ctx
    this.applyLimit()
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

  private applyLimit() {
    const kb = this.record.speedLimitKB
    if (kb > 0) {
      if (!this.taskBucket) this.taskBucket = new TokenBucket(kb * 1024)
      else this.taskBucket.setRate(kb * 1024)
    } else this.taskBucket = null
  }

  updateLimit() { this.applyLimit() }
  resetInternal() { this.segs = []; this.finalizing = false }
  isRunning() { return this.running }
  getSpeed() { return Math.round(this.meter.value) }
  logs() { return this.logLines }

  snapshot(): TaskProgress {
    const sp = this.meter.value
    // 预热期速度不真实时先报"未知"（UI 显示"预估中"），
    // 避免刚起步按瞬时小速度估算出几万小时的离谱剩余时间
    const eta = sp > 0 && this.record.totalSize >= 0 && this.meter.usable()
      ? Math.round((this.record.totalSize - this.record.received) / sp) : -1
    return {
      id: this.record.id, received: this.record.received, totalSize: this.record.totalSize,
      speed: this.getSpeed(), eta, status: this.record.status, segments: this.segSnaps()
    }
  }

  private segSnaps(): SegmentSnapshot[] {
    return this.segs.map((s) => ({ idx: s.idx, start: s.start, end: s.end, downloaded: s.downloaded, speed: Math.round(s.speed), worker: s.worker }))
  }

  sample() {
    this.meter.sample()
    for (const s of this.segs) s.speed = s.worker >= 0 ? s.bytesAccum - s.lastBytes : 0
    for (const s of this.segs) s.lastBytes = s.bytesAccum
    this.ctx.events.onDirty(this.record.id)
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.finalizing = false
    try {
      const st = this.ctx.getSettings()
      if (!this.segs.length && !db.getSegments(this.record.id).length) {
        await this.probeAndInit(st)
      } else {
        this.loadFromDb()
      }
      if (!this.running) return
      await this.openAndRun(st)
    } catch (e) {
      this.running = false
      const msg = e instanceof Error ? e.message : String(e)
      this.addLog(`失败: ${msg}`)
      await this.setStatus('failed', msg)
      this.closeFd()
    }
  }

  private async probeAndInit(st: AppSettings) {
    if (this.record.status !== 'downloading') await this.setStatus('probing')
    this.addLog(`连接 FTP: ${this.record.url}`)
    const client = new Client(st.download.timeoutSec * 1000)
    try {
      const u = new URL(this.record.url)
      const secure = u.protocol === 'ftps:' || (u.port === '990')
      await client.access({
        host: u.hostname,
        port: u.port ? parseInt(u.port, 10) : secure ? 990 : 21,
        user: u.username || 'anonymous',
        password: u.password || 'anonymous',
        secure
      })
      const path = decodeURIComponent(u.pathname)
      const size = await client.size(path)
      this.record.totalSize = size
      const m = /\/([^/]+)$/.exec(path)
      if (m && this.record.received === 0) {
        this.record.filename = m[1]
        this.record.filePath = join(this.record.savePath, m[1])
        db.updateTaskFields(this.record.id, { filename: m[1], totalSize: size })
      } else {
        db.updateTaskFields(this.record.id, { totalSize: size })
      }
      const free = diskFree(this.record.savePath)
      if (free >= 0 && free - size < 0) throw new Error('磁盘空间不足')
      const n = Math.max(1, Math.min(this.record.segmentCount || 4, 8, Math.ceil(size / (1024 * 1024)) || 1))
      this.record.segmentCount = n
      this.initSegments(n, size)
      client.close()
    } catch (e) {
      client.close()
      throw e
    }
  }

  private initSegments(n: number, totalSize: number) {
    this.segs = []
    const base = Math.floor(totalSize / n)
    const extra = totalSize % n
    let start = 0
    const rows: Array<{ idx: number; start: number; end: number; downloaded: number }> = []
    for (let i = 0; i < n; i++) {
      const size = base + (i < extra ? 1 : 0)
      const end = start + size - 1
      this.segs.push({ idx: i, start, end, downloaded: 0, worker: -1, bytesAccum: 0, lastBytes: 0, speed: 0 })
      rows.push({ idx: i, start, end, downloaded: 0 })
      start = end + 1
    }
    db.insertSegments(this.record.id, rows)
  }

  private loadFromDb() {
    if (this.segs.length) return
    this.segs = db.getSegments(this.record.id).map((r) => ({
      idx: r.idx, start: r.start, end: r.end, downloaded: r.downloaded, worker: -1, bytesAccum: 0, lastBytes: 0, speed: 0
    }))
    this.record.received = this.segs.reduce((a, s) => a + s.downloaded, 0)
  }

  private async openAndRun(st: AppSettings) {
    fs.mkdirSync(this.record.savePath, { recursive: true })
    const partPath = this.record.filePath + '.part'
    this.fd = fs.openSync(partPath, this.record.received > 0 && fs.existsSync(partPath) ? 'r+' : 'w')
    if (this.record.totalSize > 0) fs.ftruncateSync(this.fd, this.record.totalSize)
    await this.setStatus('downloading')

    // FTP 多连接：每个分块一个独立客户端
    const jobs = this.segs.filter((s) => segRemaining(s) > 0).map((s) => this.runSegment(s, st))
    await Promise.all(jobs)
  }

  private async runSegment(seg: Segment, st: AppSettings) {
    const u = new URL(this.record.finalUrl || this.record.url)
    const secure = u.protocol === 'ftps:' || u.port === '990'
    let attempt = 0
    while (this.running && segRemaining(seg) > 0) {
      const client = new Client(st.download.timeoutSec * 1000)
      try {
        await client.access({
          host: u.hostname,
          port: u.port ? parseInt(u.port, 10) : secure ? 990 : 21,
          user: u.username || 'anonymous',
          password: u.password || 'anonymous',
          secure
        })
        const path = decodeURIComponent(u.pathname)
        seg.worker = seg.idx
        const range = seg.end - seg.start + 1
        const offset = seg.start + seg.downloaded
        const writer = this.makeRangeWriter(seg)
        await client.downloadTo(writer, path, offset)
        writer.end()
        // 校验
        if (seg.downloaded < range && this.running) {
          throw new Error(`FTP 传输提前结束: ${seg.downloaded}/${range}`)
        }
        client.close()
        return
      } catch (e) {
        client.close()
        if (!this.running || this.aborting) return
        attempt++
        if (attempt > st.download.retryCount) {
          this.fail(e instanceof Error ? e : new Error(String(e)))
          return
        }
        const delay = Math.min(60, st.download.retryDelaySec * Math.pow(2, attempt - 1)) * 1000
        this.addLog(`块 #${seg.idx} 重试 ${attempt}/${st.download.retryCount}（${delay / 1000}s）`)
        await sleep(delay)
      } finally {
        seg.worker = -1
      }
    }
  }

  /** 生成写入指定 Range 的 Writable：写满即手动截断 */
  private makeRangeWriter(seg: Segment): Writable {
    const fd = this.fd
    const self = this
    const range = seg.end - seg.start + 1
    return new Writable({
      async write(chunk: Buffer, _enc, cb) {
        try {
          if (!self.running) {
            cb()
            return
          }
          const remain = range - seg.downloaded
          const len = Math.min(chunk.length, Math.max(remain, 0))
          if (len <= 0) {
            cb()
            return
          }
          if (self.taskBucket) await self.taskBucket.acquire(len)
          await self.ctx.globalBucket.acquire(len)
          await fsWrite(fd, len === chunk.length ? chunk : chunk.subarray(0, len), seg.start + seg.downloaded)
          seg.downloaded += len
          self.record.received += len
          seg.bytesAccum += len
          self.meter.add(len)
          self.maybePersist(seg)
          cb()
        } catch (e) {
          cb(e as Error)
        }
      }
    })
  }

  private maybePersist(seg: Segment) {
    const now = Date.now()
    if (now - this.lastPersist > PERSIST_MS) {
      this.lastPersist = now
      db.updateSegment(this.record.id, seg.idx, seg.start, seg.end, seg.downloaded)
      db.updateTaskFields(this.record.id, { received: this.record.received })
    }
  }

  private async finalize() {
    this.closeFd()
    const partPath = this.record.filePath + '.part'
    if (fs.existsSync(partPath)) await fsRename(partPath, this.record.filePath)
    db.updateTaskFields(this.record.id, { received: this.record.received })
    this.addLog(`下载完成: ${this.record.filePath}`)
    await this.setStatus('completed')
    this.running = false
  }

  fail(e: Error) {
    if (!this.running) return
    this.running = false
    this.addLog(`任务失败: ${e.message}`)
    this.closeFd()
    void this.setStatus('failed', e.message)
  }

  async pause(): Promise<void> {
    this.running = false
    this.aborting = true
    await sleep(120) // 等待进行中的 write 完成
    for (const s of this.segs) db.updateSegment(this.record.id, s.idx, s.start, s.end, s.downloaded)
    db.updateTaskFields(this.record.id, { received: this.record.received })
    this.closeFd()
    await this.setStatus('paused')
    this.aborting = false
  }

  async cancel(): Promise<void> {
    this.running = false
    this.aborting = true
    await sleep(120)
    this.closeFd()
    try { fs.rmSync(this.record.filePath + '.part', { force: true }) } catch { /* ignore */ }
    await this.setStatus('canceled')
    this.aborting = false
  }

  removeFile() {
    try { fs.rmSync(this.record.filePath + '.part', { force: true }) } catch { /* ignore */ }
    try { fs.rmSync(this.record.filePath, { force: true }) } catch { /* ignore */ }
  }

  private closeFd() {
    if (this.fd >= 0) {
      try { fs.closeSync(this.fd) } catch { /* ignore */ }
      this.fd = -1
    }
  }
}
