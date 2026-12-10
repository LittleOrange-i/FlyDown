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

/**
 * 下载分类。
 * model（大模型）仅供站点抓取（魔搭社区 / HF 镜像）批量下载显式指定，
 * 扩展名猜测不会归入该分类，后续新增站点也不会默认落到这里。
 */
export type CategoryKey =
  | 'model' | 'video' | 'audio' | 'document' | 'image' | 'archive' | 'program' | 'other'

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
  authHeader: string
  etag: string
  lastModified: string
  error: string
  createdAt: number
  completedAt: number
  /** 用户手动指定过文件名（探测结果不覆盖） */
  userNamed?: boolean
  /** 分组 ID：站点抓取（如魔搭社区）批量下载的多个子文件共享同一 groupId，用于聚合展示与整体通知 */
  groupId?: string
  /** 分组展示名（如模型仓库路径 namespace/name） */
  groupName?: string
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
  /** 空字符串 = 使用 defaultDir（model 分类回落为 defaultDir/大模型） */
  categoryDirs: Record<CategoryKey, string>
  diskThresholdMB: number    // 剩余空间低于此值暂停并告警
}

export interface CaptureRule {
  enabled: boolean
  port: number
  mode: 'auto' | 'ask'      // auto=直接建任务 ask=弹窗确认
  extWhitelist: string[]     // ['.zip','.exe',...]
  minSizeMB: number          // 0 = 不过滤
  excludedDomains: string[]  // 永不接管的域名
  /** 访问令牌：非空时扩展 HELLO 必须携带匹配值（防本机其它程序伪造接管/嗅探请求） */
  token: string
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
  /** 魔搭社区（ModelScope）功能记忆项 */
  modelscope: ModelScopeSettings
  /** HF-Mirror（HuggingFace 镜像）功能记忆项 */
  hfmirror: HfMirrorSettings
  advanced: { logLevel: 'debug' | 'info' | 'warn' | 'error' }
}

/** 魔搭社区设置 */
export interface ModelScopeSettings {
  /** 访问令牌（私有/gated 模型需要），可留空 */
  token: string
}

/** HF-Mirror 设置 */
export interface HfMirrorSettings {
  /** HF 访问令牌（gated 模型需要），可留空 */
  token: string
}

/* ---------------- 魔搭社区（ModelScope） ---------------- */

/** 搜索结果中的模型摘要 */
export interface MsModelSummary {
  /** 唯一标识：namespace/name */
  id: string
  namespace: string
  name: string
  /** 卡片标题：中文名优先，为空则用 namespace/name */
  displayName: string
  /** 下载次数 */
  downloads: number
  /** 收藏/点赞数 */
  likes: number
  /** 最近更新时间（原始字符串或 ISO） */
  updatedAt: string
  /** 任务标签（如 text-generation 等） */
  tasks: string[]
  /** 参数量标签（如 484.62B / 169.78M，可能为空） */
  paramLabel: string
  /** 能力标签（如 Transformers / Safetensors） */
  libraries: string[]
  /** 结构标签（如 qwen2、llama，官网"结构"筛选同源） */
  modelTypes: string[]
  /** 开源协议（可能为空） */
  license: string
  /** 组织/作者名 */
  organization: string
  /** 组织头像 URL（可能为空） */
  avatar: string
  /** 模型介绍（取自 ReadMeContent 摘要，剥 Markdown；为空则不展示） */
  description: string
  /** 是否为新模型（官网 NEW 徽章来源） */
  isNew?: boolean
}

/** 搜索结果（分页） */
export interface MsSearchResult {
  total: number
  page: number
  pageSize: number
  models: MsModelSummary[]
  /** 官方聚合筛选数据（FiledAgg），驱动 框架/其他 标签面板 */
  aggregations?: MsAggregations
}

/** 单个聚合项：值 + 命中数量 */
export interface MsAggItem {
  value: string
  count: number
}

