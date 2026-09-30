/**
 * 魔搭社区（ModelScope）站点抓取服务：
 * 搜索模型 / 解析仓库文件树 / 编排批量下载（复用 DownloadManager 多线程引擎）。
 * 对接 ModelScope 公开 HTTP API，字段解析做了容错处理以应对接口字段变动。
 */
import type {
  MsDownloadRequest, MsFacetTag, MsFacets, MsFileNode, MsModelSummary, MsOrgsResult, MsRepoInfo, MsSearchResult, MsSortKey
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

/** 服务端真实支持的排序值；下载量/收藏排序 API 不支持，映射回 Default 由前端页内排序 */
const SORT_MAP: Record<MsSortKey, string> = {
  default: 'Default',
  updated: 'GmtModified',
  downloads: 'Default',
  likes: 'Default'
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}
function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/** 字节数 → 友好规模标签（主进程端，不依赖渲染工具） */
function friendlySize(n: number): string {
  if (n <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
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
    .map((l: any) => typeof l === 'string' ? l : str(l?.Name ?? l?.ID))
    .filter(Boolean)

  // LastUpdatedTime 为秒级时间戳，统一转 ISO 字符串
  const ts = num(raw.LastUpdatedTime ?? raw.GmtModified)
  const updatedAt = ts > 0 ? new Date(ts * 1000).toISOString() : str(raw.LastUpdatedTime ?? raw.GmtModified)

  // 组织名：Organization.Name / ChineseName / 回退 namespace
  const org = raw.Organization && typeof raw.Organization === 'object'
    ? str(raw.Organization.Name ?? raw.Organization.ChineseName, namespace)
    : namespace

  return {
    id: `${namespace}/${name}`,
    namespace,
    name,
    downloads: num(raw.Downloads),
    likes: num(raw.Stars ?? raw.Likes),
    updatedAt,
    tasks,
    sizeLabel: friendlySize(num(raw.StorageSize)),
    libraries,
    license: str(raw.License ?? raw.LicenseName),
    organization: org,
    description: stripMd(str(raw.ReadMeContent ?? raw.Description)),
    isNew: !!raw.IsNewModel
  }
}

/* ---------------- 搜索 ---------------- */

export async function searchModels(p: {
  keyword: string
  page?: number
  pageSize?: number
  sort?: MsSortKey
}): Promise<MsSearchResult> {
  const page = Math.max(1, p.page ?? 1)
  const pageSize = Math.min(50, Math.max(1, p.pageSize ?? 20))
  const sort: MsSortKey = p.sort ?? 'default'
  const keyword = (p.keyword ?? '').trim()

  const key = JSON.stringify({ keyword, page, pageSize, sort })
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
      Criterion: []
    }
  })
  const data = json?.Data ?? {}
  const modelData = data.Model ?? data
  const listRaw: any[] = Array.isArray(modelData.Models) ? modelData.Models : []
  const total = num(modelData.TotalCount, listRaw.length)
  const models = listRaw.map(parseModel).filter(Boolean) as MsModelSummary[]
  const result: MsSearchResult = { total, page, pageSize, models }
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

