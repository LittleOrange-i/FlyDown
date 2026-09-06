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
import type { MediaItem } from './shared/types'
import { APP_NAME } from './shared/constants'

const log = createLogger('main')

let mainWindow: BrowserWindow | null = null
let manager: DownloadManager | null = null
let quitting = false

/* ---------------- 单实例 ---------------- */
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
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
        if (rec.status === 'completed' && getSettings().system.notifyComplete) {
          notify('下载完成', rec.filename, () => {
            sendPush('task:status', rec)
          })
        }
        if (rec.status === 'failed' && rec.error) {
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
          else notify('全部任务完成', '系统将在 60 秒后关机（shutdown /a 可取消）', () => systemShutdown())
        } else if (action === 'sleep') {
          if (!st.afterDone.confirm) systemSleep()
          else notify('全部任务完成', '即将睡眠', () => systemSleep())
        }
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

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
      else showMainWindow()
    })
  })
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
  // 由 closeToTray 决定；直接隐藏而不是退出（Windows/Linux），mac 常驻
})

process.on('uncaughtException', (e) => {
  log.error('uncaughtException:', e)
})
process.on('unhandledRejection', (e) => {
  log.error('unhandledRejection:', e)
})
// GUI 模式下 stdout 管道失效（EPIPE）不打崩进程
process.stdout?.on?.('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EPIPE') return
  throw e
})