/** 搜索响应附带的字段聚合（框架/协议/结构/语种/标签） */
export interface MsAggregations {
  libraries: MsAggItem[]
  license: MsAggItem[]
  modelType: MsAggItem[]
  language: MsAggItem[]
  tags: MsAggItem[]
}

/** 官网 Criterion 筛选分类（与 dolphin API category 一致） */
export type MsFilterCategory =
  | 'tasks' | 'libraries' | 'license' | 'tags' | 'languages' | 'model_type' | 'organizations'

/** 一条筛选条件：分类 + 值列表（OR 语义，同分类自动合并） */
export interface MsCriterion {
  category: MsFilterCategory
  values: string[]
}

/** 仓库文件树节点（后端已聚合目录大小） */
export interface MsFileNode {
  /** 相对仓库根的完整路径 */
  path: string
  name: string
  type: 'file' | 'dir'
  /** 文件字节数；目录为子项聚合值 */
  size: number
  children?: MsFileNode[]
}

/** 仓库解析结果 */
export interface MsRepoInfo {
  namespace: string
  name: string
  /** 全部文件总大小（字节） */
  totalSize: number
  /** 文件总数（不含目录） */
  fileCount: number
  files: MsFileNode[]
  /** HF 仓库的 Gated 状态（魔搭侧不使用）：auto=同意协议即通过，manual=作者审核 */
  gated?: 'auto' | 'manual' | false
}

/** 批量下载请求：paths 为勾选的文件相对路径列表 */
export interface MsDownloadRequest {
  namespace: string
  name: string
  paths: string[]
  /** 下载主目录 */
  saveDir: string
}

/* ---------------- 魔搭筛选标签（facets） ---------------- */

/** 单个筛选标签：中英文展示名 + API 筛选值 */
export interface MsFacetTag {
  /** 中文展示名 */
  zh: string
  /** 英文展示名 */
  en: string
  /** Criterion 实际筛选值（任务=英文任务名，组织=namespace） */
  q: string
  /** 所属领域分组中文名（仅任务标签有，对齐官网按领域分组） */
  groupZh?: string
  /** 所属领域分组英文名 */
  groupEn?: string
  /** 是否热门任务（官网"热门任务"置顶展示） */
  hot?: boolean
}

/** 任务筛选标签集合（框架/协议/结构/语种/标签改由搜索聚合 FiledAgg 驱动） */
export interface MsFacets {
  /** 任务（接口 /api/v1/tasks） */
  tasks: MsFacetTag[]
}

/** 组织条目（官网"组织"tab：头像 + 已发布模型数） */
export interface MsOrgItem {
  /** 组织名（namespace，Criterion 筛选值） */
  name: string
  /** 展示名（中文名优先） */
  fullName: string
  /** 头像 URL */
  avatar: string
  /** 已发布模型数 */
  modelCnt: number
}

/* ---------------- HF-Mirror（HuggingFace 镜像） ---------------- */

/**
 * HF 模型摘要（HF Hub API 字段映射，结构对齐 MsModelSummary 便于复用卡片/抽屉样式）。
 * HF 列表接口无简介与参数量字段，故没有 description/paramLabel。
 */
export interface HfModelSummary {
  /** 唯一标识 repoId：author/name */
  id: string
  /** 作者/组织 */
  namespace: string
  /** 仓库名 */
  name: string
  /** 卡片标题（即 repoId） */
  displayName: string
  /** 下载次数 */
  downloads: number
  /** 点赞数 */
  likes: number
  /** 最近更新时间（ISO） */
  updatedAt: string
  /** 任务标签（pipeline_tag，如 text-generation） */
  tasks: string[]
  /** 框架标签（library_name，如 Transformers / GGUF） */
  libraries: string[]
  /** 开源协议（从 tags 的 license: 前缀提取，可能为空） */
  license: string
  /** 作者/组织名 */
  organization: string
  /** 是否为 30 天内新收录 */
  isNew?: boolean
  /** 受限（Gated）状态：auto=同意协议即通过，manual=作者审核 */
  gated?: 'auto' | 'manual' | false
}

