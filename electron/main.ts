/**
 * FlyDown 主进程入口：
 * 窗口 / 托盘 / 全局快捷键 / 剪贴板 / 调度器 / 扩展 WS 服务 / 下载管理器装配。
 */
import { app, BrowserWindow, globalShortcut } from 'electron'
import { join } from 'node:path'
import { initDb, closeDb } from './services/db'
import { getSettings } from './services/settings'
import { initLogger, setLogLevel, createLogger } from './services/logger'
import { DownloadManager } from './services/engine/DownloadManager'
import { registerIpc, sendPush } from './services/ipc'
import { initTray, destroyTray, updateTraySpeed } from './services/tray'
import { initClipboardMonitor } from './services/clipboardMonitor'
import { initScheduler, destroyScheduler } from './services/scheduler'
import { startWsServer } from './services/wsServer'
import { notify } from './services/notifications'
import { systemShutdown, systemSleep } from './services/powerActions'
import { iconPath, isMac } from './services/paths'
import { warmupSearch } from './services/modelscope'
import type { MediaItem } from './shared/types'
import { APP_NAME } from './shared/constants'

const log = createLogger('main')

let mainWindow: BrowserWindow | null = null
let manager: DownloadManager | null = null
let quitting = false

/* ---------------- 单实例 ---------------- */
// 开发实例使用独立 userData，避免与已安装正式版争抢单例锁和数据库
if (!app.isPackaged) {
  app.setPath('userData', join(app.getPath('appData'), 'flydown-dev'))
}
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  // 已有实例在运行：聚焦它而不是退出报错
  console.log('[main] another FlyDown instance is running, focusing it and quitting this one.')
  app.quit()
} else {
  app.on('second-instance', () => {
    showMainWindow()
  })
  bootstrap()
}

function bootstrap() {
  app.setAppUserModelId('com.flydown.app')
  // 生产环境禁用菜单栏
  if (app.isPackaged) {
    app.setAsDefaultProtocolClient('flydown')
  }

  app.whenReady().then(() => {
    initDb(app.getPath('userData'))
    const st0 = getSettings()
    initLogger(join(app.getPath('userData'), 'logs'), st0.advanced.logLevel)
    setLogLevel(st0.advanced.logLevel)

    createMainWindow()

    // 下载管理器
    manager = new DownloadManager()
    manager.init({
      onStatus: (rec) => {
        sendPush('task:status', rec)
        // 站点抓取批量下载的子文件：单个完成/失败不单独弹通知，统一在整组完成时通知一次，
        // 避免几十个子文件各弹一次造成信息冲击
        const grouped = !!rec.groupId
        if (rec.status === 'completed' && getSettings().system.notifyComplete && !grouped) {
          notify('下载完成', rec.filename, () => {
            sendPush('task:status', rec)
          })
        }
        if (rec.status === 'failed' && rec.error && !grouped) {
          notify('下载失败', `${rec.filename}: ${rec.error}`)
        }
      },
      onProgressBatch: (batch) => sendPush('task:progress', batch),
      onRemoved: (ids) => sendPush('task:removed', { ids }),
      onLog: () => { /* 日志在详情拉取时返回 */ },
      onDirty: () => { /* 单任务脏标记由管理器内部处理 */ },
      onSpeed: (speed, samples, active, waiting) => {
        sendPush('app:speed', { speed, samples, active, waiting })
        updateTraySpeed(speed, active)
      },
      onQueueEmpty: () => {
        const st = getSettings()
        const action = st.afterDone.action
        log.info('queue empty, afterDone =', action)
        if (action === 'quit') {
          app.quit()
        } else if (action === 'shutdown') {
          if (!st.afterDone.confirm) systemShutdown()
          else schedulePowerAction('系统将在 60 秒后关机（shutdown /a 可取消）', () => systemShutdown())
        } else if (action === 'sleep') {
          if (!st.afterDone.confirm) systemSleep()
          else schedulePowerAction('系统将在 60 秒后睡眠', () => systemSleep())
        }
      },
      onGroupCompleted: (groupId, groupName, summary) => {
        if (!getSettings().system.notifyComplete) return
        // 整组（站点抓取批量下载）全部进入终态后才通知一次：
        // 有成功项 -> "下载完成"；全部失败 -> "下载失败"；全部取消 -> 不通知
        if (summary.completed === 0 && summary.failed === 0) return
        const title = summary.completed > 0 ? '下载完成' : '下载失败'
        let body: string
        if (summary.total === 1) {
          body = groupName || '文件'
        } else if (summary.failed > 0) {
          body = `${groupName}：共 ${summary.total} 个文件，${summary.completed} 个已完成，${summary.failed} 个失败`
        } else {
          body = `${groupName}：${summary.completed} 个文件已全部下载完成`
        }
        notify(title, body, () => showMainWindow())
      }
    })

    // IPC
    registerIpc({
      getWindow: () => mainWindow,
      manager,
      registerHotkey: registerHotkey,
      setClipboardEnabled: () => { /* 由 applySettingsPatch 内部处理 */ }
    })

    // 托盘 / 剪贴板 / 调度 / 扩展桥 / 热键
    initTray({
      showWindow: showMainWindow,
      newTask: () => {
        showMainWindow()
        sendPush('ui:open-new-task', {})
      },
      pauseAll: () => void manager?.pauseAll(),
      resumeAll: () => void manager?.resumeAll()
    })
    initClipboardMonitor((url) => {
      if (!getSettings().system.clipboardMonitor) return
      sendPush('clipboard:captured', { url })
    })
    initScheduler({
      startAll: () => void manager?.startAllForTimer(),
      pauseAll: () => void manager?.pauseAllForTimer(),
      applySpeedLimit: (bps) => {
        // scheduler 直接管全局桶：通过设置合并的方式太绕，这里直接暴露 manager 内部桶
        manager?.setGlobalRate(bps)
      }
    })
    startWsServer({
      getSettings,
      createTask: async (url, filename, referer) => {
        const r = await manager?.createTasks({ url, filename, referer })
        return !!r && r.ids.length > 0
      },
      pushMedia: (item: MediaItem) => {
        sendPush('media:found', item)
        if (getSettings().system.notifyCapture) {
          notify('发现媒体资源', item.filename, () => showMainWindow())
        }
      },
      pushTakeoverAsk: (info) => {
        showMainWindow()
        sendPush('capture:takeover-ask', info)
      }
    })
    registerHotkey()

    // 应用启动时同步开机自启设置
    app.setLoginItemSettings({ openAtLogin: getSettings().system.autoStart })

    // 预热魔搭搜索缓存：魔搭接口首次请求需 ~6s（冷启动），后台提前发一次
    setTimeout(() => { void warmupSearch() }, 8000)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
      else showMainWindow()
    })
  })
}

