/**
 * 调度器：
 * - 限速时段：命中的时段覆盖全局限速
 * - 定时开始 / 定时暂停全部任务（每天）
 */
import { getSettings } from './settings'
import type { SpeedSchedule } from '../shared/types'
import { createLogger } from './logger'

const log = createLogger('scheduler')

let timer: NodeJS.Timeout | null = null
let hooks: { startAll: () => void; pauseAll: () => void; applySpeedLimit: (bytesPerSec: number) => void } | null = null
let lastStartDay = -1
let lastPauseDay = -1

export function initScheduler(h: typeof hooks) {
  hooks = h
  timer = setInterval(tick, 20 * 1000)
  // 启动时立即应用一次限速
  setTimeout(tick, 1500)
}

export function destroyScheduler() {
  if (timer) clearInterval(timer)
  timer = null
}

function inWindow(now: Date, sched: SpeedSchedule): boolean {
  if (!sched.days?.includes(now.getDay())) return false
  const [sh, sm] = sched.start.split(':').map((x) => parseInt(x, 10))
  const [eh, em] = sched.end.split(':').map((x) => parseInt(x, 10))
  const cur = now.getHours() * 60 + now.getMinutes()
  const start = (sh || 0) * 60 + (sm || 0)
  const end = (eh || 0) * 60 + (em || 0)
  if (start <= end) return cur >= start && cur < end
  // 跨零点
  return cur >= start || cur < end
}

function matchTime(now: Date, time: string): boolean {
  const [h, m] = time.split(':').map((x) => parseInt(x, 10))
  return now.getHours() === (h || 0) && Math.abs(now.getMinutes() - (m || 0)) <= 1
}

let lastAppliedLimit: number | null = null

function tick() {
  const now = new Date()
  const st = getSettings()

  // 1. 限速时段
  const hit = st.speedSchedules.find((s) => s.enabled && inWindow(now, s))
  const limitKB = hit ? hit.limitKB : st.download.globalLimitKB
  if (limitKB !== lastAppliedLimit) {
    lastAppliedLimit = limitKB
    hooks?.applySpeedLimit(limitKB > 0 ? limitKB * 1024 : Infinity)
    log.info('speed limit applied:', limitKB > 0 ? `${limitKB} KB/s` : 'unlimited')
  }

  // 2. 定时开始 / 暂停
  if (st.timerStart.enabled && matchTime(now, st.timerStart.time) && lastStartDay !== now.getDate()) {
    lastStartDay = now.getDate()
    log.info('timer: start all')
    hooks?.startAll()
  }
  if (st.timerPause.enabled && matchTime(now, st.timerPause.time) && lastPauseDay !== now.getDate()) {
    lastPauseDay = now.getDate()
    log.info('timer: pause all')
    hooks?.pauseAll()
  }
}
