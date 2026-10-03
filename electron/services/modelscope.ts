/**
 * 魔搭社区（ModelScope）站点抓取服务：
 * 搜索模型 / 解析仓库文件树 / 编排批量下载（复用 DownloadManager 多线程引擎）。
 * 对接 ModelScope 公开 HTTP API，字段解析做了容错处理以应对接口字段变动。
 */
import type {
  MsAggItem, MsAggregations, MsCriterion, MsDownloadRequest, MsFacetTag, MsFacets, MsFileNode,
  MsModelSummary, MsOrgItem, MsOrgsResult, MsRepoInfo, MsSearchResult, MsSortKey
} from '../shared/types'
import { DEFAULT_UA } from '../shared/constants'
import { sanitizeFilename, join as joinPath, randomId } from './util'
import { getSettings } from './settings'
import { createLogger } from './logger'

const log = createLogger('modelscope')

const BASE = 'https://www.modelscope.cn'
/**
 * 搜索：PUT /api/v1/dolphin/models（官方前端同款聚合搜索接口）。
 * 实测对比：/api/v1/models 每个新关键词冷启动 ~6.3s，dolphin 稳定 200-700ms，快 10 倍以上。
 * 注意：POST/GET 均 404，必须 PUT；body 需含 Target/SingleCriterion/Criterion 字段。
 */
const SEARCH_API = `${BASE}/api/v1/dolphin/models`
const FILES_API = (ns: string, name: string) =>
  `${BASE}/api/v1/models/${encodeURIComponent(ns)}/${encodeURIComponent(name)}/repo/files?Revision=master&Recursive=true`
/** 文件直链（支持 Range，可被引擎多线程分段下载） */
export function resolveUrl(ns: string, name: string, path: string) {
  return `${BASE}/models/${ns}/${name}/resolve/master/${path.split('/').map(encodeURIComponent).join('/')}`
}

/* ---------------- 请求封装 ---------------- */

interface MsFetchOptions {
  method?: 'GET' | 'POST' | 'PUT'
  body?: unknown
  query?: Record<string, string>
  signal?: AbortSignal
}

async function msFetch(path: string, opts: MsFetchOptions = {}): Promise<any> {
  const token = getSettings().modelscope.token.trim()
  const headers: Record<string, string> = {
    'User-Agent': DEFAULT_UA,
    Accept: 'application/json'
  }
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers['Authorization'] = `Bearer ${token}`

  const url = new URL(path)
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) url.searchParams.set(k, v)
  }
  // fetch 没有默认超时：接口偶发挂起会把 ms:* 的 IPC 无限期吊住（UI 永久转圈），统一 20 秒兜底
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('ModelScope 请求超时 (20s)')), 20_000)
  const onOuterAbort = () => ac.abort(new Error('Aborted'))
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true })
  try {
    const res = await fetch(url, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: ac.signal
    })
    if (!res.ok) {
      throw new Error(`ModelScope HTTP ${res.status} ${res.statusText}`)
    }
    const json = await res.json().catch(() => null)
    if (!json) throw new Error('ModelScope 返回了非 JSON 内容')
    // 魔搭用 Code 字段表示业务结果：200 成功，其它失败
    if (json.Code !== undefined && json.Code !== 200) {
      throw new Error(`ModelScope 业务错误: ${json.Message ?? json.Code}`)
    }
    return json
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onOuterAbort)
  }
}

/* ---------------- 缓存（加速二次搜索/解析） ---------------- */

interface CacheEntry<T> { data: T; at: number }
const SEARCH_TTL = 10 * 60 * 1000
const FILES_TTL = 10 * 60 * 1000
const searchCache = new Map<string, CacheEntry<MsSearchResult>>()
const filesCache = new Map<string, CacheEntry<MsRepoInfo>>()

function cacheGet<T>(map: Map<string, CacheEntry<T>>, key: string, ttl: number): T | null {
  const hit = map.get(key)
  if (hit && Date.now() - hit.at < ttl) return hit.data
  if (hit) map.delete(key)
  return null
}

/* ---------------- 字段解析 ---------------- */

/** 官网同款排序值（dolphin API SortBy 枚举，实测全部服务端排序） */
const SORT_MAP: Record<MsSortKey, string> = {
  default: 'Default',
  updated: 'GmtModified',
  downloads: 'DownloadsCount',
  likes: 'StarsCount',
  created: 'GmtCreated'
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}
function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/** 参数量 → 官网同款标签（484619644114 → 484.62B；169780000 → 169.78M） */
function paramLabel(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  return String(n)
}

