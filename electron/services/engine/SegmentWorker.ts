/**
 * 分块下载 worker：一个 worker = 一条 HTTP 连接。
 * 循环领取空闲分块；没有空闲分块时尝试"动态分段"——
 * 将剩余最大的块二分抢夺一半（IDM 风格），快连接自动接管慢连接区间。
 */
import type { HttpTask } from './HttpTask'
import type { Segment } from './types'

export class SegmentWorker {
  private ac: AbortController | null = null
  readonly meter = { acc: 0, lastAcc: 0, speed: 0 }
  private exited = false
  /** run() 的 promise，由 spawnWorkers 记录，供 convertToSingleStream 排除调用者自身 */
  promise: Promise<void> | null = null

  constructor(readonly id: number, private task: HttpTask) {}

  async run(): Promise<void> {
    this.exited = false
    try {
      while (this.task.isRunning()) {
        const seg = this.task.claimSegment(this.id)
        if (!seg) break
        try {
          await this.task.downloadSegment(seg, this)
          this.task.releaseSegment(seg)
        } catch (e) {
          this.task.releaseSegment(seg)
          if (!this.task.isRunning()) return // 暂停/取消导致的中断
          this.task.fail(e instanceof Error ? e : new Error(String(e)))
          return
        }
      }
      this.task.onWorkerExit(this)
    } finally {
      this.exited = true
    }
  }

  get hasExited(): boolean {
    return this.exited
  }

  abort() {
    this.ac?.abort()
  }

  /** 供 downloadSegment 注册当前请求，便于暂停时中断 */
  bindAbort(ac: AbortController) {
    this.ac = ac
  }

  addBytes(n: number) {
    this.meter.acc += n
  }
}

export type { Segment }