/* ---------------- 完成后动作的延迟执行（可取消） ---------------- */

let pendingPowerTimer: NodeJS.Timeout | null = null
/**
 * 确认模式下延迟 60 秒执行关机/睡眠，点击通知取消。
 * 此前是"点击通知才执行"：不点就永远不执行，与"60 秒后关机"的提示文案不符。
 */
function schedulePowerAction(body: string, exec: () => void) {
  if (pendingPowerTimer) clearTimeout(pendingPowerTimer)
  notify('全部任务完成', `${body}，点击此通知取消`, () => {
    if (pendingPowerTimer) {
      clearTimeout(pendingPowerTimer)
      pendingPowerTimer = null
    }
  })
  pendingPowerTimer = setTimeout(() => {
    pendingPowerTimer = null
    exec()
  }, 60_000)
}

/* ---------------- 窗口 ---------------- */

function createMainWindow() {
  const st = getSettings()
  const useCustomTitlebar = !isMac() // mac 用系统红绿灯
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 940,
    minHeight: 600,
    show: false,
    frame: !useCustomTitlebar,
    titleBarStyle: isMac() ? 'hiddenInset' : 'default',
    title: APP_NAME,
    icon: iconPath(),
    backgroundColor: st.system.theme === 'light' ? '#f3f5f9' : '#141519',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  })

  // 关闭到托盘
  mainWindow.on('close', (e) => {
    const st = getSettings()
    if (!quitting && st.system.closeToTray) {
      e.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  // 开发环境由 electron-vite 注入；生产加载本地文件
  if (process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

/* ---------------- 快捷键 ---------------- */

function registerHotkey() {
  globalShortcut.unregisterAll()
  const hk = getSettings().system.globalHotkey
  if (!hk) return
  try {
    const ok = globalShortcut.register(hk, () => {
      showMainWindow()
      sendPush('ui:open-new-task', {})
    })
    log.info('global hotkey', hk, ok ? 'registered' : 'FAILED (conflict?)')
  } catch (e) {
    log.warn('register hotkey failed:', e)
  }
}

/* ---------------- 生命周期 ---------------- */

app.on('before-quit', () => {
  quitting = true
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  destroyScheduler()
  destroyTray()
  manager?.destroy()
  closeDb()
})

app.on('window-all-closed', () => {
  // mac 惯例常驻；Windows/Linux 未开启"关闭最小化到托盘"时随窗口退出，
  // 否则关窗后应用无窗驻留，只能靠托盘找回（对不开托盘的用户等于"关不掉"）
  if (!isMac() && !getSettings().system.closeToTray) app.quit()
})

// 全局异常兜底。注意两点：
// 1. EPIPE（GUI 模式下 stdout/stderr 管道失效）直接忽略——它本身无害，
//    之前对它记日志会触发 console.error 再次抛 EPIPE，形成无限同步递归，
//    把事件循环彻底饿死（应用整体假死、日志也不再滚动）。
// 2. 处理器内部加重入锁：万一记录日志又抛异常，不允许递归进入自身。
let inFatalHandler = false
process.on('uncaughtException', (e) => {
  if (inFatalHandler) return
  if ((e as NodeJS.ErrnoException)?.code === 'EPIPE') return
  inFatalHandler = true
  try {
    log.error('uncaughtException:', e)
  } finally {
    inFatalHandler = false
  }
})
process.on('unhandledRejection', (e) => {
  if (inFatalHandler) return
  inFatalHandler = true
  try {
    log.error('unhandledRejection:', e)
  } finally {
    inFatalHandler = false
  }
})

// 事件循环阻塞探测器：每秒心跳，若实际间隔远超 1s 说明主线程被同步调用堵死。
// "整个应用卡死"时先看这里——日志出现 BLOCKED 即主进程问题，没有则问题在渲染进程。
{
  let last = Date.now()
  setInterval(() => {
    const now = Date.now()
    const drift = now - last - 1000
    last = now
    if (drift > 500) {
      log.error(`[event-loop] 主线程被阻塞约 ${drift}ms（同步调用未让出事件循环）`)
    }
  }, 1000).unref()
}
