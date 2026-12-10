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
import { httpRequest, probeUrl, httpErrorMessage } from './probe'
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

/**
 * 同步预分配上限。
 * 大文件（如 10GB+）的 ftruncateSync 在 NTFS 上会同步把整个文件写零，
 * 期间主线程被完全阻塞 → 表现为"刚起步没速度 / 界面卡顿 / 删除无响应"，
 * 已建立的连接也会因为没人读而超时被重置（日志里的 "aborted"）。
 * 超过该大小改为让 fs.write 按 position 惰性扩展（稀疏写入），效果等同且几乎瞬时。
 */
const PREALLOCATE_MAX_BYTES = 64 * 1024 * 1024

/** 瞬时网络错误特征：连接被重置/超时/提前关闭，这类错误重试间隔应短一些。
 * 注意必须包含本项目自己抛出的中文错误消息（"连接超时"/"连接提前中断"），
 * 否则服务器短暂僵死几秒就会耗尽普通重试预算，把整个任务判死 */
const TRANSIENT_ERR_RE =
  /aborted|ECONNRESET|ECONNABORTED|ETIMEDOUT|socket hang up|EPIPE|premature close|ERR_STREAM_PREMATURE_CLOSE|连接超时|连接提前中断/i

/** 取消/暂停时最多等待 worker 收敛的时间，避免删除任务时干等重试退避 */
const DRAIN_TIMEOUT_MS = 3000

/**
 * 重新解析"最终地址"的最小间隔与最大次数。
 * 重定向后的地址常带一次性签名（对象存储 / CDN 的 auth_key、OSS 的 Expires 等），
 * 有效期往往只有几十分钟，大文件下载途中会失效 → 分块请求开始返回 403/404。
 * 这时要用原始 URL 重新探测一次拿到新地址，但必须节流以免把源站打爆。
 */
