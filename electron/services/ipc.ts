/**
 * IPC 注册：渲染进程 invoke 通道 + 主进程推送。
 * 通过 main.ts 注入窗口 getter 与服务实例。
 */
import { BrowserWindow, dialog, ipcMain, shell, app, globalShortcut, powerMonitor } from 'electron'
import { writeFileSync, readFileSync } from 'node:fs'
import type {
  AppSettings, CreateTaskOptions, DeepPartial, IpcChannels, PushChannel, PushEvents, TaskListFilter
} from '../shared/types'
import { INVOKE_CHANNELS } from '../shared/constants'
import type { DownloadManager } from './engine/DownloadManager'
import { getSettings, setSettings, exportSettingsJson, importSettingsJson } from './settings'
import * as db from './db'
import { markProcessed, setClipboardMonitorEnabled } from './clipboardMonitor'
import { restartWsServer, captureStatus, confirmTakeover } from './wsServer'
import { rebuildMenu } from './tray'
import { systemShutdown, systemSleep } from './powerActions'
import { extensionDir } from './paths'
import { searchModels as msSearch, getRepoFiles as msGetRepoFiles, downloadFiles as msDownloadFiles, fetchFacets as msFetchFacets, fetchOrgs as msFetchOrgs } from './modelscope'
import { searchModels as hfSearch, getRepoFiles as hfGetRepoFiles, downloadFiles as hfDownloadFiles } from './hfmirror'
import { APP_VERSION } from '../shared/constants'
import { createLogger } from './logger'

const log = createLogger('ipc')

interface IpcDeps {
  getWindow: () => BrowserWindow | null
  manager: DownloadManager
  registerHotkey: () => void
  setClipboardEnabled: (v: boolean) => void
}

let winGetter: (() => BrowserWindow | null) | null = null
let hotkeyRegistrar: (() => void) | null = null

export function sendPush<K extends PushChannel>(channel: K, payload: PushEvents[K]) {
  const win = winGetter?.()
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, payload)
  }
}

