/** 系统托盘：图标 + 总速度 tooltip + 右键菜单 */
import { Menu, Tray, app, nativeImage } from 'electron'
import { trayIconPath } from './paths'
import { createLogger } from './logger'
import { getSettings } from './settings'

const log = createLogger('tray')

let tray: Tray | null = null
let callbacks: {
  showWindow: () => void
  newTask: () => void
  pauseAll: () => void
  resumeAll: () => void
} | null = null

export function initTray(cb: typeof callbacks) {
  callbacks = cb
  try {
    const icon = nativeImage.createFromPath(trayIconPath())
    tray = new Tray(icon)
    tray.setToolTip('FlyDown')
    tray.on('click', () => cb?.showWindow())
    rebuildMenu()
  } catch (e) {
    log.error('tray init failed:', e)
  }
}

export function rebuildMenu() {
  if (!tray || !callbacks) return
  const st = getSettings()
  const menu = Menu.buildFromTemplate([
    { label: '显示主界面', click: () => callbacks!.showWindow() },
    { label: '新建下载任务', click: () => callbacks!.newTask() },
    { type: 'separator' },
    { label: '开始全部任务', click: () => callbacks!.resumeAll() },
    { label: '暂停全部任务', click: () => callbacks!.pauseAll() },
    { type: 'separator' },
    { label: `开机自启: ${st.system.autoStart ? '开' : '关'}`, enabled: false },
    { label: '退出 FlyDown', click: () => app.quit() }
  ])
  tray.setContextMenu(menu)
}

export function updateTraySpeed(speedBytes: number, active: number) {
  if (!tray) return
  const text = active > 0 ? `${formatSpeed(speedBytes)} · ${active} 个任务` : '空闲'
  try {
    tray.setToolTip(`FlyDown - ${text}`)
  } catch { /* tray 可能已销毁 */ }
}

export function destroyTray() {
  try { tray?.destroy() } catch { /* ignore */ }
  tray = null
}

function formatSpeed(n: number): string {
  if (n < 1024) return `${n} B/s`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB/s`
  return `${(n / 1024 / 1024).toFixed(2)} MB/s`
}
