/**
 * HF-Mirror（HuggingFace 国内镜像）站点抓取服务：
 * hf-mirror.com 与 huggingface.co 的 Hub API 同构，搜索/文件树/下载直链全部走镜像站，
 * 国内无需代理。搜索模型 / 解析仓库文件树 / 编排批量下载（复用 DownloadManager 多线程引擎）。
 */
import type {
  HfDownloadRequest, HfModelSummary, HfSearchResult, HfSortKey, MsFileNode, MsRepoInfo
} from '../shared/types'
import { DEFAULT_UA } from '../shared/constants'
import { sanitizeFilename, join as joinPath, randomId } from './util'
import { buildTree } from './modelscope'
import { getSettings } from './settings'
import { createLogger } from './logger'

const log = createLogger('hfmirror')

const BASE = 'https://hf-mirror.com'
/** 搜索：GET /api/models（HF Hub 同构接口，skip/limit 分页，limit+1 探测下一页） */
const SEARCH_API = `${BASE}/api/models`
const TREE_API = (repoId: string) => `${BASE}/api/models/${repoId}/tree/main`
/** 文件直链（307 → CDN，支持 Range，可被引擎多线程分段下载） */
export function resolveUrl(repoId: string, path: string) {
  return `${BASE}/${repoId}/resolve/main/${path.split('/').map(encodeURIComponent).join('/')}`
}

/* ---------------- 请求封装 ---------------- */

interface HfFetchOptions {
  query?: Record<string, string>
  signal?: AbortSignal
}

async function hfFetch(path: string, opts: HfFetchOptions = {}): Promise<any> {
  const token = getSettings().hfmirror?.token.trim()
  const headers: Record<string, string> = {
    'User-Agent': DEFAULT_UA,
    Accept: 'application/json'
  }
  // 登录后 token 为 Cookie 字符串；手动填入的 Bearer token 也兼容
  if (token) {
    if (token.includes('=')) headers['Cookie'] = token
    else headers['Authorization'] = `Bearer ${token}`
  }

  const url = new URL(path)
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) url.searchParams.set(k, v)
  }
  // 统一 20 秒兜底，避免偶发挂起把 hf:* 的 IPC 无限期吊住（UI 永久转圈）
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('HF-Mirror 请求超时 (20s)')), 20_000)
  const onOuterAbort = () => ac.abort(new Error('Aborted'))
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true })
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: ac.signal })
    if (!res.ok) {
      throw new Error(`HF-Mirror HTTP ${res.status} ${res.statusText}`)
    }
    const json = await res.json().catch(() => null)
    if (!json) throw new Error('HF-Mirror 返回了非 JSON 内容')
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
const searchCache = new Map<string, CacheEntry<HfSearchResult>>()
const filesCache = new Map<string, CacheEntry<MsRepoInfo>>()

function cacheGet<T>(map: Map<string, CacheEntry<T>>, key: string, ttl: number): T | null {
  const hit = map.get(key)
  if (hit && Date.now() - hit.at < ttl) return hit.data
  if (hit) map.delete(key)
  return null
}

/* ---------------- 字段解析 ---------------- */

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}
function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/** HF 排序值（/api/models sort 枚举，全部服务端排序） */
const SORT_MAP: Record<HfSortKey, string> = {
  default: 'trendingScore',
  downloads: 'downloads',
  likes: 'likes',
  updated: 'lastModified',
  created: 'createdAt'
}

/** library 值 → 展示名（与魔搭侧 libLabel 保持同一套大小写习惯） */
const LIB_LABELS: Record<string, string> = {
  transformers: 'Transformers', diffusers: 'Diffusers', 'sentence-transformers': 'sentence-transformers',
  timm: 'Timm', safetensors: 'Safetensors', gguf: 'GGUF', onnx: 'ONNX', pytorch: 'PyTorch',
  tensorflow: 'TensorFlow', jax: 'JAX', mlx: 'MLX', paddlepaddle: 'PaddlePaddle', openvino: 'OpenVINO'
}
function libLabel(v: string): string {
  const k = v.toLowerCase()
  return LIB_LABELS[k] ?? (v.charAt(0).toUpperCase() + v.slice(1))
}

/** 30 天内创建视为 NEW */
function isNewAt(s: string): boolean {
  const ts = Date.parse(s)
  if (Number.isNaN(ts)) return false
  return Date.now() - ts < 30 * 24 * 3600 * 1000
}

function parseModel(raw: any): HfModelSummary | null {
  const id = str(raw?.id ?? raw?.modelId)
  if (!id || !id.includes('/')) return null
  const slash = id.indexOf('/')
  const namespace = id.slice(0, slash)
  const name = id.slice(slash + 1)

  // license 藏在 tags 里（'license:apache-2.0'）
  const tags: string[] = Array.isArray(raw.tags) ? raw.tags.map((t: unknown) => str(t)) : []
  const license = tags.find((t) => t.startsWith('license:'))?.slice('license:'.length) ?? ''

  const pipeline = str(raw.pipeline_tag)
  const library = str(raw.library_name)
  const updatedAt = str(raw.lastModified) || str(raw.createdAt)

  const gatedRaw = str(raw.gated)
  return {
    id,
    namespace,
    name,
    displayName: id,
    downloads: num(raw.downloads),
    likes: num(raw.likes),
    updatedAt,
    tasks: pipeline ? [pipeline] : [],
    libraries: library ? [libLabel(library)] : [],
    license,
    organization: namespace,
    isNew: isNewAt(str(raw.createdAt)),
    gated: gatedRaw === 'auto' || gatedRaw === 'manual' ? gatedRaw : false
  }
}