const FINAL_URL_REFRESH_INTERVAL_MS = 30_000
const FINAL_URL_REFRESH_MAX = 5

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
  /** 退化单流转换进行中（防止多个 worker 并发触发） */
  private converting = false
  /** 上次重新解析最终地址的时间戳 / 次数（见 FINAL_URL_REFRESH_*） */
  private lastFinalUrlRefresh = 0
  private finalUrlRefreshCount = 0
  /** 资源探测(HEAD/GET)的中止控制器：暂停/取消时立即中断进行中的探测，
   *  避免"点了暂停/继续却没反应，一直卡在连接中/预估中" */
  private probeAc: AbortController | null = null
  /** 任务已从管理器删除：finalize 看到该标记就不再改名落盘，避免与删除文件竞态 */
  abandoned = false

  constructor(record: TaskRecord, ctx: TaskCtx) {
    this.record = record
    this.ctx = ctx
    this.applyLimit()
  }

  /**
   * 后台删除文件（带重试与日志）。
   * Windows 下刚 close 的句柄可能尚未完全释放、或被杀软/资源管理器短暂占用，
   * 直接 rm 一次常以 EPERM/EBUSY 失败 —— 之前静默吞掉导致 .part 永远残留。
   */
  private async rmFile(path: string) {
    try {
      await fs.promises.rm(path, { force: true, maxRetries: 5, retryDelay: 200 })
    } catch (e) {
      log.warn('删除文件失败:', path, e)
    }
  }

  /* ============ 状态辅助 ============ */

  private addLog(line: string) {
    const ts = new Date().toLocaleTimeString()
    this.logLines.push(`[${ts}] ${line}`)
    if (this.logLines.length > 200) this.logLines.shift()
    this.ctx.events.onLog(this.record.id, line)
  }

  private async setStatus(s: TaskStatus, err?: string) {
    // 进入非活跃状态（完成/暂停/失败/取消）时把速度计归零，
    // 否则 EWMA 残存速度会指数衰减而不是立即归零，界面会在任务结束后仍显示下载速度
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
    // "重新下载"会让任务重新走完整生命周期：必须清掉废弃标记，
    // 否则 finalize 会跳过落盘分支，任务在 100% 时永久卡在"下载中"
    this.abandoned = false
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
    // 剩余时间只在速度已"真实"时计算（预热期一律返回 -1）：
    // 刚起步头几秒只有零星字节，按 (剩余字节 / 瞬时速度) 估算会得到几万小时这种
    // 离谱结果，且对用户毫无参考价值。UI 会在该阶段显示"预估中"。
    if (sp <= 0 || this.record.totalSize < 0 || !this.meter.usable()) return -1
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
    // 限制在 [0, totalSize] 区间：避免因服务器数据多发或动态分段导致进度溢出让 UI 显示“已超过总量”
    let sum = this.segs.reduce((a, s) => a + s.downloaded, 0)
    if (this.record.totalSize > 0 && sum > this.record.totalSize) sum = this.record.totalSize
    if (sum < 0) sum = 0
    this.record.received = sum
  }

  /* ============ 生命周期 ============ */

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.abortAll = false
    this.finalizing = false
    this.lastFinalUrlRefresh = 0
    this.finalUrlRefreshCount = 0
    this.meter = new Speedometer()
    this.probeAc = new AbortController()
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

  /** 探测 + 分段（新任务）或校验资源一致性（续传）。
   *
   *  只分三种情况：
   *  1. 全新任务（内存与 DB 都没有分块）→ 完整探测并初始化分块；
   *  2. 应用重启后从 DB 恢复（内存为空、DB 有分块）→ 探测校验远端是否变化/刷新签名地址；
   *  3. 同一会话内暂停/失败后恢复（内存已有分块）→ 不再重新探测，直接用内存分块续传。
   *
   *  第 3 种情况曾经也走 revalidate：每次恢复都重新 HEAD/GET 一次远端，只要元数据
   *  （ETag/Last-Modified/大小，常见于带 token/CDN 的链接）和暂停前"看起来不同"，
   *  就被误判成"远端资源已变化"→ 清空全部进度重新下载，表现为
   *  "恢复后又连接中/预估中，然后从 0 开始"。同会话内暂停不可能改内容，应直接续传；
   *  若暂停期间链接已过期，各分块请求会收到 401/403 再走 refreshFinalUrl 换新地址。
   */
  private async prepare(): Promise<void> {
    const st = this.ctx.getSettings()
    const fresh = this.segs.length === 0 && db.getSegments(this.record.id).length === 0
    if (fresh) {
      await this.setStatusInternal('probing')
      await this.probeAndInit(st)
    } else if (this.segs.length === 0) {
      await this.setStatusInternal('probing')
      await this.revalidate(st)
    }
  }

  private async setStatusInternal(s: TaskStatus) {
    if (this.record.status !== s) await this.setStatus(s)
  }

  private async probeAndInit(st: import('../../shared/types').AppSettings) {
    this.addLog(`探测资源: ${this.record.url}`)
    const proxy = st.proxy.mode === 'manual' ? st.proxy : null
    let p: import('./probe').ProbeResult
    try {
      p = await probeUrl(this.record.url, {
        ua: this.record.ua || st.download.userAgent,
        referer: this.record.referer,
        cookies: this.record.cookies,
        authHeader: this.record.authHeader,
        proxy,
        timeoutSec: st.download.timeoutSec,
        signal: this.probeAc?.signal
      })
    } catch (e) {
      // 暂停/取消会中断探测（避免空等超时），中断不算启动失败
      if (!this.running || this.abortAll || (e instanceof Error && e.name === 'AbortError')) return
      throw e
    }
    if (!this.running) return
    // 探测会手动跟随重定向：真正的数据地址（多为 CDN / 对象存储）与原始链接往往不同主机，
    // 后续所有分块都直连 finalUrl，少一次跳转 = 少一次握手，多线程才能跑满
    if (p.finalUrl && p.finalUrl !== this.record.url && p.finalUrl !== this.record.finalUrl) {
      const host = (() => { try { return new URL(p.finalUrl).host } catch { return '' } })()
      this.addLog(`已解析重定向 → ${host || p.finalUrl}`)
    }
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

  /** 续传前校验 ETag / Last-Modified，并刷新重定向后的最终地址 */
  private async revalidate(st: import('../../shared/types').AppSettings) {
    // 需要探测的三种情况：有校验依据、大小未知（上次探测可能没拿到）、
    // 用了重定向地址（签名类地址每次续传都必须换新的，否则一恢复就 403）
    const needProbe =
      !!this.record.etag ||
      !!this.record.lastModified ||
      this.record.totalSize < 0 ||
      (!!this.record.finalUrl && this.record.finalUrl !== this.record.url)
    if (!needProbe) return
    try {
      const proxy = st.proxy.mode === 'manual' ? st.proxy : null
      const p = await probeUrl(this.record.url, {
        ua: this.record.ua || st.download.userAgent,
        referer: this.record.referer, cookies: this.record.cookies,
        proxy, timeoutSec: Math.min(st.download.timeoutSec, 15),
        signal: this.probeAc?.signal
      })
      if (!this.running) return
      // 最终地址可能带有效期，续传时无条件换成最新解析结果
      if (p.finalUrl && p.finalUrl !== this.record.finalUrl) {
        this.record.finalUrl = p.finalUrl
        db.updateTaskFields(this.record.id, { finalUrl: p.finalUrl })
      }
      const changed =
        (this.record.etag && p.etag && this.record.etag !== p.etag) ||
        (this.record.lastModified && p.lastModified && this.record.lastModified !== p.lastModified) ||
        (p.size > 0 && this.record.totalSize > 0 && p.size !== this.record.totalSize)
      if (changed) {
        this.addLog('远端资源已变化，重新下载')
        this.resetForRestart()
        return
      }
      // 从 DB 恢复分块
      this.loadSegmentsFromDb()
      // 上次没探到大小（例如源站 HEAD 不给 Content-Length），这次探到了：
      // 补充总大小并给"未知大小"的单流段封口，避免续传后一直显示未知大小
      if (p.size > 0 && this.record.totalSize < 0) {
        this.record.totalSize = p.size
        db.updateTaskFields(this.record.id, { totalSize: p.size })
        for (const s of this.segs) {
          if (s.end < 0) {
            s.end = p.size - 1
            db.updateSegment(this.record.id, s.idx, s.start, s.end, s.downloaded)
          }
        }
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
    if (!this.running) return
    fs.mkdirSync(this.record.savePath, { recursive: true })
    const partPath = this.partPath()
    // 先判断 .part 是否存在，再决定怎么打开：
    // 之前是先 openSync('w')（会创建文件）再 existsSync，检测永远为真，
    // 导致 .part 丢失时带着旧进度继续写 → 文件出现永久空洞，续传必然损坏
    const havePart = fs.existsSync(partPath)
    if (this.record.received > 0 && havePart) {
      this.fd = fs.openSync(partPath, 'r+')
    } else {
      if (this.record.received > 0 && !havePart) {
        // .part 丢失但进度存在 → 进度归零重下
        this.addLog('.part 文件丢失，重新下载')
        this.record.received = 0
        for (const s of this.segs) s.downloaded = 0
        this.persistAllSegments()
      }
      this.fd = fs.openSync(partPath, 'w')
      // 只对小文件预分配；大文件交给 fs.write 惰性扩展，避免主线程被写零卡死
      const totalSize = this.record.totalSize
      if (totalSize > 0 && totalSize <= PREALLOCATE_MAX_BYTES) fs.ftruncateSync(this.fd, totalSize)
      else fs.ftruncateSync(this.fd, 0)
    }

    // 打开文件期间可能已被暂停（如恢复启动的瞬间点了暂停）：
    // 不再强行置为 downloading / 拉起连接，避免把刚设置的 paused 状态覆盖掉
    if (!this.running) {
      this.closeFd()
      return
    }
    await this.setStatus('downloading')
    if (!this.running) {
      // setStatus 的 await 间隙被暂停 → 关闭句柄并回到暂停态，不启动连接
      this.closeFd()
      await this.setStatus('paused')
      return
    }
    this.spawnWorkers()
  }

  private spawnWorkers() {
    const activeSegs = this.segs.filter((s) => segRemaining(s) !== 0)
    const want = Math.min(this.record.segmentCount, Math.max(activeSegs.length, 1))
    this.workers = []
    this.workerPromises = []
    for (let i = 0; i < want; i++) {
      const w = new SegmentWorker(i, this)
      const p = w.run()
      w.promise = p // 记录 promise，便于 convertToSingleStream 排除调用者自身，避免自等待死锁
      this.workers.push(w)
      this.workerPromises.push(p)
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
      // 该分段已经完全下载（剩余字节数 <= 0），直接跳过，不再发起 Range 请求
      if (seg.end >= 0 && seg.downloaded >= seg.end - seg.start + 1) {
        this.persistSegmentNow(seg)
        this.ctx.events.onDirty(this.record.id)
        return
      }
      const ac = new AbortController()
      worker.bindAbort(ac)
      try {
        await this.requestRange(seg, worker, ac, st)
        return
      } catch (e) {
        if (!this.running || this.abortAll || (e instanceof Error && e.name === 'AbortError')) return
        // 服务器拒绝 Range：多半发生在续传或动态分段边界处
        if (e instanceof RangeNotSatisfiableError) {
          // 未知大小的单流段（end=-1）也必须封口，否则 worker 会用同一 offset
          // 反复发起请求 → 再次 416 → 无限循环请求打爆服务器
          if (seg.end < 0) {
            seg.end = seg.start + seg.downloaded - 1
            if (this.record.totalSize < 0 && this.record.received > 0) {
              this.record.totalSize = this.record.received
              db.updateTaskFields(this.record.id, { totalSize: this.record.totalSize })
            }
          }
          this.addLog(`块 #${seg.idx} 已无可用区间，按完成处理`)
          // 标记该块"已下载完毕"防止后续再尝试；其它块继续
          if (seg.end >= 0) seg.downloaded = seg.end - seg.start + 1
          this.recomputeReceived()
          this.persistSegmentNow(seg)
          this.ctx.events.onDirty(this.record.id)
          return
        }
        // 401/403/404 且用的是重定向后的地址：多半是签名过期，重新解析一次再重试
        if (
          e instanceof HttpStatusError &&
          (e.status === 401 || e.status === 403 || e.status === 404) &&
          this.record.finalUrl &&
          this.record.finalUrl !== this.record.url &&
          (await this.refreshFinalUrl())
        ) {
          this.addLog(`块 #${seg.idx} HTTP ${e.status}，下载地址已过期，重新解析后重试`)
          continue
        }
        const msg = e instanceof Error ? e.message : String(e)
        if (e instanceof RangeNotSupportedError) {
          this.addLog('服务器不支持 Range，退化为单流下载')
          await this.convertToSingleStream(worker)
          return
        }
        // 瞬时网络错误（连接重置/超时等）给更大的重试预算：
        // 大文件收尾阶段一条连接抖动几次就把整个任务判死，是"快结束时报错"的常见来源
        const transient = TRANSIENT_ERR_RE.test(msg)
        const maxAttempt = transient ? Math.max(maxRetry * 3, 10) : maxRetry
        attempt++
        if (attempt > maxAttempt) throw new Error(`重试 ${maxAttempt} 次后仍失败: ${msg}`)
        // 连接被重置/超时属于瞬时错误：用短固定间隔快速重试（否则会长时间"十几K或没速度"）；
        // 其它错误（HTTP 4xx/5xx）才走指数退避，避免把服务器打死。
        const backoff = st.download.retryDelaySec * Math.pow(2, attempt - 1)
        const delaySec = transient ? Math.min(2, st.download.retryDelaySec) : backoff
        const delay = Math.min(60, delaySec) * 1000
        this.addLog(`块 #${seg.idx} 错误: ${msg}，${delay / 1000}s 后第 ${attempt}/${maxAttempt} 次重试`)
        await this.waitOrAbort(delay)
        if (!this.running || this.abortAll) return
      } finally {
        worker.bindAbort(new AbortController()) // 解绑
      }
    }
  }

  /** 可中断的等待：暂停/取消时立刻返回，不再干等重试退避（否则取消/删除会卡住） */
  private async waitOrAbort(ms: number): Promise<void> {
    const step = 200
    let waited = 0
    while (waited < ms) {
      if (!this.running || this.abortAll) return
      await sleep(Math.min(step, ms - waited))
      waited += step
    }
  }

  /**
   * 重新解析最终下载地址。
   * 重定向目标常是带签名的临时地址（OSS/CDN 的 auth_key、Expires），大文件下载途中会失效，
   * 此时所有分块都会 403/404。用原始 URL 重新走一次探测即可拿到新地址。
   * 做了最小间隔 + 次数上限，避免每次失败都去打源站。
   * @returns 是否拿到了新的地址（调用方据此决定是否立即重试）
   */
  private async refreshFinalUrl(): Promise<boolean> {
    const now = Date.now()
    if (now - this.lastFinalUrlRefresh < FINAL_URL_REFRESH_INTERVAL_MS) return false
    if (this.finalUrlRefreshCount >= FINAL_URL_REFRESH_MAX) return false
    this.lastFinalUrlRefresh = now
    this.finalUrlRefreshCount++
    const st = this.ctx.getSettings()
    try {
      const p = await probeUrl(this.record.url, {
        ua: this.record.ua || st.download.userAgent,
        referer: this.record.referer, cookies: this.record.cookies, authHeader: this.record.authHeader,
        proxy: st.proxy.mode === 'manual' ? st.proxy : null,
        timeoutSec: Math.min(st.download.timeoutSec, 15),
        signal: this.probeAc?.signal
      })
      if (!this.running || !p.finalUrl || p.finalUrl === this.record.finalUrl) return false
      this.record.finalUrl = p.finalUrl
      db.updateTaskFields(this.record.id, { finalUrl: p.finalUrl })
      return true
    } catch {
      return false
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
    if (this.record.authHeader) headers['Authorization'] = this.record.authHeader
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
    // 服务器返回 416：Range 越界。说明该 offset 已经在文件末端之外，按"段已完成"处理
    if (r.status === 416) {
      r.res.destroy()
      throw new RangeNotSatisfiableError()
    }
    if (expectRange && r.status !== 206 && r.status !== 200) {
      const msg = httpErrorMessage(r.status, r.headers)
      r.res.destroy()
      throw new HttpStatusError(r.status, msg)
    }
    if (!expectRange && r.status !== 200) {
      const msg = httpErrorMessage(r.status, r.headers)
      r.res.destroy()
      throw new HttpStatusError(r.status, msg)
    }
    if (r.status === 200 && expectRange && offset === 0 && seg.end >= 0) {
      // 服务器对 0-x 的 Range 返回完整 200 → 不支持 Range
      throw new RangeNotSupportedError()
    }

    const stream = r.res
    ac.signal.addEventListener('abort', () => stream.destroy())

    const fd = this.fd
    let pos = seg.start + seg.downloaded
    // 记录请求发起时的边界：若期间该块被"动态分段"切走一半（end 收缩），
    // 流提前结束属于正常切割结果，而不是"连接提前中断"
    const endAtStart = seg.end

    try {
      for await (const raw of stream) {
        if (!this.running || this.abortAll) return
        let chunk = raw as Buffer
        // 防止越界（服务器多发的数据）。
        // 关键：用实时 seg.end 而不是发起时捕获的快照 —— 该块被动态分段切割后
        // end 会收缩，旧连接必须立刻停在新边界，否则会覆盖新分块的区间导致数据损坏
        if (seg.end >= 0) {
          const remain = seg.end + 1 - pos
          if (remain <= 0) break
          if (chunk.length > remain) chunk = chunk.subarray(0, remain)
        }
        // 限速（任务桶 + 全局桶）
        if (this.taskBucket) await this.taskBucket.acquire(chunk.length)
        await this.ctx.globalBucket.acquire(chunk.length)
        // 限速 await 期间边界可能又被切割过一次，写盘前再复查一次，
        // 消除"检查后-写入前"窗口内的越界写（写盘调用前无 await，此处检查是原子的）
        if (seg.end >= 0) {
          const remain = seg.end + 1 - pos
          if (remain <= 0) break
          if (chunk.length > remain) chunk = chunk.subarray(0, remain)
        }
        await this.writeChunk(fd, chunk, pos)
        pos += chunk.length
        const got = pos - seg.start
        const delta = got - seg.downloaded
        seg.downloaded = got
        // 单段内不可能超：write 已按 remain 截断；这里仍做一次兜底，避免任何极端情况下 received > totalSize
        if (this.record.totalSize > 0) {
          this.record.received = Math.min(this.record.totalSize, this.record.received + delta)
        } else {
          this.record.received += delta
        }
        worker.addBytes(delta)
        this.meter.add(delta)
        this.maybePersist(seg)
      }
      // 流自然结束
      if (seg.end < 0) {
        // 未知大小（单流）：流结束 = 整个资源已下完，给段封口并回填 totalSize，
        // 否则该段 remaining 永远是 -1，onWorkerExit 永远等不到"全部完成"
        seg.end = pos - 1
        seg.downloaded = pos - seg.start
        if (this.record.totalSize < 0 && this.record.received > 0) {
          this.record.totalSize = this.record.received
          db.updateTaskFields(this.record.id, { totalSize: this.record.totalSize })
        }
      } else if (seg.end !== endAtStart) {
        // 下载期间被动态分段切走了尾部：剩余区间已归属新块，本段到此为止属正常完成
      } else if (seg.downloaded < seg.end - seg.start + 1) {
        throw new Error(`连接提前中断（块 #${seg.idx} 已下载 ${formatSize(seg.downloaded)} / ${formatSize(seg.end - seg.start + 1)}）`)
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

  /** 服务器不支持 Range → 重置为单流。current = 触发本次退化的 worker（其 promise 不能等自己） */
  private async convertToSingleStream(current: SegmentWorker) {
    // 多个 worker 可能同时发现"不支持 Range"，只允许一个执行退化，其余等待完成
    if (this.converting) {
      while (this.converting && this.running) await sleep(100)
      return
    }
    this.converting = true
    this.running = false
    const others = this.workers.filter((w) => w !== current)
    for (const w of others) w.abort()
    // 只等"其它"worker 退出。之前 Promise.allSettled(this.workerPromises) 里包含
    // 调用者自身的 promise → 等自己结束 → 永久死锁，任务卡死在"下载中"
    await Promise.race([
      Promise.allSettled(others.map((w) => w.promise ?? Promise.resolve())),
      sleep(DRAIN_TIMEOUT_MS)
    ])
    this.closeFd()
    this.record.segmentCount = 1
    this.record.received = 0
    this.record.totalSize = -1
    this.segs = []
    db.clearSegments(this.record.id)
    db.updateTaskFields(this.record.id, { segmentCount: 1, received: 0, totalSize: -1 })
    // 转换期间可能已被暂停/取消（abortAll 置位）：保持停止状态交回控制方。
    // 此前无条件把 running 拉回 true，暂停后 resume 时 start() 会因 running===true
    // 直接 return，任务永久卡在"等待中"
    if (this.abortAll) {
      this.converting = false
      return
    }
    this.running = true
    this.initSegments(1, -1)
    const partPath = this.partPath()
    if (this.fd < 0) this.fd = fs.openSync(partPath, 'w')
    fs.ftruncateSync(this.fd, 0)
    this.spawnWorkers()
    this.converting = false
  }

  /* ============ 收尾 ============ */

  private async finalize() {
    // 任务已被删除：不再改名落盘，直接清理 .part，避免与后台删除文件竞态留下孤儿文件
    if (this.abandoned) {
      this.running = false
      this.closeFd()
      void this.rmFile(this.partPath())
      return
    }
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
      // Windows 下杀软扫描/资源管理器预读会短暂锁住 .part，rename 直接抛 EPERM。
      // 收尾就在最后一步，重试几次再判失败，避免"99% 时报错"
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

  /**
   * 等待 worker 收敛。每轮 abort + 等待 DRAIN_TIMEOUT_MS，最多 3 轮。
   * worker 可能卡在限速等待或读流里，无限期等待会让"暂停/删除"看起来没反应；
   * 单轮超时后又不再补发 abort，个别重试中的连接会继续跑，所以按轮补发。
   */
  private async drainWorkers(): Promise<void> {
    for (let round = 0; round < 3; round++) {
      for (const w of this.workers) w.abort()
      // hasExited 在 worker run() 的 finally 中置位，代表连接循环真正退出
      if (this.workers.every((w) => w.hasExited)) return
      await Promise.race([
        Promise.allSettled(this.workers.map((w) => w.promise ?? Promise.resolve())),
        sleep(DRAIN_TIMEOUT_MS)
      ])
      if (this.workers.every((w) => w.hasExited)) return
    }
  }

  /** 中断进行中的资源探测：pause/cancel 会 abort，探测立刻返回而不是干等超时 */
  private abortProbes() {
    this.probeAc?.abort()
    this.probeAc = null
  }

  async pause(): Promise<void> {
    if (!this.running) return
    // 收尾(重命名)阶段点暂停 → 让它按"已完成"收尾，避免收尾一半被压回暂停态，
    // 之后恢复时 .part 已不存在却带着完整进度，被迫清空进度从 0 重下
    if (this.finalizing) return
    this.running = false
    this.abortAll = true
    this.abortProbes()
    await this.drainWorkers()
    this.persistAllSegments()
    this.closeFd()
    await this.setStatus('paused')
  }

  async cancel(): Promise<void> {
    this.running = false
    this.abortAll = true
    this.abortProbes()
    await this.drainWorkers()
    this.closeFd()
    // 后台异步删除：大文件 rm 放后台避免阻塞调用方（IPC），失败会记日志而不是静默吞掉
    void this.rmFile(this.partPath())
    await this.setStatus('canceled')
  }

  /** 删除文件（删除任务且不保留文件时调用） */
  removeFile() {
    // 标记废弃 + 后台异步删除：不管是 .part 还是已完成的正式文件，都不该阻塞调用方
    this.abandoned = true
    void this.rmFile(this.partPath())
    void this.rmFile(this.record.filePath)
  }

  /**
   * 仅清理磁盘文件、不打废弃标记（"重新下载"用）。
   * 此前 restart 复用 removeFile()，abandoned 被永久置位后 finalize 拒绝落盘，
   * 重新下载的任务永远无法进入完成态。
   */
  clearFiles() {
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

/** 分块请求返回非预期的 HTTP 状态码；保留 status 便于上层区分"签名过期"等可恢复错误 */
class HttpStatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'HttpStatusError'
  }
}

/** 服务器返回 416 (Requested Range Not Satisfiable)：Range 已超出文件末端，标记段已完成 */
class RangeNotSatisfiableError extends Error {
  constructor() {
    super('服务器返回 HTTP 416 (Requested Range Not Satisfiable)')
    this.name = 'RangeNotSatisfiableError'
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