/** 框架值 → 官网展示名（接口返回小写，展示有固定大小写） */
const LIB_LABELS: Record<string, string> = {
  pytorch: 'PyTorch',
  tensorflow: 'TensorFlow',
  safetensors: 'Safetensors',
  gguf: 'GGUF',
  onnx: 'ONNX',
  lora: 'LoRA',
  transformer: 'Transformers',
  transformers: 'Transformers',
  diffusers: 'Diffusers',
  mlx: 'MLX',
  openvino: 'OpenVINO',
  llamafile: 'Llamafile',
  xinference: 'Xinference',
  'sentence-transformers': 'sentence-transformers',
  paddle: 'PaddlePaddle',
  paddlepaddle: 'PaddlePaddle',
  mindspore: 'MindSpore',
  jax: 'JAX',
  ktransformers: 'KTransformers'
}
export function libLabel(v: string): string {
  return LIB_LABELS[v.toLowerCase()] ?? (v.charAt(0).toUpperCase() + v.slice(1))
}

/** 协议值 → 展示名（聚合接口返回小写原值，如 'apache license 2.0'） */
const LICENSE_ACRONYMS = new Set(['mit', 'gpl', 'lgpl', 'agpl', 'afl', 'ecl', 'bsd', 'mpl', 'osl', 'cc', 'by', 'nc', 'nd', 'sa', 'ofl', 'unlicense'])
export function licenseLabel(v: string): string {
  if (!v) return ''
  return v
    .split(/\s+/)
    .map((w) => (LICENSE_ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
}

/** 语言代码 → 中文名（官网语种组展示；未知代码原样显示） */
const LANG_NAMES: Record<string, string> = {
  en: '英语', zh: '中文', ja: '日语', fr: '法语', de: '德语', es: '西班牙语',
  ru: '俄语', ko: '韩语', pt: '葡萄牙语', it: '意大利语', ar: '阿拉伯语', vi: '越南语',
  th: '泰语', id: '印尼语', tr: '土耳其语', pl: '波兰语', nl: '荷兰语', hi: '印地语',
  multilingual: '多语言', other: '其他'
}
export function langLabel(v: string): string {
  return LANG_NAMES[v.toLowerCase()] ?? v
}

/** 剥 Markdown/HTML 为纯文本摘要，截断到 max 字符 */
function stripMd(text: string, max = 320): string {
  if (!text) return ''
  let s = text
    // 去 HTML 标签
    .replace(/<[^>]*>/g, '')
    // 代码块/行内代码
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    // 图片/链接，保留链接文本
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    // 标题/引用/列表标记
    .replace(/^[\s>]*#{1,6}\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    // 加粗/斜体
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/\*([^*]*)\*/g, '$1')
    .replace(/__([^_]*)__/g, '$1')
    // 水平分隔线/表格管道
    .replace(/^\s*\|.*$/gm, '')
    .replace(/^\s*[-=]{3,}\s*$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (s.length > max) s = s.slice(0, max).trim() + '…'
  return s
}

/** ModelInfos 可能是对象或 JSON 字符串，取 safetensor.model_size（参数量） */
function modelSizeOf(raw: any): number {
  let mi = raw.ModelInfos
  if (typeof mi === 'string') {
    try { mi = JSON.parse(mi) } catch { mi = null }
  }
  if (!mi || typeof mi !== 'object') return 0
  const direct = num(mi.model_size ?? mi.ModelSize)
  if (direct > 0) return direct
  for (const v of Object.values(mi)) {
    if (v && typeof v === 'object') {
      const s = num((v as any).model_size)
      if (s > 0) return s
    }
  }
  return 0
}

function parseModel(raw: any): MsModelSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const namespace = str(raw.Path ?? raw.Namespace?.Name)
  const name = str(raw.Name)
  if (!namespace || !name) return null

  // 任务标签：优先中文名，回退英文名
  const tasksRaw = raw.Tasks ?? raw.tasks ?? []
  const tasks = (Array.isArray(tasksRaw) ? tasksRaw : [])
    .map((t: any) => typeof t === 'string' ? t : str(t?.ChineseName ?? t?.Name))
    .filter(Boolean)

  const libsRaw = raw.Libraries ?? raw.libraries ?? []
  const libraries = (Array.isArray(libsRaw) ? libsRaw : [])
    .map((l: any) => (typeof l === 'string' ? libLabel(l) : str(l?.Name ?? l?.ID)))
    .filter(Boolean)

  const typesRaw = raw.ModelType ?? raw.model_type ?? []
  const modelTypes = (Array.isArray(typesRaw) ? typesRaw : [])
    .map((t: any) => (typeof t === 'string' ? t : str(t?.Name)))
    .filter(Boolean)

  // LastUpdatedTime 为秒级时间戳，统一转 ISO 字符串
  const ts = num(raw.LastUpdatedTime ?? raw.GmtModified)
  const updatedAt = ts > 0 ? new Date(ts * 1000).toISOString() : str(raw.LastUpdatedTime ?? raw.GmtModified)

  // 组织：FullName（中文展示名）优先，头像用于卡片底部
  const orgRaw = raw.Organization && typeof raw.Organization === 'object' ? raw.Organization : null
  const org = orgRaw ? str(orgRaw.FullName ?? orgRaw.Name, namespace) : namespace
  const avatar = orgRaw ? str(orgRaw.Avatar) : ''

  return {
    id: `${namespace}/${name}`,
    namespace,
    name,
    displayName: str(raw.ChineseName) || `${namespace}/${name}`,
    downloads: num(raw.Downloads),
    likes: num(raw.Stars ?? raw.Likes),
    updatedAt,
    tasks,
    paramLabel: paramLabel(modelSizeOf(raw)),
    libraries,
    modelTypes,
    license: str(raw.LicenseName ?? raw.License),
    organization: org,
    avatar,
    description: stripMd(str(raw.ReadMeContent ?? raw.Description)),
    isNew: !!raw.IsNewModel
  }
}

/** 解析搜索响应附带的字段聚合（FiledAgg），驱动 框架/其他 面板 */
function parseAggregations(raw: any): MsAggregations | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const list = (v: any): MsAggItem[] =>
    (Array.isArray(v) ? v : [])
      .map((x: any) => ({ value: str(x?.Value ?? x?.value), count: num(x?.Count ?? x?.count) }))
      .filter((x: MsAggItem) => x.value)
  const agg = raw.FiledAgg ?? raw.FieldAgg
  if (!agg || typeof agg !== 'object') return undefined
  return {
    libraries: list(agg.libraries),
    license: list(agg.license),
    modelType: list(agg.model_type),
    language: list(agg.language),
    tags: list(agg.tags)
  }
}

/* ---------------- 搜索 ---------------- */

export async function searchModels(p: {
  keyword: string
  page?: number
  pageSize?: number
  sort?: MsSortKey
  criteria?: MsCriterion[]
}): Promise<MsSearchResult> {
  const page = Math.max(1, p.page ?? 1)
  const pageSize = Math.min(50, Math.max(1, p.pageSize ?? 30))
  const sort: MsSortKey = p.sort ?? 'default'
  const keyword = (p.keyword ?? '').trim()
  const criteria = (p.criteria ?? []).filter((c) => c.values.length)

  const key = JSON.stringify({ keyword, page, pageSize, sort, criteria })
  const cached = cacheGet(searchCache, key, SEARCH_TTL)
  if (cached) return cached

  // PUT /api/v1/dolphin/models：官方筛选搜索同款 body；结果在 Data.Model.Models 下
  const json = await msFetch(SEARCH_API, {
    method: 'PUT',
    body: {
      Name: keyword,
      PageSize: pageSize,
      PageNumber: page,
      SortBy: SORT_MAP[sort],
      Target: '',
      SingleCriterion: [],
      Criterion: criteria.map((c) => ({
        category: c.category,
        predicate: 'contains',
        values: c.values,
        sub_values: []
      }))
    }
  })
  const data = json?.Data ?? {}
  const modelData = data.Model ?? data
  const listRaw: any[] = Array.isArray(modelData.Models) ? modelData.Models : []
  const total = num(modelData.TotalCount, listRaw.length)
  const models = listRaw.map(parseModel).filter(Boolean) as MsModelSummary[]
  const result: MsSearchResult = { total, page, pageSize, models, aggregations: parseAggregations(data) }
  searchCache.set(key, { data: result, at: Date.now() })
  return result
}

/**
 * 预热：魔搭搜索接口首次请求需 ~6s（服务端冷启动/网关握手），之后仅 ~100ms。
 * 应用启动后后台发一次空关键词搜索填充缓存，用户进入页面时即为热请求。
 * 失败静默，不影响主流程。
 */
export async function warmupSearch(): Promise<void> {
  try {
    await searchModels({ keyword: '', page: 1, pageSize: 20, sort: 'default' })
    log.info('modelscope search warmed up')
  } catch (e) {
    log.warn('modelscope warmup failed (ignored):', e)
  }
}

/* ---------------- 仓库文件树 ---------------- */

/** 扁平文件列表 → 树（兼容 ModelScope / HF 两种字段命名；供 hfmirror 复用） */
export function buildTree(flat: any[]): { tree: MsFileNode[]; totalSize: number; fileCount: number } {
  const root: MsFileNode[] = []
  const dirIndex = new Map<string, MsFileNode>()
  let totalSize = 0
  let fileCount = 0

  const ensureDir = (path: string): MsFileNode => {
    let node = dirIndex.get(path)
    if (node) return node
    const name = path.split('/').pop() ?? path
    node = { path, name, type: 'dir', size: 0, children: [] }
    dirIndex.set(path, node)
    const parentPath = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    const siblings = parentPath ? ensureDir(parentPath).children! : root
    siblings.push(node)
    return node
  }

  for (const f of flat) {
    const type = (str(f.Type ?? f.type, 'blob') === 'tree') ? 'dir' : 'file'
    const path = str(f.Path ?? f.path)
    if (!path) continue
    const name = str(f.Name ?? f.name) || path.split('/').pop()!
    if (type === 'dir') {
      ensureDir(path)
    } else {
      const size = num(f.Size ?? f.size)
      const parentPath = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
      const siblings = parentPath ? ensureDir(parentPath).children! : root
      siblings.push({ path, name, type: 'file', size })
      totalSize += size
      fileCount++
    }
  }

  // 目录大小 = 子文件聚合；排序：目录在前，名称升序
  const aggregate = (nodes: MsFileNode[]): number => {
    let sum = 0
    for (const n of nodes) {
      if (n.type === 'dir') {
        n.size = aggregate(n.children ?? [])
        sum += n.size
      } else {
        sum += n.size
      }
    }
    return sum
  }
  aggregate(root)
  const sortNodes = (nodes: MsFileNode[]) => {
    nodes.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
    for (const n of nodes) if (n.children) sortNodes(n.children)
  }
  sortNodes(root)
  return { tree: root, totalSize, fileCount }
}

export async function getRepoFiles(namespace: string, name: string): Promise<MsRepoInfo> {
  const key = `${namespace}/${name}`
  const cached = cacheGet(filesCache, key, FILES_TTL)
  if (cached) return cached

  const json = await msFetch(FILES_API(namespace, name))
  const flat: any[] = json?.Data?.Files ?? json?.Data?.files ?? []
  if (!flat.length) throw new Error('仓库为空或无文件列表权限')
  const { tree, totalSize, fileCount } = buildTree(flat)
  const info: MsRepoInfo = { namespace, name, totalSize, fileCount, files: tree }
  filesCache.set(key, { data: info, at: Date.now() })
  return info
}

/* ---------------- 批量下载编排 ---------------- */

/**
 * 把勾选的文件逐个交给下载引擎：
 * - 每个文件一个任务，saveDir = 主目录 / 模型目录 / 文件父目录（未勾选的目录自然不会被创建）
 * - 总目录名：namespace_模型名（路径安全字符）
 */
export async function downloadFiles(
  req: MsDownloadRequest,
  createTask: (opts: {
    url: string; filename: string; saveDir: string; groupId: string; groupName: string
  }) => Promise<{ ids: string[]; skipped: string[] }>
): Promise<{ ids: string[]; skipped: string[]; failed: string[] }> {
  const ids: string[] = []
  const skipped: string[] = []
  const failed: string[] = []
  const modelDir = sanitizeFilename(`${req.namespace}_${req.name}`)
  // 整批下载共享同一 groupId，渲染端据此聚合成"整体文件结构"，通知也只在整组完成时触发一次
  const groupId = randomId()
  const groupName = `${req.namespace}/${req.name}`
  // 校验路径：禁止绝对路径与目录穿越
  const safePaths = req.paths.filter((p) => {
    const ok = !!p && !p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..')
    if (!ok) skipped.push(p)
    return ok
  })

  for (const path of safePaths) {
    const filename = sanitizeFilename(path.split('/').pop() ?? path)
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    // 每级目录名都过一遍 sanitize：仓库路径可能含 Windows 非法字符/保留名，直接用会让建目录失败
    const safeParent = parent ? parent.split('/').map((seg) => sanitizeFilename(seg)).join('/') : ''
    const saveDir = joinPath(req.saveDir, modelDir, safeParent)
    try {
      const r = await createTask({
        url: resolveUrl(req.namespace, req.name, path),
        filename,
        saveDir,
        groupId,
        groupName
      })
      ids.push(...r.ids)
      skipped.push(...r.skipped)
    } catch (e) {
      log.error('create model task failed:', path, e)
      failed.push(path)
    }
  }
  return { ids, skipped, failed }
}

/* ---------------- 筛选标签（facets） ---------------- */

/** 官网"热门任务"置顶清单（按中文任务名匹配） */
const HOT_TASKS = new Set(['文本生成', '文本生成图片', '文本生成视频', '视觉多模态理解', '语音合成', '统一多模态'])

/** 拉取任务树（/api/v1/tasks），递归收集叶子任务并带上领域分组（对齐官网按领域分类），去重 */
async function fetchTasks(): Promise<MsFacetTag[]> {
  const json = await msFetch(`${BASE}/api/v1/tasks`)
  const domains: any[] = json?.Data?.Domains ?? []
  const out: MsFacetTag[] = []
  const walk = (tasks: any[], groupZh: string, groupEn: string) => {
    for (const t of tasks ?? []) {
      const zh = str(t.ChineseName)
      const en = str(t.Name)
      // Criterion tasks 分类的筛选值是英文任务名（官网实测），中文名仅用于展示
      const q = en || zh
      if (q) out.push({ zh: zh || en, en: en || zh, q, groupZh, groupEn, hot: HOT_TASKS.has(zh) })
      if (Array.isArray(t.Tasks) && t.Tasks.length) walk(t.Tasks, groupZh, groupEn)
    }
  }
  for (const d of domains) {
    const groupZh = str(d.ChineseName ?? d.Name)
    const groupEn = str(d.Name ?? d.DomainName)
    walk(d.Tasks ?? [], groupZh, groupEn)
  }
  const seen = new Set<string>()
  return out.filter((x) => x.q && !seen.has(x.q) && (seen.add(x.q), true))
}

/**
 * 任务筛选标签（/api/v1/tasks 公开接口）。
 * 框架/协议/结构/语种/标签由搜索响应的 FiledAgg 聚合驱动（见 searchModels），
 * 组织列表见 fetchOrgs。
 */
export async function fetchFacets(): Promise<MsFacets> {
  const tasks = await fetchTasks().catch((e) => {
    log.warn('tasks api failed:', e)
    return [] as MsFacetTag[]
  })
  return { tasks }
}

/**
 * 组织分页拉取（官网"组织"tab 同款接口）。
 * PUT /api/v1/dolphin/organizations 未登录可用，按下载量排序返回热门组织，
 * 含头像与已发布模型数（实测与官网展示一致）。
 */
export async function fetchOrgs(p: { page?: number; pageSize?: number; keyword?: string } = {}): Promise<MsOrgsResult> {
  const page = Math.max(1, p.page ?? 1)
  const pageSize = Math.min(50, Math.max(1, p.pageSize ?? 24))
  const json = await msFetch(`${BASE}/api/v1/dolphin/organizations`, {
    method: 'PUT',
    body: {
      PageSize: pageSize,
      PageNumber: page,
      SortBy: 'DownloadsCount',
      Name: (p.keyword ?? '').trim()
    }
  })
  const data = json?.Data ?? {}
  const listRaw: any[] = Array.isArray(data.Suggests) ? data.Suggests : []
  const total = num(data.TotalCount, listRaw.length)
  const orgs: MsOrgItem[] = []
  const seen = new Set<string>()
  for (const o of listRaw) {
    const name = str(o.Name)
    if (!name || seen.has(name)) continue
    seen.add(name)
    orgs.push({
      name,
      fullName: str(o.FullName) || name,
      avatar: str(o.Avatar),
      modelCnt: num(o.ModelCnt)
    })
  }
  return { total, page, pageSize, orgs }
}