/* ---------------- 搜索 ---------------- */

export async function searchModels(p: {
  keyword: string
  page?: number
  pageSize?: number
  sort?: HfSortKey
}): Promise<HfSearchResult> {
  const page = Math.max(1, p.page ?? 1)
  const pageSize = Math.min(50, Math.max(1, p.pageSize ?? 30))
  const sort: HfSortKey = p.sort ?? 'default'
  const keyword = (p.keyword ?? '').trim()

  const key = JSON.stringify({ keyword, page, pageSize, sort })
  const cached = cacheGet(searchCache, key, SEARCH_TTL)
  if (cached) return cached

  // HF 搜索接口不返回总数：多取 1 条探测是否还有下一页
  const skip = (page - 1) * pageSize
  const json = await hfFetch(SEARCH_API, {
    query: {
      search: keyword,
      sort: SORT_MAP[sort],
      direction: '-1',
      skip: String(skip),
      limit: String(pageSize + 1),
      full: 'true'
    }
  })
  const listRaw: any[] = Array.isArray(json) ? json : []
  const hasMore = listRaw.length > pageSize
  const models = listRaw.slice(0, pageSize).map(parseModel).filter(Boolean) as HfModelSummary[]
  const result: HfSearchResult = { page, pageSize, models, hasMore }
  searchCache.set(key, { data: result, at: Date.now() })
  return result
}

/* ---------------- 仓库文件树 ---------------- */

export async function getRepoFiles(repoId: string): Promise<MsRepoInfo> {
  const cached = cacheGet(filesCache, repoId, FILES_TTL)
  if (cached) return cached

  const [json, meta] = await Promise.all([
    hfFetch(TREE_API(repoId), { query: { recursive: 'true' } }),
    // 仓库元信息：用于识别 Gated 受限仓库（文件树接口不返回该状态）
    hfFetch(`${BASE}/api/models/${repoId}`).catch(() => null)
  ])
  const flat: any[] = Array.isArray(json) ? json : []
  if (!flat.length) throw new Error('仓库为空或无文件列表权限')
  // HF tree 项 {type:'file'|'directory', path, size, lfs?} → 归一成 buildTree 兼容形状；
  // LFS 文件 size 即实际大小，lfs.size 兜底
  const normalized = flat.map((f) => ({
    type: str(f.type) === 'directory' ? 'tree' : 'blob',
    path: str(f.path),
    name: str(f.path).split('/').pop() ?? '',
    size: num(f.size, num(f.lfs?.size))
  }))
  const { tree, totalSize, fileCount } = buildTree(normalized)
  const slash = repoId.indexOf('/')
  const gatedRaw = str(meta?.gated)
  const info: MsRepoInfo = {
    namespace: repoId.slice(0, slash),
    name: repoId.slice(slash + 1),
    totalSize,
    fileCount,
    files: tree,
    gated: gatedRaw === 'auto' || gatedRaw === 'manual' ? gatedRaw : false
  }
  filesCache.set(repoId, { data: info, at: Date.now() })
  return info
}

/* ---------------- 批量下载编排 ---------------- */

/**
 * 把勾选的文件逐个交给下载引擎（与魔搭 downloadFiles 同一套目录/分组策略）：
 * - 每个文件一个任务，saveDir = 主目录 / 模型目录 / 文件父目录
 * - 总目录名：author_模型名（repoId 中的 / 换成 _）
 * - 整批共享同一 groupId，渲染端据此聚合为"整体文件结构"
 */
export async function downloadFiles(
  req: HfDownloadRequest,
  createTask: (opts: {
    url: string; filename: string; saveDir: string; groupId: string; groupName: string
  }) => Promise<{ ids: string[]; skipped: string[] }>
): Promise<{ ids: string[]; skipped: string[]; failed: string[] }> {
  const ids: string[] = []
  const skipped: string[] = []
  const failed: string[] = []
  const modelDir = sanitizeFilename(req.repoId.replace(/\//g, '_'))
  const groupId = randomId()
  const groupName = req.repoId
  // 校验路径：禁止绝对路径与目录穿越
  const safePaths = req.paths.filter((p) => {
    const ok = !!p && !p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..')
    if (!ok) skipped.push(p)
    return ok
  })

  for (const path of safePaths) {
    const filename = sanitizeFilename(path.split('/').pop() ?? path)
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    // 每级目录名都过一遍 sanitize：仓库路径可能含 Windows 非法字符/保留名
    const safeParent = parent ? parent.split('/').map((seg) => sanitizeFilename(seg)).join('/') : ''
    const saveDir = joinPath(req.saveDir, modelDir, safeParent)
    try {
      const r = await createTask({
        url: resolveUrl(req.repoId, path),
        filename,
        saveDir,
        groupId,
        groupName
      })
      ids.push(...r.ids)
      skipped.push(...r.skipped)
    } catch (e) {
      log.error('create hf task failed:', path, e)
      failed.push(path)
    }
  }
  return { ids, skipped, failed }
}
