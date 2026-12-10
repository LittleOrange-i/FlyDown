/**
 * 下载管理器：任务队列调度 / 并发控制 / 进度与速度聚合 / 事件推送。
 * 与 Electron 解耦（不 import electron），可被测试脚本直接驱动。
 */
import { existsSync } from 'node:fs'
import type {
  CreateTaskOptions, TaskRecord, TaskProgress, Priority, TaskKind, CategoryKey
} from '../../shared/types'
import { extCategory, defaultCategoryDir } from '../../shared/constants'
import * as db from '../db'
import { getSettings } from '../settings'
import { TokenBucket } from './TokenBucket'
import { RingBuffer } from './speed'
import { HttpTask } from './HttpTask'
import { FtpTask } from './FtpTask'
import { HlsTask } from './HlsTask'
import type { EngineEvents, EngineTaskLike } from './types'
import { filenameFromUrl, expandWildcardUrls, sanitizeFilename, join, randomId } from '../util'
import { createLogger } from '../logger'

const log = createLogger('manager')

/** 任务类型判定：只看 URL 的 pathname。查询串里恰好出现 ".m3u8"（如 download?f=a.m3u8&token=x）不应误判为 HLS */
function resolveTaskKind(url: string): TaskKind {
  if (/^ftp:/i.test(url)) return 'ftp'
  try {
    if (new URL(url).pathname.toLowerCase().endsWith('.m3u8')) return 'hls'
  } catch { /* 非法 URL 由调用方按无效链接跳过 */ }
  return 'http'
}

export interface ManagerEvents extends EngineEvents {
  onSpeed(speed: number, samples: number[], active: number, waiting: number): void
  onProgressBatch(batch: TaskProgress[]): void
  onRemoved(ids: string[]): void
  onQueueEmpty(): void
  /** 一组（站点抓取批量下载）全部进入终态时回调一次，用于整体通知而非每个子文件各通知一次 */
  onGroupCompleted(
    groupId: string,
    groupName: string,
    summary: { completed: number; failed: number; total: number }
  ): void
}

export class DownloadManager {
  private tasks = new Map<string, EngineTaskLike>()
  private globalBucket = new TokenBucket(0)
  private speedHistory = new RingBuffer(60)
  private dirty = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private events: ManagerEvents | null = null
  private afterDoneLatch = false
  /** 本会话是否真实发生过下载（任一任务进入 downloading/probing）："全部完成后"动作触发的前提 */
  private hasDownloadedThisSession = false
  /** groupId -> 该组包含的任务 id 集合（仅站点抓取批量下载会填充） */
  private groupIds = new Map<string, Set<string>>()
  /** 已发送过整体完成通知的组，避免重复通知 */
  private notifiedGroups = new Set<string>()

