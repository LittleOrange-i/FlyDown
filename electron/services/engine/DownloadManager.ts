/**
 * 下载管理器：任务队列调度 / 并发控制 / 进度与速度聚合 / 事件推送。
 * 与 Electron 解耦（不 import electron），可被测试脚本直接驱动。
 */
import type {
  CreateTaskOptions, TaskRecord, TaskProgress, Priority, TaskKind, CategoryKey
} from '../../shared/types'
import { extCategory } from '../../shared/constants'
import * as db from '../db'
import { getSettings } from '../settings'
import { TokenBucket } from './TokenBucket'
import { RingBuffer, Speedometer } from './speed'
import { HttpTask } from './HttpTask'
import { FtpTask } from './FtpTask'
import { HlsTask } from './HlsTask'
import type { EngineEvents, EngineTaskLike } from './types'
import { filenameFromUrl, expandWildcardUrls, sanitizeFilename, join, randomId } from '../util'
import { createLogger } from '../logger'

const log = createLogger('manager')

export interface ManagerEvents extends EngineEvents {
  onSpeed(speed: number, samples: number[], active: number, waiting: number): void
  onProgressBatch(batch: TaskProgress[]): void
  onRemoved(ids: string[]): void
  onQueueEmpty(): void
}

export class DownloadManager {
  private tasks = new Map<string, EngineTaskLike>()
  private globalBucket = new TokenBucket(0)
  private speedHistory = new RingBuffer(60)
  private speedMeter = new Speedometer()
  private dirty = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private events: ManagerEvents | null = null
  private afterDoneLatch = false

  init(events: ManagerEvents) {
    this.events = events
    db.resetDownloadingToPaused()
    for (const rec of db.getTasks()) {
      this.tasks.set(rec.id, this.createEngineTask(rec))
    }
    // 应用全局限速
    this.applyGlobalLimit()
    this.timer = setInterval(() => this.tick(), 1000)
  }

