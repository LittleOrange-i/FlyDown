/**
 * 主进程 / 渲染进程 / 扩展通信的共享类型与 IPC 契约。
 * 此文件必须保持零依赖（仅类型），可被任何一侧安全导入。
 */

export type TaskStatus =
  | 'waiting'      // 排队中
  | 'probing'      // 探测资源信息
  | 'downloading'  // 下载中
  | 'paused'       // 已暂停
  | 'completed'    // 已完成
  | 'failed'       // 失败
  | 'canceled'     // 已取消（内部过渡态）

export type TaskKind = 'http' | 'ftp' | 'hls'

export type Priority = 0 | 1 | 2 // 0=高 1=中 2=低

export type CategoryKey =
  | 'video' | 'audio' | 'document' | 'image' | 'archive' | 'program' | 'other'

/** 任务完整记录（与 DB 行对应） */
export interface TaskRecord {
  id: string
  kind: TaskKind
  url: string            // 原始 URL
  finalUrl?: string      // 重定向后的最终 URL
  filename: string
  savePath: string       // 目录
  filePath: string       // savePath + filename 拼接（不含 .part）
  category: CategoryKey
  status: TaskStatus
  totalSize: number      // -1 未知
  received: number
  segmentCount: number
  priority: Priority
  speedLimitKB: number   // 0 = 不限速
  ua: string
  referer: string
  cookies: string
  etag: string
  lastModified: string
  error: string
  createdAt: number
  completedAt: number
  /** 用户手动指定过文件名（探测结果不覆盖） */
  userNamed?: boolean
}

/** 分块快照（用于进度推送与详情可视化） */
export interface SegmentSnapshot {
  idx: number
  start: number
  end: number      // -1 表示流式未知
  downloaded: number
  speed: number    // bytes/s
  worker: number   // -1 = 空闲
}

/** 进度事件批量负载 */
export interface TaskProgress {
  id: string
  received: number
  totalSize: number
  speed: number
  eta: number      // 秒，-1 未知
  status: TaskStatus
  segments: SegmentSnapshot[]
}

export interface TaskListFilter {
  category?: CategoryKey | 'all'
  status?: TaskStatus | 'all' | 'active'
  search?: string
}

/* ---------------- 设置 ---------------- */

export interface ProxyConfig {
  mode: 'none' | 'system' | 'manual'
  protocol: 'http' | 'socks5'
  host: string
  port: number
  username: string
  password: string
}

export interface DownloadSettings {
  maxConcurrent: number      // 全局最大同时下载任务数
  defaultSegments: number    // 新任务默认连接数
  maxSegments: number        // 每任务连接数上限
  minSplitSizeMB: number     // 动态分段最小分裂块大小
  timeoutSec: number         // 请求超时
  retryCount: number         // 失败重试次数
  retryDelaySec: number      // 重试基础间隔（指数退避）
  userAgent: string
  globalLimitKB: number      // 全局限速 KB/s，0=不限
}

export interface StorageSettings {
  defaultDir: string
  categoryDirs: Record<CategoryKey, string>  // 空字符串 = 使用 defaultDir
  diskThresholdMB: number    // 剩余空间低于此值暂停并告警
}

export interface CaptureRule {
  enabled: boolean
  port: number
  mode: 'auto' | 'ask'      // auto=直接建任务 ask=弹窗确认
  extWhitelist: string[]     // ['.zip','.exe',...]
  minSizeMB: number          // 0 = 不过滤
  excludedDomains: string[]  // 永不接管的域名
}

export interface SpeedSchedule {
  enabled: boolean
  start: string              // 'HH:mm'
  end: string
  limitKB: number
  days: number[]             // 0-6 (周日=0)
}

export interface TimerAction {
  enabled: boolean
  time: string               // 'HH:mm'
}

export interface AfterDoneSettings {
  action: 'none' | 'shutdown' | 'sleep' | 'quit'
  confirm: boolean           // 执行前弹窗确认
}

export interface SystemSettings {
  autoStart: boolean
  closeToTray: boolean       // 点关闭 = 最小化到托盘
  minimizeToTray: boolean
  notifyComplete: boolean
  notifyCapture: boolean     // 浏览器接管/嗅探通知
  globalHotkey: string       // '' = 禁用
  theme: 'light' | 'dark' | 'system'
  language: 'zh-CN' | 'en-US'
  clipboardMonitor: boolean
}

export interface AppSettings {
  download: DownloadSettings
  proxy: ProxyConfig
  storage: StorageSettings
  capture: CaptureRule
  speedSchedules: SpeedSchedule[]
  timerStart: TimerAction
  timerPause: TimerAction
  afterDone: AfterDoneSettings
  system: SystemSettings
  advanced: { logLevel: 'debug' | 'info' | 'warn' | 'error' }
}

/* ---------------- 浏览器扩展 WS 协议 ---------------- */

