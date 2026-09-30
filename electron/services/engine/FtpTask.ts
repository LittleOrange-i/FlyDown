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
import { dedupeFilename, diskFree, sanitizeFilename } from '../util'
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
  /** 任务已从管理器删除：finalize 看到该标记就不再改名落盘，避免与删除文件竞态 */
  private abandoned = false
  /** 进行中的 FTP 客户端连接：暂停/取消时主动断开，避免 basic-ftp 把剩余区间传到 EOF */
  private clients = new Set<Client>()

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
  resetInternal() { this.segs = []; this.finalizing = false; this.abandoned = false }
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
      // 服务器给出更准确的文件名：仅在用户未手动指定时替换（与 HttpTask 行为一致）
      const m = /\/([^/]+)$/.exec(path)
      if (m && !this.record.userNamed && this.record.received === 0) {
        const name = sanitizeFilename(m[1])
        if (name && name !== this.record.filename) {
          this.record.filename = name
          this.record.filePath = join(this.record.savePath, name)
        }
        db.updateTaskFields(this.record.id, { filename: this.record.filename, totalSize: size })
      } else {
        db.updateTaskFields(this.record.id, { totalSize: size })
      }
      const free = diskFree(this.record.savePath)
      if (free >= 0 && size > 0 && free - size < 0) throw new Error('磁盘空间不足')
      // 未知大小（SIZE 不支持，返回 -1）→ 单流流式下载；已知大小才按分块切。
      // 此前 -1 会直接进入分段函数生成 end=-2 的非法分段，0 字节"假完成"
      const n = size > 0
        ? Math.max(1, Math.min(this.record.segmentCount || 4, 8, Math.ceil(size / (1024 * 1024)) || 1))
        : 1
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
    if (totalSize <= 0) {
      // 大小未知 → 单一流式段（end=-1），从当前进度（REST offset）传到连接结束
      this.segs.push({ idx: 0, start: 0, end: -1, downloaded: 0, worker: -1, bytesAccum: 0, lastBytes: 0, speed: 0 })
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
    // 先判断 .part 是否存在再决定打开方式：.part 丢失但进度存在时必须把进度归零重下，
    // 否则会按旧偏移往全新文件里写，留下永久空洞（与 HttpTask 的同类防护对齐）
    const havePart = fs.existsSync(partPath)
    if (this.record.received > 0 && havePart) {
      this.fd = fs.openSync(partPath, 'r+')
    } else {
      if (this.record.received > 0 && !havePart) {
        this.addLog('.part 文件丢失，重新下载')
        this.record.received = 0
        for (const s of this.segs) {
          s.downloaded = 0
          db.updateSegment(this.record.id, s.idx, s.start, s.end, 0)
        }
        db.updateTaskFields(this.record.id, { received: 0 })
      }
      this.fd = fs.openSync(partPath, 'w')
    }
    if (this.record.totalSize > 0) fs.ftruncateSync(this.fd, this.record.totalSize)
    await this.setStatus('downloading')

    // FTP 多连接：每个分块一个独立客户端（未知大小的流式段只有一条）
    const jobs = this.segs.filter((s) => s.end < 0 || segRemaining(s) > 0).map((s) => this.runSegment(s, st))
    await Promise.all(jobs)
    if (!this.running) return // 暂停/取消/失败场景交回控制方
    // 全部分块传输完成 → 收尾。此前 finalize() 定义了但从未被调用，FTP 任务永远停在"下载中"
    try {
      await this.finalize()
    } catch (e) {
      this.fail(e instanceof Error ? e : new Error(String(e)))
    }
  }

  private async runSegment(seg: Segment, st: AppSettings) {
    const u = new URL(this.record.finalUrl || this.record.url)
    const secure = u.protocol === 'ftps:' || u.port === '990'
    // end=-1 表示未知大小的流式段：从当前进度（REST offset）传到连接结束
    const streaming = seg.end < 0
    const range = streaming ? Infinity : seg.end - seg.start + 1
    let attempt = 0
    while (this.running) {
      if (!streaming && segRemaining(seg) <= 0) return
      const client = new Client(st.download.timeoutSec * 1000)
      this.clients.add(client)
      let closedEarly = false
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
        const offset = seg.start + seg.downloaded
        // 区间写满后主动断开连接：basic-ftp 的 downloadTo 只有起始偏移没有结束偏移，
        // 不主动断会一直把数据传到文件尾（N 条连接 ≈ N/2 倍流量白白传完）
        const writer = this.makeRangeWriter(seg, range, () => {
          closedEarly = true
          this.closeClient(client)
        })
        try {
          await client.downloadTo(writer, path, offset)
        } catch (e) {
          if (!closedEarly) throw e // 写满主动断开导致的传输中断属于正常结束
        }
        writer.end()
        if (streaming) {
          // 流结束 = 整个资源已下完：给段封口并回填总大小，否则永远等不到"全部完成"
          seg.end = seg.start + seg.downloaded - 1
          if (this.record.totalSize < 0 && this.record.received > 0) {
            this.record.totalSize = this.record.received
            db.updateTaskFields(this.record.id, { totalSize: this.record.totalSize })
          }
        } else if (seg.downloaded < range && this.running) {
          throw new Error(`FTP 传输提前结束: ${seg.downloaded}/${range}`)
        }
        this.closeClient(client)
        return
      } catch (e) {
        this.closeClient(client)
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

  private closeClient(client: Client) {
    if (!this.clients.delete(client)) return
    try { client.close() } catch { /* ignore */ }
  }

  private closeAllClients() {
    for (const c of this.clients) {
      try { c.close() } catch { /* ignore */ }
    }
    this.clients.clear()
  }

  /** 生成写入指定区间的 Writable：写满后触发 onFilled（调用方借此主动断开数据连接） */
  private makeRangeWriter(seg: Segment, range: number, onFilled: () => void): Writable {
    const fd = this.fd
    const self = this
    let filled = false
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
            if (!filled) {
              filled = true
              onFilled()
            }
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
          if (seg.downloaded >= range && !filled) {
            filled = true
            onFilled()
          }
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
    this.finalizing = true
    try {
      // 任务已被删除：不再改名落盘，直接清理临时文件，避免与后台删除文件竞态留下孤儿文件
      if (this.abandoned) {
        this.closeFd()
        this.clearFiles()
        return
      }
      this.closeFd()
      // 大小校验（未知大小跳过）：校验不过宁可报失败，也不能把残缺文件改名成正式产物
      if (this.record.totalSize >= 0 && this.record.received !== this.record.totalSize) {
        throw new Error(`大小校验失败: 已下载 ${this.record.received} 字节，应为 ${this.record.totalSize} 字节`)
      }
      // .part → 正式文件（冲突自动加序号；Windows 下句柄/杀软占用重试几次）
      const partPath = this.record.filePath + '.part'
      if (fs.existsSync(partPath)) {
        const finalName = dedupeFilename(this.record.savePath, this.record.filename)
        if (finalName !== this.record.filename) {
          this.record.filename = finalName
          this.record.filePath = join(this.record.savePath, finalName)
        }
        let renameErr: unknown = null
        for (let i = 0; i < 5; i++) {
          try {
            await fsRename(partPath, this.record.filePath)
            renameErr = null
            break
          } catch (e) {
            renameErr = e
            await sleep(200 * (i + 1))
          }
        }
        if (renameErr) throw renameErr instanceof Error ? renameErr : new Error(String(renameErr))
      }
      db.updateTaskFields(this.record.id, { filename: this.record.filename, received: this.record.received })
      this.addLog(`下载完成: ${this.record.filePath}`)
      await this.setStatus('completed')
    } finally {
      this.finalizing = false
      this.running = false
    }
  }

  fail(e: Error) {
    if (!this.running) return
    this.running = false
    this.addLog(`任务失败: ${e.message}`)
    this.closeFd()
    void this.setStatus('failed', e.message)
  }

  async pause(): Promise<void> {
    // 收尾(改名)阶段点暂停 → 让它按"已完成"收尾，避免收尾一半被压回暂停态
    if (this.finalizing) return
    this.running = false
    this.aborting = true
    this.closeAllClients()
    await sleep(120) // 等待进行中的 write 完成
    for (const s of this.segs) db.updateSegment(this.record.id, s.idx, s.start, s.end, s.downloaded)
    db.updateTaskFields(this.record.id, { received: this.record.received })
    this.closeFd()
    await this.setStatus('paused')
    this.aborting = false
  }

  async cancel(): Promise<void> {
    if (this.finalizing) return
    this.running = false
    this.aborting = true
    this.closeAllClients()
    await sleep(120)
    this.closeFd()
    try { fs.rmSync(this.record.filePath + '.part', { force: true }) } catch { /* ignore */ }
    await this.setStatus('canceled')
    this.aborting = false
  }

  /** 删除文件（删除任务且不保留文件时调用） */
  removeFile() {
    this.abandoned = true
    this.clearFiles()
  }

  /** 仅清理磁盘文件、不打废弃标记（"重新下载"用） */
  clearFiles() {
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