  init(events: ManagerEvents) {
    this.events = events
    db.resetDownloadingToPaused()
    for (const rec of db.getTasks()) {
      this.tasks.set(rec.id, this.createEngineTask(rec))
      // 重建分组索引：应用重启后恢复的站点抓取批量任务，后续整组完成时仍需整体通知一次
      if (rec.groupId) {
        let set = this.groupIds.get(rec.groupId)
        if (!set) { set = new Set(); this.groupIds.set(rec.groupId, set) }
        set.add(rec.id)
      }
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
    let speed = 0
    let active = 0
    let waiting = 0
    for (const t of this.tasks.values()) {
      const s = t.record.status
      // 仅活跃任务需要每秒采样速度。已完成/暂停等任务不采样也不标脏，
      // 否则完成任务会持续把残存速度推给界面（表现为"下载完成后还显示下载速度"）
      if (s === 'downloading' || s === 'probing') {
        t.sample()
        active++
        // 聚合全局速度：之前 speedMeter 从未被累加，导致状态栏速度恒为 0
        speed += t.getSpeed()
      } else if (s === 'waiting') {
        waiting++
      }
    }
    this.speedHistory.push(speed)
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
    // 只有"手动没有排队任务"且发生过下载才算：
    // 1) 本会话至少跑过一次下载 —— 刚启动时只有历史暂停/完成任务，不能直接关机/退出；
    // 2) 没有排队/挂起中的任务 —— 用户主动"暂停全部"或定时暂停不是队列自然排空。
    // 此前缺这两个守卫，启动即关机 / 暂停全部即关机，是严重误触发
    if (!this.hasDownloadedThisSession) return
    let blocked = false
    for (const t of this.tasks.values()) {
      const s = t.record.status
      if (s === 'waiting' || s === 'paused') {
        blocked = true
        break
      }
    }
    if (blocked) return
    this.afterDoneLatch = true
    this.events?.onQueueEmpty()
  }

  resetAfterDoneLatch() {
    this.afterDoneLatch = false
  }

  /**
   * 站点抓取批量下载（共享 groupId）整体完成检测：
   * 仅当组内所有任务都进入终态（completed/failed/canceled）时才回调一次 onGroupCompleted，
   * 避免每个子文件各弹一次"下载完成"造成信息冲击。
   */
  private maybeGroupCompleted(rec: TaskRecord) {
    if (!rec.groupId || !this.groupIds.has(rec.groupId)) return
    if (!['completed', 'failed', 'canceled'].includes(rec.status)) return
    const ids = this.groupIds.get(rec.groupId)!
    const allTerminal = [...ids].every((id) => {
      const t = this.tasks.get(id)
      return t && ['completed', 'failed', 'canceled'].includes(t.record.status)
    })
    if (!allTerminal) return
    if (this.notifiedGroups.has(rec.groupId)) return
    this.notifiedGroups.add(rec.groupId)
    let completed = 0
    let failed = 0
    for (const id of ids) {
      const t = this.tasks.get(id)
      if (!t) continue
      if (t.record.status === 'completed') completed++
      else if (t.record.status === 'failed') failed++
    }
    this.events?.onGroupCompleted(rec.groupId, rec.groupName ?? '', {
      completed,
      failed,
      total: ids.size
    })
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
        // 任务被删除后，后台 cancel/收尾仍可能回调状态（如 canceled/completed）。
        // 此时必须停止转发，否则渲染层会把已删除的任务重新插回列表（表现为"删不掉"）。
        if (!self.tasks.has(rec.id)) return
        // "本会话发生过下载"的标记放在状态回调而不是 tick 采样里：
        // 秒完成的小任务可能整个生命周期都落在两次采样之间，放采样里 afterDone 会漏触发
        if (rec.status === 'downloading' || rec.status === 'probing') {
          self.hasDownloadedThisSession = true
        }
        self.dirty.add(rec.id)
        self.events?.onStatus({ ...rec })
        if (rec.status === 'completed' || rec.status === 'failed') {
          self.schedule()
        }
        // 站点抓取批量下载：检测整组是否全部进入终态，仅整体通知一次
        self.maybeGroupCompleted(rec)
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
    // 新任务入队：解除"队列已排空"的一次性闩锁，afterDone 才能在新队列再次排空时触发
    this.resetAfterDoneLatch()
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
      let filename = sanitizeFilename(isUserNamed ? opts.filename! : guessed)
      const category: CategoryKey = opts.category ?? extCategory(filename)
      const categoryDir = st.storage.categoryDirs[category] || defaultCategoryDir(category, st.storage.defaultDir)
      const savePath = opts.saveDir || categoryDir || st.storage.defaultDir
      // 同目录同名文件已被未完成任务占用时自动加序号，避免多个任务并发写同一个 .part 造成数据交叉污染
      filename = this.avoidPathConflict(savePath, filename)
      const kind: TaskKind = resolveTaskKind(url)
      const rec: TaskRecord = {
        id: randomId(),
        kind,
        url,
        filename,
        savePath,
        filePath: join(savePath, filename),
        category,
        // 未勾选"立即开始"时以暂停态入队，等待用户手动继续
        status: opts.startNow === false ? 'paused' : 'waiting',
        totalSize: -1,
        received: 0,
        segmentCount: opts.segments ?? st.download.defaultSegments,
        priority: (opts.priority ?? 1) as Priority,
        speedLimitKB: opts.speedLimitKB ?? 0,
        ua: opts.ua ?? '',
        referer: opts.referer ?? '',
        cookies: opts.cookies ?? '',
        authHeader: opts.authHeader ?? '',
        etag: '',
        lastModified: '',
        error: '',
        createdAt: Date.now(),
        completedAt: 0,
        userNamed: isUserNamed,
        groupId: opts.groupId,
        groupName: opts.groupName
      }
      db.insertTask(rec)
      const t = this.createEngineTask(rec)
      this.tasks.set(rec.id, t)
      ids.push(rec.id)
      if (rec.groupId) {
        let set = this.groupIds.get(rec.groupId)
        if (!set) { set = new Set(); this.groupIds.set(rec.groupId, set) }
        set.add(rec.id)
      }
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
      // 刚点击"继续"正处于启动(探测/准备)中时，引擎可能已 running 但记录仍是 waiting：
      // 必须真正调用任务暂停（中断探测、恢复等待状态），否则状态会被后续启动流程覆盖成 downloading
      if (t.isRunning()) await t.pause()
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
    // 先从索引和数据库里摘掉并通知 UI，让"删除"立刻生效；
    // 再把停止 worker / 删除大文件放到后台，避免运行中任务或大文件把 IPC 拖住，
    // 造成"点了删除没反应"。
    this.tasks.delete(id)
    this.dirty.delete(id)
    db.deleteTaskRow(id)
    this.events?.onRemoved([id])
    // 同步清理分组索引（组空了就移除，避免悬挂引用）
    if (t.record.groupId) {
      const set = this.groupIds.get(t.record.groupId)
      if (set) {
        set.delete(id)
        if (!set.size) this.groupIds.delete(t.record.groupId)
      }
    }
    // 标记任务已废弃：正在进行的 finalize 收尾看到该标记会放弃改名，直接清理 .part，
    // 避免与后台删除文件产生竞态留下孤儿文件
    ;(t as { abandoned?: boolean }).abandoned = true
    void (async () => {
      try {
        if (t.isRunning()) await t.cancel()
        if (!keepFile) t.removeFile()
      } catch (e) {
        log.warn('cleanup after delete failed:', e)
      }
    })()
    // 腾出并发名额，让排队的任务补位
    this.schedule()
    return true
  }

  /**
   * 扫描"幽灵任务"：任务记录还在，但磁盘上的目标文件已经被移动或删除。
   * - 进行中（下载/连接/等待）的任务不判定，此时文件本来就可能还没落盘；
   * - 已完成任务：目标文件不存在即失效；
   * - 其他任务：已有下载进度却连 .part 都没了，续传数据已丢失才算失效
   *   （从未开始、进度为 0 的任务不算，避免误删刚创建还没启动的任务）。
   */
  findInvalidTaskIds(): string[] {
    const ids: string[] = []
    for (const t of this.tasks.values()) {
      const r = t.record
      if (['downloading', 'probing', 'waiting'].includes(r.status)) continue
      if (!r.filePath) continue
      if (existsSync(r.filePath)) continue
      if (r.status === 'completed') {
        ids.push(r.id)
        continue
      }
      if (r.received > 0 && !existsSync(`${r.filePath}.part`)) ids.push(r.id)
    }
    return ids
  }

  async restart(id: string): Promise<boolean> {
    const t = this.tasks.get(id)
    if (!t) return false
    if (t.isRunning()) await t.pause()
    // 清理 .part 与旧产物：用 clearFiles 而不是 removeFile —— 后者会打上"废弃"标记，
    // 导致重新下载完成后 finalize 拒绝落盘，任务永久卡在"下载中"
    ;(t as { clearFiles?: () => void }).clearFiles?.()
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

  /** 解析批量操作目标：传入 ids 时只处理这些任务，否则处理全部任务 */
  private resolveTargets(ids?: string[]): EngineTaskLike[] {
    if (!ids || !ids.length) return [...this.tasks.values()]
    return ids
      .map((id) => this.tasks.get(id))
      .filter((t): t is EngineTaskLike => !!t)
  }

  async pauseAll(ids?: string[]): Promise<boolean> {
    for (const t of this.resolveTargets(ids)) {
      const s = t.record.status
      if (s === 'downloading' || s === 'probing' || s === 'waiting') await this.pause(t.record.id)
    }
    return true
  }

  async resumeAll(ids?: string[]): Promise<boolean> {
    for (const t of this.resolveTargets(ids)) {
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
    // 改名或改目录都要重算 filePath：只改 savePath 时若不同步，后续写入仍会落到旧目录
    if (patch.filename || patch.savePath) {
      t.record.filePath = join(t.record.savePath, t.record.filename)
    }
    db.updateTaskFields(id, patch)
    this.events?.onStatus({ ...t.record })
    return true
  }

  /** 同目录下同名目标已被未完成任务占用时，自动追加 (1) (2)... 序号（仅按内存任务表判断，不查磁盘） */
  private avoidPathConflict(savePath: string, filename: string): string {
    const taken = (name: string) =>
      [...this.tasks.values()].some(
        (t) =>
          t.record.filePath === join(savePath, name) &&
          !['completed', 'failed', 'canceled'].includes(t.record.status)
      )
    if (!taken(filename)) return filename
    const m = /\.([a-z0-9]+)$/i.exec(filename)
    const ext = m ? `.${m[1]}` : ''
    const stem = ext ? filename.slice(0, filename.length - ext.length) : filename
    for (let i = 1; ; i++) {
      const candidate = `${stem} (${i})${ext}`
      if (!taken(candidate)) return candidate
    }
  }

  taskIds(): string[] {
    return [...this.tasks.keys()]
  }
}