export interface WsHello {
  type: 'HELLO'
  version: number
  client: string
}
export interface WsHelloAck {
  type: 'HELLO_ACK'
  ok: boolean
  config: {
    mode: 'auto' | 'ask'
    extWhitelist: string[]
    minSizeMB: number
    excludedDomains: string[]
  }
}
export interface WsTakeover {
  type: 'TAKEOVER'
  reqId: string
  url: string
  filename: string
  size: number
  mime: string
  referrer: string
  fromPage: string
}
export interface WsTakeoverAck {
  type: 'TAKEOVER_ACK'
  reqId: string
  accepted: boolean
  reason?: string
  taskId?: string
}
export interface WsMediaFound {
  type: 'MEDIA_FOUND'
  reqId: string
  url: string
  pageUrl: string
  filename: string
  mediaType: 'video' | 'audio' | 'm3u8' | 'mpd'
  size: number
  durationSec?: number
}
export interface WsPing { type: 'PING' }
export interface WsPong { type: 'PONG' }

export type WsClientMessage = WsHello | WsTakeover | WsMediaFound | WsPing
export type WsServerMessage = WsHelloAck | WsTakeoverAck | WsPong

/** 嗅探到的媒体资源（DB 记录） */
export interface MediaItem {
  id: string
  url: string
  pageUrl: string
  filename: string
  mediaType: 'video' | 'audio' | 'm3u8' | 'mpd'
  size: number
  createdAt: number
}

/* ---------------- IPC 通道 ---------------- */

export interface IpcChannels {
  // task
  'task:create': { payload: CreateTaskOptions; result: { ids: string[]; skipped: string[] } }
  'task:list': { payload: TaskListFilter; result: TaskRecord[] }
  'task:detail': { payload: { id: string }; result: { task: TaskRecord; segments: SegmentSnapshot[]; logs: string[] } | null }
  'task:pause': { payload: { id: string }; result: boolean }
  'task:resume': { payload: { id: string }; result: boolean }
  'task:cancel': { payload: { id: string }; result: boolean }
  'task:delete': { payload: { ids: string[]; keepFile: boolean }; result: boolean }
  // 扫描"幽灵任务"：目标文件已被移动/删除的任务 id
  'task:findInvalid': { payload: null; result: string[] }
  'task:restart': { payload: { id: string }; result: boolean }
  // ids 为空/缺省表示作用于全部任务
  'task:pauseAll': { payload: { ids?: string[] } | null; result: boolean }
  'task:resumeAll': { payload: { ids?: string[] } | null; result: boolean }
  'task:update': { payload: { id: string; patch: Partial<Pick<TaskRecord, 'filename' | 'savePath' | 'priority' | 'speedLimitKB'>> }; result: boolean }
  // settings
  'settings:get': { payload: null; result: AppSettings }
  'settings:set': { payload: { patch: DeepPartial<AppSettings> }; result: AppSettings }
  'settings:export': { payload: { path: string }; result: boolean }
  'settings:import': { payload: { path: string }; result: AppSettings | null }
  // dialogs & shell
  'dialog:pickDir': { payload: { default?: string }; result: string | null }
  'dialog:saveFile': { payload: { defaultName?: string }; result: string | null }
  'shell:openPath': { payload: { path: string }; result: boolean }
  'shell:showItemInFolder': { payload: { path: string }; result: boolean }
  'shell:openExternal': { payload: { url: string }; result: boolean }
  // app
  'app:info': { payload: null; result: { version: string; electron: string; node: string; platform: string; userData: string; extensionDir: string } }
  'app:quit': { payload: null; result: boolean }
  'app:window': { payload: { action: 'minimize' | 'maximize' | 'close' }; result: boolean }
  'app:powerAction': { payload: { action: 'shutdown' | 'sleep' }; result: boolean }
  // media
  'media:list': { payload: null; result: MediaItem[] }
  'media:clear': { payload: null; result: boolean }
  'media:download': { payload: { id: string }; result: boolean }
  // capture status
  'capture:status': { payload: null; result: { listening: boolean; port: number; clients: number } }
}

export type IpcChannel = keyof IpcChannels

/** 主进程 → 渲染进程 推送事件 */
export interface PushEvents {
  'task:progress': TaskProgress[]            // 500ms 批量
  'task:status': TaskRecord                  // 状态变化时推送完整记录
  'task:removed': { ids: string[] }
  'app:speed': { speed: number; samples: number[]; active: number; waiting: number }
  'media:found': MediaItem
  'clipboard:captured': { url: string }
  'capture:takeover-ask': { url: string; filename: string; size: number; fromPage: string }
  'ui:open-new-task': { url?: string }
  'settings:changed': AppSettings
}

export type PushChannel = keyof PushEvents

/* ---------------- 新建任务 ---------------- */

export interface CreateTaskOptions {
  url?: string
  urls?: string[]            // 批量
  filename?: string
  saveDir?: string
  category?: CategoryKey
  segments?: number
  speedLimitKB?: number
  priority?: Priority
  startNow?: boolean         // 默认 true
  referer?: string
  cookies?: string
  ua?: string
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends (infer U)[] ? U[] : T[K] extends object ? DeepPartial<T[K]> : T[K]
}