  destroy() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const t of this.tasks.values()) {
      if (t.isRunning()) void t.pause()
    }
  }

  private tick() {
    for (const t of this.tasks.values()) t.sample()
    const speed = Math.round(this.speedMeter.value)
    this.speedHistory.push(speed)
    let active = 0
    let waiting = 0
    for (const t of this.tasks.values()) {
      const s = t.record.status
      if (s === 'downloading' || s === 'probing') active++
      else if (s === 'waiting') waiting++
    }
    this.events?.onSpeed(speed, this.speedHistory.toArray(), active, waiting)
    this.flushDirty()
    this.maybeAfterDone(active)
  }

  private flushDirty() {
    if (!this.dirty.size || !this.events) return
    const batch: TaskProgress[] = []
    for (const id of this.dirty) {
      const t = this.tasks.get(id)
      if (t) batch.push(t.snapshot())
    }
    this.dirty.clear()
    if (batch.length) this.events.onProgressBatch(batch)
  }

  private maybeAfterDone(active: number) {
    if (active > 0 || this.afterDoneLatch) return
    const st = getSettings()
    const action = st.afterDone.action
    if (action === 'none') return
    // 只有"手动没有排队任务"且发生过下载才算
    const hasWaiting = [...this.tasks.values()].some((t) => t.record.status === 'waiting')
    if (hasWaiting) return
    this.afterDoneLatch = true
    this.events?.onQueueEmpty()
  }

  resetAfterDoneLatch() {
    this.afterDoneLatch = false
  }

  private applyGlobalLimit() {
    const kb = getSettings().download.globalLimitKB
    this.globalBucket.setRate(kb > 0 ? kb * 1024 : Infinity)
  }

  /** 供调度器设置限速时段的全局限速（bytes/sec，Infinity=不限） */
  setGlobalRate(bytesPerSec: number) {
    this.globalBucket.setRate(bytesPerSec)
  }

  onSettingsChanged() {
    this.applyGlobalLimit()
    const st = getSettings()
    for (const t of this.tasks.values()) t.updateLimit?.()
    // 并发数变化 → 尝试补位
    this.schedule()
    void st
  }

  private createEngineTask(rec: TaskRecord): EngineTaskLike {
    const ctx = {
      events: this.eventsProxy(),
      globalBucket: this.globalBucket,
      getSettings
    }
    if (rec.kind === 'ftp') return new FtpTask(rec, ctx)
    if (rec.kind === 'hls') return new HlsTask(rec, ctx)
    return new HttpTask(rec, ctx)
  }

  private eventsProxy(): EngineEvents {
    const self = this
    return {
      onStatus(rec: TaskRecord) {
        const t = self.tasks.get(rec.id)
        if (t) self.dirty.add(rec.id)
        self.events?.onStatus({ ...rec })
        if (rec.status === 'completed' || rec.status === 'failed') {
          self.schedule()
        }
      },
      onDirty(id: string) {
        self.dirty.add(id)
      },
      onLog(id: string, line: string) {
        self.events?.onLog(id, line)
      }
    }
  }

  /* ============ 任务创建 ============ */

  async createTasks(opts: CreateTaskOptions): Promise<{ ids: string[]; skipped: string[] }> {
    const st = getSettings()
    let urls: string[]
    if (opts.urls?.length) urls = opts.urls
    else if (opts.url) urls = expandWildcardUrls(opts.url)
    else return { ids: [], skipped: [] }

    const ids: string[] = []
    const skipped: string[] = []
    for (const url of urls) {
      if (!/^(https?|ftp):\/\//i.test(url)) {
        skipped.push(url)
        continue
      }
      // 去重：同 URL 存在未完成任务则跳过
      const dup = [...this.tasks.values()].find(
        (t) => t.record.url === url && !['completed', 'failed', 'canceled'].includes(t.record.status)
      )
      if (dup) {
        skipped.push(url)
        continue
      }
      const guessed = filenameFromUrl(url)
      const isUserNamed = !!(opts.filename && urls.length === 1)
      const filename = sanitizeFilename(isUserNamed ? opts.filename! : guessed)
      const category: CategoryKey = opts.category ?? extCategory(filename)
      const categoryDir = st.storage.categoryDirs[category]
      const savePath = opts.saveDir || (categoryDir ? categoryDir : st.storage.defaultDir)
      const kind: TaskKind = url.toLowerCase().includes('.m3u8') ? 'hls' : /^ftp:/i.test(url) ? 'ftp' : 'http'
      const rec: TaskRecord = {
        id: randomId(),
        kind,
        url,
        filename,
        savePath,
        filePath: join(savePath, filename),
        category,
        status: 'waiting',
        totalSize: -1,
        received: 0,
        segmentCount: opts.segments ?? st.download.defaultSegments,
        priority: (opts.priority ?? 1) as Priority,
        speedLimitKB: opts.speedLimitKB ?? 0,
        ua: opts.ua ?? '',
        referer: opts.referer ?? '',
        cookies: opts.cookies ?? '',
        etag: '',
        lastModified: '',
        error: '',
        createdAt: Date.now(),
        completedAt: 0,
        userNamed: isUserNamed
      }
      db.insertTask(rec)
      const t = this.createEngineTask(rec)
      this.tasks.set(rec.id, t)
      ids.push(rec.id)
      this.events?.onStatus({ ...rec })
    }
    this.schedule()
    return { ids, skipped }
  }

  /* ============ 调度 ============ */

  private activeCount(): number {
    let n = 0
    for (const t of this.tasks.values()) {
      if (t.record.status === 'downloading' || t.record.status === 'probing') n++
    }
    return n
  }

  schedule() {
    const st = getSettings()
    let slots = st.download.maxConcurrent - this.activeCount()
    if (slots <= 0) return
    const waiting = [...this.tasks.values()]
      .filter((t) => t.record.status === 'waiting')
      .sort((a, b) => a.record.priority - b.record.priority || a.record.createdAt - b.record.createdAt)
    for (const t of waiting) {
      if (slots <= 0) break
      slots--
      void t.start().catch((e) => log.error('task start error:', e))
    }
  }

  /* ============ 操作 ============ */

  getTask(id: string): TaskRecord | null {
    return this.tasks.get(id)?.record ?? null
  }

  listTasks(): TaskRecord[] {
    return [...this.tasks.values()].map((t) => ({ ...t.record })).sort((a, b) => b.createdAt - a.createdAt)
  }

  getTaskLogs(id: string): string[] {
    return this.tasks.get(id)?.logs() ?? []
  }

  getTaskSegments(id: string): TaskProgress['segments'] {
    return this.tasks.get(id)?.snapshot().segments ?? []
  }

  async pause(id: string): Promise<boolean> {
    const t = this.tasks.get(id)
    if (!t) return false
    if (!['downloading', 'probing', 'waiting'].includes(t.record.status)) return false
    if (t.record.status === 'waiting') {
      t.record.status = 'paused'
      db.updateTaskFields(id, { status: 'paused' })
      this.events?.onStatus({ ...t.record })
      return true
    }
    await t.pause()
    this.schedule()
    return true
  }

  async resume(id: string): Promise<boolean> {
    const t = this.tasks.get(id)
    if (!t) return false
    if (!['paused', 'failed'].includes(t.record.status)) return false
    t.record.status = 'waiting'
    t.record.error = ''
    db.updateTaskFields(id, { status: 'waiting', error: '' })
    this.events?.onStatus({ ...t.record })
    this.schedule()
    return true
  }

  async cancel(id: string): Promise<boolean> {
    const t = this.tasks.get(id)
    if (!t) return false
    await t.cancel()
    return true
  }

  async delete(id: string, keepFile: boolean): Promise<boolean> {
    const t = this.tasks.get(id)
    if (!t) return false
    if (t.isRunning()) await t.cancel()
    if (!keepFile) t.removeFile()
    db.deleteTaskRow(id)
    this.tasks.delete(id)
    this.events?.onRemoved([id])
    return true
  }

  async restart(id: string): Promise<boolean> {
    const t = this.tasks.get(id)
    if (!t) return false
    if (t.isRunning()) await t.pause()
    // 清理 .part 与分块
    t.removeFile()
    db.clearSegments(id)
    db.updateTaskFields(id, { received: 0, totalSize: -1, etag: '', lastModified: '', error: '', status: 'waiting' })
    t.record.received = 0
    t.record.totalSize = -1
    t.record.etag = ''
    t.record.lastModified = ''
    t.record.error = ''
    t.record.status = 'waiting'
    // 重置引擎内部状态（重新探测）
    ;(t as { resetInternal?: () => void }).resetInternal?.()
    this.events?.onStatus({ ...t.record })
    this.schedule()
    return true
  }

  async pauseAll(): Promise<boolean> {
    for (const t of this.tasks.values()) {
      const s = t.record.status
      if (s === 'downloading' || s === 'probing' || s === 'waiting') await this.pause(t.record.id)
    }
    return true
  }

  async resumeAll(): Promise<boolean> {
    for (const t of this.tasks.values()) {
      if (t.record.status === 'paused' || t.record.status === 'failed') await this.resume(t.record.id)
    }
    return true
  }

  startAllForTimer() {
    void this.resumeAll()
  }

  pauseAllForTimer() {
    void this.pauseAll()
  }

  updateTask(id: string, patch: Partial<Pick<TaskRecord, 'filename' | 'savePath' | 'priority' | 'speedLimitKB'>>): boolean {
    const t = this.tasks.get(id)
    if (!t) return false
    Object.assign(t.record, patch)
    if (patch.filename) t.record.filePath = join(t.record.savePath, patch.filename)
    db.updateTaskFields(id, patch)
    this.events?.onStatus({ ...t.record })
    return true
  }

  taskIds(): string[] {
    return [...this.tasks.keys()]
  }
}