/** 搜索结果（分页；HF 接口不返回总数，用 hasMore 探测下一页） */
export interface HfSearchResult {
  page: number
  pageSize: number
  models: HfModelSummary[]
  /** true = 还有下一页 */
  hasMore: boolean
}

/** HF 搜索排序键 */
export type HfSortKey = 'default' | 'downloads' | 'likes' | 'updated' | 'created'

/** 批量下载请求：paths 为勾选的文件相对路径列表 */
export interface HfDownloadRequest {
  /** 仓库 id：author/name */
  repoId: string
  paths: string[]
  /** 下载主目录 */
  saveDir: string
}

/* ---------------- 浏览器扩展 WS 协议 ---------------- */

export interface WsHello {
  type: 'HELLO'
  version: number
  client: string
  /** 访问令牌：应用设置里配置了 token 时必须携带匹配值（防本机其它进程伪造请求） */
  token?: string
}
export interface WsHelloAck {
  type: 'HELLO_ACK'
  /** false = 校验失败（如令牌不匹配），此时不带 config */
  ok: boolean
  config?: {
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
/** 通知扩展取消浏览器原生下载（自动接管建任务成功后，或"弹窗确认"里用户点了接管） */
export interface WsCancelDownload { type: 'CANCEL_DOWNLOAD'; reqId: string }

export type WsClientMessage = WsHello | WsTakeover | WsMediaFound | WsPing
export type WsServerMessage = WsHelloAck | WsTakeoverAck | WsCancelDownload | WsPong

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
  // 渲染进程对"弹窗确认接管"的答复：accepted=false 时让浏览器原生下载继续
  'capture:confirm': { payload: { reqId: string; accepted: boolean }; result: boolean }
  // modelscope（魔搭社区）
  'ms:search': { payload: { keyword: string; page?: number; pageSize?: number; sort?: MsSortKey; criteria?: MsCriterion[] }; result: MsSearchResult }
  'ms:files': { payload: { namespace: string; name: string }; result: MsRepoInfo }
  'ms:download': { payload: MsDownloadRequest; result: { ids: string[]; skipped: string[] } }
  'ms:facets': { payload: null; result: MsFacets }
  'ms:orgs': { payload: { page?: number; pageSize?: number; keyword?: string }; result: MsOrgsResult }
  // hfmirror（HF-Mirror，HuggingFace 镜像）
  'hf:search': { payload: { keyword: string; page?: number; pageSize?: number; sort?: HfSortKey }; result: HfSearchResult }
  'hf:files': { payload: { repoId: string }; result: MsRepoInfo }
  'hf:download': { payload: HfDownloadRequest; result: { ids: string[]; skipped: string[] } }
  'hf:login': { payload: null; result: { token: string } | null }
}

/** 组织分页结果 */
export interface MsOrgsResult {
  total: number
  page: number
  pageSize: number
  orgs: MsOrgItem[]
}

/** 魔搭搜索排序键 */
export type MsSortKey = 'default' | 'downloads' | 'likes' | 'updated' | 'created'

export type IpcChannel = keyof IpcChannels

/** 主进程 → 渲染进程 推送事件 */
export interface PushEvents {
  'task:progress': TaskProgress[]            // 500ms 批量
  'task:status': TaskRecord                  // 状态变化时推送完整记录
  'task:removed': { ids: string[] }
  'app:speed': { speed: number; samples: number[]; active: number; waiting: number }
  'media:found': MediaItem
  'clipboard:captured': { url: string }
  'capture:takeover-ask': { reqId: string; url: string; filename: string; size: number; fromPage: string }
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
  authHeader?: string        // 自定义认证头（如 Authorization: Bearer xxx）
  ua?: string
  /** 分组 ID：站点抓取批量下载时传入，使多个子任务聚合为一组 */
  groupId?: string
  /** 分组展示名（如模型仓库路径） */
  groupName?: string
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends (infer U)[] ? U[] : T[K] extends object ? DeepPartial<T[K]> : T[K]
}