export function registerIpc(deps: IpcDeps) {
  winGetter = deps.getWindow
  hotkeyRegistrar = deps.registerHotkey

  const handle = <K extends keyof IpcChannels>(ch: K, fn: (payload: IpcChannels[K]['payload']) => Promise<IpcChannels[K]['result']> | IpcChannels[K]['result']) => {
    ipcMain.handle(ch, async (_e, payload) => {
      try {
        return await fn(payload)
      } catch (e) {
        log.error(`handler ${ch} failed:`, e)
        throw e
      }
    })
  }

  /* ---- task ---- */
  handle('task:create', (p) => deps.manager.createTasks(p))
  handle('task:list', (p) => {
    let list = deps.manager.listTasks()
    const f: TaskListFilter = p ?? {}
    if (f.category && f.category !== 'all') list = list.filter((t) => t.category === f.category)
    if (f.status && f.status !== 'all') {
      if (f.status === 'active') {
        list = list.filter((t) => ['downloading', 'probing', 'waiting'].includes(t.status))
      } else {
        list = list.filter((t) => t.status === f.status)
      }
    }
    if (f.search) {
      const q = f.search.toLowerCase()
      list = list.filter((t) => t.filename.toLowerCase().includes(q) || t.url.toLowerCase().includes(q))
    }
    return list
  })
  handle('task:detail', (p) => {
    const rec = deps.manager.getTask(p.id)
    if (!rec) return null
    return {
      task: rec,
      segments: deps.manager.getTaskSegments(p.id),
      logs: deps.manager.getTaskLogs(p.id)
    }
  })
  handle('task:pause', (p) => deps.manager.pause(p.id))
  handle('task:resume', (p) => deps.manager.resume(p.id))
  handle('task:cancel', (p) => deps.manager.cancel(p.id))
  handle('task:delete', (p) => {
    for (const id of p.ids) void deps.manager.delete(id, p.keepFile)
    return true
  })
  handle('task:findInvalid', () => deps.manager.findInvalidTaskIds())
  handle('task:restart', (p) => deps.manager.restart(p.id))
  handle('task:pauseAll', (p) => deps.manager.pauseAll(p?.ids))
  handle('task:resumeAll', (p) => deps.manager.resumeAll(p?.ids))
  handle('task:update', (p) => deps.manager.updateTask(p.id, p.patch))

  /* ---- settings ---- */
  handle('settings:get', () => getSettings())
  handle('settings:set', (p) => applySettingsPatch(p.patch))
  handle('settings:export', (p) => {
    try {
      writeFileSync(p.path, exportSettingsJson(), 'utf-8')
      return true
    } catch (e) {
      log.error('export settings failed:', e)
      return false
    }
  })
  handle('settings:import', (p) => {
    try {
      const next = importSettingsJson(readFileSync(p.path, 'utf-8'))
      if (next) applySettingsPatch({})
      return next
    } catch (e) {
      log.error('import settings failed:', e)
      return null
    }
  })

  /* ---- dialogs & shell ---- */
  handle('dialog:pickDir', async (p) => {
    const win = deps.getWindow()
    const r = await dialog.showOpenDialog(win!, {
      title: '选择保存目录',
      defaultPath: p?.default,
      properties: ['openDirectory', 'createDirectory']
    })
    return r.canceled ? null : r.filePaths[0]
  })
  handle('dialog:saveFile', async (p) => {
    const win = deps.getWindow()
    const r = await dialog.showSaveDialog(win!, {
      title: '保存文件',
      defaultPath: p?.defaultName
    })
    return r.canceled ? null : r.filePath ?? null
  })
  handle('shell:openPath', (p) => {
    void shell.openPath(p.path)
    return true
  })
  handle('shell:showItemInFolder', (p) => {
    shell.showItemInFolder(p.path)
    return true
  })
  handle('shell:openExternal', (p) => {
    void shell.openExternal(p.url)
    return true
  })

  /* ---- app ---- */
  handle('app:info', () => ({
    version: APP_VERSION,
    electron: process.versions.electron ?? '',
    node: process.versions.node ?? '',
    platform: process.platform,
    userData: app.getPath('userData'),
    extensionDir: extensionDir()
  }))
  handle('app:quit', () => {
    // 走 quit 而不是 exit：让 before-quit/will-quit 的清理（暂停任务、关库、注销快捷键）有机会执行
    app.quit()
    return true
  })
  handle('app:window', (p) => {
    const win = deps.getWindow()
    if (!win) return false
    if (p.action === 'minimize') win.minimize()
    else if (p.action === 'maximize') {
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
    } else if (p.action === 'close') win.close()
    return true
  })
  handle('app:powerAction', (p) => {
    if (p.action === 'shutdown') systemShutdown()
    else systemSleep()
    return true
  })

  /* ---- media ---- */
  handle('media:list', () => db.listMedia())
  handle('media:clear', () => {
    db.clearMedia()
    return true
  })
  handle('media:download', (p) => {
    const items = db.listMedia()
    const item = items.find((x) => x.id === p.id)
    if (!item) return false
    void deps.manager.createTasks({
      url: item.url,
      filename: item.filename,
      referer: item.pageUrl
    })
    return true
  })

  /* ---- capture ---- */
  handle('capture:status', () => captureStatus())
  // "弹窗确认"答复：接受 → 通知扩展取消浏览器原生下载；忽略 → 让浏览器继续下载
  handle('capture:confirm', (p) => {
    confirmTakeover(p.reqId, p.accepted)
    return true
  })

  /* ---- modelscope（魔搭社区） ---- */
  handle('ms:search', (p) => msSearch(p))
  handle('ms:files', (p) => msGetRepoFiles(p.namespace, p.name))
  handle('ms:facets', () => msFetchFacets())
  handle('ms:orgs', (p) => msFetchOrgs(p))
  handle('ms:download', async (p) => {
    const r = await msDownloadFiles(p, (opts) =>
      deps.manager.createTasks({
        url: opts.url,
        filename: opts.filename,
        saveDir: opts.saveDir,
        category: 'model',
        groupId: opts.groupId,
        groupName: opts.groupName,
        referer: `https://www.modelscope.cn/models/${p.namespace}/${p.name}`
      })
    )
    return { ids: r.ids, skipped: r.skipped }
  })

  /* ---- hfmirror（HF-Mirror，HuggingFace 镜像） ---- */
  handle('hf:search', (p) => hfSearch(p))
  handle('hf:files', (p) => hfGetRepoFiles(p.repoId))
  handle('hf:download', async (p) => {
    const token = getSettings().hfmirror?.token?.trim() ?? ''
    // 登录抓取的 Cookie 串（含 '='）只走 Cookie；手动填入的 Access Token 只走 Authorization。
    // 两者混用会把 Cookie 串当成 Authorization 值发出去，服务端会按"未登录"处理（匿名 403）
    const isCookie = token.includes('=')
    const authHeader = token && !isCookie ? `Bearer ${token}` : undefined
    const cookies = token && isCookie ? token : undefined
    const r = await hfDownloadFiles(p, (opts) =>
      deps.manager.createTasks({
        url: opts.url,
        filename: opts.filename,
        saveDir: opts.saveDir,
        category: 'model',
        groupId: opts.groupId,
        groupName: opts.groupName,
        referer: `https://hf-mirror.com/${p.repoId}`,
        authHeader,
        cookies
      })
    )
    return { ids: r.ids, skipped: r.skipped }
  })
  handle('hf:login', async () => {
    const win = deps.getWindow()
    if (!win) return null
    const loginWin = new BrowserWindow({
      width: 480,
      height: 640,
      title: 'HuggingFace 登录',
      parent: win,
      modal: false,
      webPreferences: { sandbox: true }
    })
    // hf-mirror.com 不支持网页登录，需前往源站 huggingface.co 获取 token
    const loginUrl = 'https://huggingface.co/login'
    await loginWin.loadURL(loginUrl)
    let resolved = false
    // 登录成功后跳转至 token 管理页面，方便用户直接复制 token
    loginWin.webContents.on('did-navigate', (_e, url) => {
      if (resolved) return
      if (!url.includes('/login') && !url.includes('/signup')) {
        resolved = true
        void loginWin.loadURL('https://huggingface.co/settings/tokens')
      }
    })
    loginWin.on('closed', () => {
      resolved = true
    })
    return null
  })

  // powerMonitor: 唤醒后重试网络类失败任务（轻量策略：仅记录）
  powerMonitor.on('resume', () => {
    log.info('system resumed from sleep')
  })
}

/** 设置补丁应用后的副作用统一处理 */
export function applySettingsPatch(patch: DeepPartial<AppSettings>): AppSettings {
  const next = setSettings(patch)
  sendPush('settings:changed', next)
  if (patch.system?.clipboardMonitor !== undefined) {
    setClipboardMonitorEnabled(next.system.clipboardMonitor)
  }
  if (patch.capture !== undefined) {
    restartWsServer()
  }
  if (patch.system?.autoStart !== undefined) {
    app.setLoginItemSettings({ openAtLogin: next.system.autoStart })
  }
  // 全局快捷键变更需重新注册，否则改完要重启应用才生效
  if (patch.system?.globalHotkey !== undefined) {
    hotkeyRegistrar?.()
  }
  rebuildMenu()
  return next
}

/** 允许 preload 白名单校验（双保险） */
export function isAllowedInvoke(ch: string): boolean {
  return (INVOKE_CHANNELS as readonly string[]).includes(ch)
}

export function markClipboardProcessed(url: string) {
  markProcessed(url)
}

export { globalShortcut }