function buildTree(flat: any[]): { tree: MsFileNode[]; totalSize: number; fileCount: number } {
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

/**
 * 无公开接口的兜底清单（协议/语言/组织）。
 * 说明：魔搭官方仅 /api/v1/tasks、/api/v1/frameworks 为未登录可用的公开接口；
 * 组织接口 /api/v1/organizations 需登录（返回 "user not logged in"），语言/协议无公开接口。
 * 因此这三类使用内置精选；组织还会在渲染端由搜索结果动态聚合补充（接口驱动）。
 */
const FALLBACK_LICENSES: MsFacetTag[] = [
  { zh: 'Apache-2.0', en: 'Apache-2.0', q: 'apache-2.0' },
  { zh: 'MIT', en: 'MIT', q: 'mit' },
  { zh: '其他协议', en: 'Other', q: 'other' },
  { zh: '社区', en: 'Community', q: 'community' },
  { zh: '论文', en: 'Paper', q: 'paper' },
  { zh: '数据集', en: 'Dataset', q: 'dataset' }
]
const FALLBACK_LANGUAGES: MsFacetTag[] = [
  { zh: '中文', en: 'Chinese', q: '中文' },
  { zh: 'English', en: 'English', q: 'English' }
]
const FALLBACK_ORGS: MsFacetTag[] = [
  { zh: '通义千问', en: 'Qwen', q: 'Qwen' },
  { zh: '深度求索', en: 'deepseek-ai', q: 'deepseek-ai' },
  { zh: '智谱AI', en: 'ZhipuAI', q: 'ZhipuAI' },
  { zh: '书生·浦语', en: 'InternLM', q: 'InternLM' },
  { zh: '上海AI实验室', en: 'Shanghai_AI_Lab', q: 'Shanghai_AI_Lab' },
  { zh: '智源', en: 'BAAI', q: 'BAAI' },
  { zh: '清华THUDM', en: 'THUDM', q: 'THUDM' },
  { zh: '封神榜', en: 'IDEA-CCNL', q: 'IDEA-CCNL' },
  { zh: '腾讯', en: 'Tencent', q: 'Tencent' },
  { zh: '阿里巴巴', en: 'Alibaba', q: 'Alibaba' },
  { zh: '字节跳动', en: 'ByteDance', q: 'ByteDance' },
  { zh: '百川', en: 'Baichuan', q: 'Baichuan' },
  { zh: '零一万物', en: '01-ai', q: '01-ai' },
  { zh: '月之暗面', en: 'Moonshot', q: 'Moonshot' },
  { zh: '阶跃星辰', en: 'stepfun', q: 'stepfun' },
  { zh: '讯飞', en: 'iFLYTEK', q: 'iFLYTEK' },
  { zh: '网易有道', en: 'netease-youdao', q: 'netease-youdao' },
  { zh: '元象', en: 'xverse', q: 'xverse' },
  { zh: 'MiniMax', en: 'MiniMax', q: 'MiniMax' },
  { zh: 'FlagOpen', en: 'FlagOpen', q: 'FlagOpen' },
  { zh: 'ModelScope官方', en: 'AI-ModelScope', q: 'AI-ModelScope' },
  { zh: 'OpenMMLab', en: 'OpenMMLab', q: 'OpenMMLab' },
  { zh: 'Meta', en: 'facebook', q: 'facebook' },
  { zh: 'Google', en: 'google', q: 'google' }
]

/** 拉取任务树（/api/v1/tasks），递归收集叶子任务并带上领域分组（对齐官网按领域分类），去重 */
async function fetchTasks(): Promise<MsFacetTag[]> {
  const json = await msFetch(`${BASE}/api/v1/tasks`)
  const domains: any[] = json?.Data?.Domains ?? []
  const out: MsFacetTag[] = []
  const walk = (tasks: any[], groupZh: string, groupEn: string) => {
    for (const t of tasks ?? []) {
      const zh = str(t.ChineseName)
      const en = str(t.Name)
      const q = zh || en
      if (q) out.push({ zh, en: en || zh, q, groupZh, groupEn })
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
 * 框架/能力内置精选。
 * 说明：接口 /api/v1/frameworks 实测仅返回 pytorch/tensorflow 两条（官方数据不全），
 * 因此与官方接口结果合并去重：接口结果优先，其余由内置清单补全。
 */
const BUILTIN_FRAMEWORKS: MsFacetTag[] = [
  { zh: 'Transformers', en: 'Transformers', q: 'Transformers' },
  { zh: 'Diffusers', en: 'Diffusers', q: 'Diffusers' },
  { zh: 'Safetensors', en: 'Safetensors', q: 'Safetensors' },
  { zh: 'GGUF', en: 'GGUF', q: 'GGUF' },
  { zh: 'PyTorch', en: 'PyTorch', q: 'PyTorch' },
  { zh: 'TensorFlow', en: 'TensorFlow', q: 'TensorFlow' },
  { zh: 'ONNX', en: 'ONNX', q: 'ONNX' },
  { zh: 'Core ML', en: 'Core ML', q: 'Core ML' },
  { zh: 'TFLite', en: 'TFLite', q: 'TFLite' },
  { zh: 'MindSpore', en: 'MindSpore', q: 'MindSpore' },
  { zh: 'PaddlePaddle', en: 'PaddlePaddle', q: 'PaddlePaddle' },
  { zh: 'JAX', en: 'JAX', q: 'JAX' },
  { zh: 'sentencepiece', en: 'sentencepiece', q: 'sentencepiece' },
  { zh: 'LlamaIndex', en: 'LlamaIndex', q: 'LlamaIndex' }
]

/** 拉取框架/能力（/api/v1/frameworks 接口 + 内置清单合并去重） */
async function fetchFrameworks(): Promise<MsFacetTag[]> {
  const out: MsFacetTag[] = []
  const seen = new Set<string>()
  const push = (f: MsFacetTag) => {
    if (f.q && !seen.has(f.q)) { seen.add(f.q); out.push(f) }
  }
  try {
    const json = await msFetch(`${BASE}/api/v1/frameworks`)
    const list: any[] = json?.Data?.Frameworks ?? []
    for (const f of list) {
      const name = str(f.Name ?? f.Alias)
      if (name) push({ zh: name, en: name, q: name })
    }
  } catch (e) {
    log.warn('frameworks api failed, use builtin only:', e)
  }
  for (const f of BUILTIN_FRAMEWORKS) push(f)
  return out
}

/**
 * 聚合四个分类的筛选标签。
 * - 任务/框架：来自真实公开接口（失败则降级为空，由兜底不影响其它分类）
 * - 协议/语言/组织：内置精选（官方无对应未登录公开接口）
 */
export async function fetchFacets(): Promise<MsFacets> {
  const [tasks, frameworks] = await Promise.allSettled([fetchTasks(), fetchFrameworks()])
  return {
    tasks: tasks.status === 'fulfilled' ? tasks.value : [],
    frameworks: frameworks.status === 'fulfilled' ? frameworks.value : [],
    licenses: FALLBACK_LICENSES,
    languages: FALLBACK_LANGUAGES,
    organizations: FALLBACK_ORGS
  }
}

/**
 * 组织分页拉取。
 * 优先调用官方接口 /api/v1/organizations（未登录会业务报错）；
 * 失败则回退到内置精选清单的分页切片，渲染端再把搜索结果动态聚合的组织并入。
 */
export async function fetchOrgs(p: { page?: number; pageSize?: number } = {}): Promise<MsOrgsResult> {
  const page = Math.max(1, p.page ?? 1)
  const pageSize = Math.min(50, Math.max(1, p.pageSize ?? 24))
  try {
    const json = await msFetch(`${BASE}/api/v1/organizations`, {
      query: { PageSize: String(pageSize), PageNumber: String(page), SortBy: 'Default' }
    })
    const data = json?.Data ?? {}
    const listRaw: any[] = data.Organizations ?? data.organizations ?? []
    const total = num(data.TotalCount, listRaw.length)
    const orgs: MsFacetTag[] = []
    const seen = new Set<string>()
    for (const o of listRaw) {
      const name = str(o.Name ?? o.Path ?? o.Namespace)
      if (!name || seen.has(name)) continue
      seen.add(name)
      orgs.push({
        zh: str(o.ChineseName) || name,
        en: str(o.FullName ?? o.EnglishName) || name,
        q: name
      })
    }
    if (orgs.length) return { total, page, pageSize, orgs, source: 'api' }
  } catch (e) {
    log.warn('organizations api unavailable, fallback to builtin paging:', e)
  }
  const start = (page - 1) * pageSize
  return {
    total: FALLBACK_ORGS.length,
    page,
    pageSize,
    orgs: FALLBACK_ORGS.slice(start, start + pageSize),
    source: 'builtin'
  }
}
