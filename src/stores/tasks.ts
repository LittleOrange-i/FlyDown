/** 任务状态管理：列表 / 进度合并 / 过滤 / 操作 */
import { defineStore } from 'pinia'
import { api } from '../api'
import type { SegmentSnapshot, TaskRecord, TaskStatus, CategoryKey } from '../../electron/shared/types'

/** 渲染层行数据：记录 + 速度元数据 */
export interface TaskRow extends TaskRecord {
  _speed: number
  _eta: number
}

export type StatusFilter = 'all' | 'active' | TaskStatus

export interface TasksFilter {
  category: CategoryKey | 'all'
  status: StatusFilter
  search: string
}

function withMeta(rec: TaskRecord): TaskRow {
  return { ...rec, _speed: 0, _eta: -1 }
}

export const useTasksStore = defineStore('tasks', {
  state: () => ({
    records: [] as TaskRow[],
    byId: new Map<string, TaskRow>(),
    segmentsById: new Map<string, SegmentSnapshot[]>(),
    loaded: false,
    filter: { category: 'all', status: 'all', search: '' } as TasksFilter,
    detailId: null as string | null,
    selectedIds: new Set<string>()
  }),
  getters: {
    filtered(state): TaskRow[] {
      const f = state.filter
      return state.records
        .filter((t) => {
          if (f.category !== 'all' && t.category !== f.category) return false
          if (f.status === 'active') {
            if (!['downloading', 'probing', 'waiting'].includes(t.status)) return false
          } else if (f.status !== 'all' && t.status !== f.status) return false
          if (f.search) {
            const q = f.search.toLowerCase()
            if (!t.filename.toLowerCase().includes(q) && !t.url.toLowerCase().includes(q)) return false
          }
          return true
        })
        .sort((a, b) => b.createdAt - a.createdAt)
    },
    counts(state) {
      const c = {
        all: state.records.length,
        active: 0,
        downloading: 0,
        waiting: 0,
        paused: 0,
        probing: 0,
        completed: 0,
        failed: 0,
        canceled: 0,
        video: 0, audio: 0, document: 0, image: 0, archive: 0, program: 0, other: 0
      }
      for (const t of state.records) {
        c[t.status] = (c[t.status] ?? 0) + 1
        if (['downloading', 'probing', 'waiting'].includes(t.status)) c.active++
        c[t.category] = (c[t.category] ?? 0) + 1
      }
      return c
    },
    detailTask(state): TaskRow | null {
      return state.detailId ? state.byId.get(state.detailId) ?? null : null
    },
    detailSegments(state): SegmentSnapshot[] {
      return state.detailId ? state.segmentsById.get(state.detailId) ?? [] : []
    },
    /** 当前列表（已过滤）中被勾选的行：批量操作以"看得见的勾选"为准 */
    selectedRows(): TaskRow[] {
      if (!this.selectedIds.size) return []
      return this.filtered.filter((t) => this.selectedIds.has(t.id))
    }
  },
  actions: {
    async load() {
      this.records = (await api.listTasks()).map(withMeta)
      this.byId = new Map(this.records.map((t) => [t.id, t]))
      this.loaded = true
    },
    subscribe() {
      api.on('task:progress', (batch) => {
        for (const p of batch) {
          const rec = this.byId.get(p.id)
          if (rec) {
            rec.received = p.received
            rec.totalSize = p.totalSize
            rec.status = p.status
            // 非下载状态强制清空速度/剩余时间，避免任务结束后界面残留旧速度
            if (p.status === 'downloading' || p.status === 'probing') {
              rec._speed = p.speed
              rec._eta = p.eta
            } else {
              rec._speed = 0
              rec._eta = -1
            }
          }
          if (p.segments.length) this.segmentsById.set(p.id, p.segments)
        }
      })
      api.on('task:status', (rec) => {
        const exist = this.byId.get(rec.id)
        if (exist) {
          Object.assign(exist, rec)
          // 状态切为非活跃（完成/暂停/失败/取消）时立即清空速度与剩余时间
          if (!['downloading', 'probing'].includes(exist.status)) {
            exist._speed = 0
            exist._eta = -1
          }
        } else {
          const row = withMeta(rec)
          this.records.unshift(row)
          this.byId.set(rec.id, row)
        }
      })
      api.on('task:removed', (p) => {
        for (const id of p.ids) {
          this.byId.delete(id)
          this.segmentsById.delete(id)
          const idx = this.records.findIndex((t) => t.id === id)
          if (idx >= 0) this.records.splice(idx, 1)
          this.selectedIds.delete(id)
        }
      })
    },
    async create(opts: Parameters<typeof api.createTask>[0]) {
      return api.createTask(opts)
    },
    async pause(id: string) {
      await api.pauseTask(id)
    },
    async resume(id: string) {
      await api.resumeTask(id)
    },
    async restart(id: string) {
      await api.restartTask(id)
    },
    async remove(id: string, keepFile: boolean) {
      await api.deleteTasks([id], keepFile)
      this.selectedIds.delete(id)
    },
    async removeSelected(keepFile: boolean) {
      const ids = this.selectedRows.map((t) => t.id)
      if (!ids.length) return
      await api.deleteTasks(ids, keepFile)
      for (const id of ids) this.selectedIds.delete(id)
    },
    async pauseAll() {
      await api.pauseAll()
    },
    async resumeAll() {
      await api.resumeAll()
    },
    /** 扫描失效任务（目标文件已被移动/删除），返回任务 id */
    async findInvalid(): Promise<string[]> {
      return api.findInvalidTasks()
    },
    /** 清除失效任务：文件已不存在，只删记录不删文件 */
    async clearInvalid(ids: string[]) {
      if (!ids.length) return
      await api.deleteTasks(ids, true)
      for (const id of ids) this.selectedIds.delete(id)
    },
    /** 只暂停勾选的任务（已完成/已暂停等不可暂停的任务会被跳过） */
    async pauseSelected() {
      const ids = this.selectedRows
        .filter((t) => ['downloading', 'probing', 'waiting'].includes(t.status))
        .map((t) => t.id)
      if (!ids.length) return
      await api.pauseAll(ids)
    },
    /** 只开始勾选的任务（仅处理暂停/失败状态） */
    async resumeSelected() {
      const ids = this.selectedRows
        .filter((t) => t.status === 'paused' || t.status === 'failed')
        .map((t) => t.id)
      if (!ids.length) return
      await api.resumeAll(ids)
    },
    async copyUrl(id: string) {
      const rec = this.byId.get(id)
      if (rec) await navigator.clipboard.writeText(rec.url)
    },
    openDetail(id: string | null) {
      this.detailId = id
    },
    toggleSelect(id: string) {
      if (this.selectedIds.has(id)) this.selectedIds.delete(id)
      else this.selectedIds.add(id)
    }
  }
})
