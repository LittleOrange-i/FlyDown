import type { AppSettings, CategoryKey } from './types'

export const APP_ID = 'com.flydown.app'
export const APP_NAME = 'FlyDown'
export const APP_VERSION = '1.0.4'

/** 默认 User-Agent（现代 Chrome，减少服务器拒绝） */
export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

export const DEFAULT_SETTINGS: AppSettings = {
  download: {
    maxConcurrent: 5,
    defaultSegments: 16,
    maxSegments: 64,
    minSplitSizeMB: 1,
    timeoutSec: 30,
    retryCount: 5,
    retryDelaySec: 3,
    userAgent: DEFAULT_UA,
    globalLimitKB: 0
  },
  proxy: {
    mode: 'none',
    protocol: 'http',
    host: '127.0.0.1',
    port: 7890,
    username: '',
    password: ''
  },
  storage: {
    defaultDir: '', // 运行时回退到 系统下载目录
    categoryDirs: {
      video: '',
      audio: '',
      document: '',
      image: '',
      archive: '',
      program: '',
      other: ''
    },
    diskThresholdMB: 512
  },
  capture: {
    enabled: true,
    port: 21510,
    mode: 'ask',
    extWhitelist: [
      '.zip', '.rar', '.7z', '.tar', '.gz', '.iso', '.exe', '.msi', '.dmg', '.pkg',
      '.apk', '.deb', '.rpm', '.appimage', '.mp4', '.mkv', '.avi', '.mov', '.wmv',
      '.flv', '.webm', '.m3u8', '.mp3', '.flac', '.wav', '.pdf', '.epub',
      '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.bin', '.crx'
    ],
    minSizeMB: 1,
    excludedDomains: [],
    token: ''
  },
  speedSchedules: [],
  timerStart: { enabled: false, time: '09:00' },
  timerPause: { enabled: false, time: '23:30' },
  afterDone: { action: 'none', confirm: true },
  system: {
    autoStart: false,
    closeToTray: true,
    minimizeToTray: true,
    notifyComplete: true,
    notifyCapture: true,
    globalHotkey: 'CommandOrControl+Shift+D',
    theme: 'system',
    language: 'zh-CN',
    clipboardMonitor: true
  },
  modelscope: { saveDir: '', token: '' },
  hfmirror: { saveDir: '', token: '' },
  advanced: { logLevel: 'info' }
}

/** 扩展名 → 分类 */
export const CATEGORY_EXTS: Record<CategoryKey, string[]> = {
  video: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'ts', 'mpg', 'mpeg', '3gp', 'rmvb', 'vob', 'm3u8'],
  audio: ['mp3', 'flac', 'wav', 'aac', 'ogg', 'm4a', 'wma', 'ape', 'opus'],
  document: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'epub', 'mobi', 'md', 'csv', 'chm'],
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'psd', 'ico', 'tiff', 'raw'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'zst', 'iso', 'cab', 'jar'],
  program: ['exe', 'msi', 'dmg', 'pkg', 'apk', 'deb', 'rpm', 'appimage', 'bin', 'crx', 'whl', 'nupkg'],
  other: []
}

export const CATEGORY_ORDER: CategoryKey[] = ['video', 'audio', 'document', 'image', 'archive', 'program', 'other']

export function extCategory(filename: string): CategoryKey {
  const m = /\.([a-z0-9]+)$/i.exec(filename.trim())
  if (!m) return 'other'
  const ext = m[1].toLowerCase()
  for (const key of CATEGORY_ORDER) {
    if (key !== 'other' && CATEGORY_EXTS[key].includes(ext)) return key
  }
  return 'other'
}

/** 渲染进程允许调用的 IPC 通道（preload 白名单） */
export const INVOKE_CHANNELS = [
  'task:create', 'task:list', 'task:detail', 'task:pause', 'task:resume', 'task:cancel',
  'task:delete', 'task:findInvalid', 'task:restart', 'task:pauseAll', 'task:resumeAll', 'task:update',
  'settings:get', 'settings:set', 'settings:export', 'settings:import',
  'dialog:pickDir', 'dialog:saveFile',
  'shell:openPath', 'shell:showItemInFolder', 'shell:openExternal',
  'app:info', 'app:quit', 'app:window', 'app:powerAction',
  'media:list', 'media:clear', 'media:download',
  'capture:status', 'capture:confirm',
  'ms:search', 'ms:files', 'ms:download', 'ms:facets', 'ms:orgs',
  'hf:search', 'hf:files', 'hf:download'
] as const

/** 主进程允许推送的事件通道（preload 白名单） */
export const PUSH_CHANNELS = [
  'task:progress', 'task:status', 'task:removed', 'app:speed',
  'media:found', 'clipboard:captured', 'capture:takeover-ask', 'ui:open-new-task', 'settings:changed'
] as const

/** 扩展 WS 协议版本 */
export const WS_PROTOCOL_VERSION = 1
