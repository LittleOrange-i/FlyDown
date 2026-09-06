/** 引擎内部共享类型 */
import type { TaskRecord, TaskProgress } from '../../shared/types'

export interface Segment {
  idx: number
  start: number
  end: number        // 闭区间；-1 表示未知长度（整文件流式）
  downloaded: number
  worker: number     // -1 = 空闲
  // 速度采样
  bytesAccum: number
  lastBytes: number
  speed: number
}

export interface EngineEvents {
  onStatus(rec: TaskRecord): void
  onDirty(id: string): void
  onLog(id: string, line: string): void
}

/** 任务引擎运行上下文 */
export interface TaskCtx {
  events: EngineEvents
  globalBucket: import('./TokenBucket').TokenBucket
  getSettings: () => import('../../shared/types').AppSettings
}

/** 三种任务引擎（Http/Ftp/Hls）的公共接口 */
export interface EngineTaskLike {
  readonly record: TaskRecord
  isRunning(): boolean
  start(): Promise<void>
  pause(): Promise<void>
  cancel(): Promise<void>
  removeFile(): void
  sample(): void
  snapshot(): TaskProgress
  logs(): string[]
  /** 当前实时速度 bytes/s，供管理器聚合全局速度 */
  getSpeed(): number
  updateLimit?(): void
  resetInternal?(): void
}

export function segSize(s: Segment): number {
  return s.end < 0 ? -1 : s.end - s.start + 1
}

export function segRemaining(s: Segment): number {
  return s.end < 0 ? -1 : s.end - s.start + 1 - s.downloaded
}

