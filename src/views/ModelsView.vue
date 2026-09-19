<script setup lang="ts">
/**
 * 魔搭社区（ModelScope）模型库页：一比一还原官网 /models 的筛选交互。
 * 任务/框架/其他/组织 四个横向 tab + 面板内快速搜索；
 * 筛选走官方 Criterion 协议（与官网同款 dolphin 接口），支持跨分类组合多选；
 * 点击模型卡片 → 文件树勾选 → 按目录结构批量下载（复用多线程引擎）。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  NButton, NCheckbox, NDrawer, NDrawerContent, NEmpty, NInput, NPagination, NSelect, NSpin, useMessage
} from 'naive-ui'
import FdIcon from '../components/FdIcon.vue'
import MsFileRow from '../components/MsFileRow.vue'
import type { CheckState } from '../types/ui'
import { api } from '../api'
import { useSettingsStore } from '../stores/settings'
import { formatBytes } from '../utils/format'
import type {
  MsAggregations, MsAggItem, MsCriterion, MsFacetTag, MsFileNode, MsFilterCategory,
  MsModelSummary, MsOrgItem, MsRepoInfo, MsSortKey
} from '../../electron/shared/types'

const { t, locale } = useI18n()
const message = useMessage()
const settingsStore = useSettingsStore()

/* ---------------- 搜索状态 ---------------- */
const keyword = ref('')
const appliedKeyword = ref('')
const sort = ref<MsSortKey>('default')
const page = ref(1)
const pageSize = 30 // 官网同款每页条数
const total = ref(0)
const models = ref<MsModelSummary[]>([])
const loading = ref(false)

const sortOptions = computed(() => [
  { label: t('models.sortDefault'), value: 'default' },
  { label: t('models.sortDownloads'), value: 'downloads' },
  { label: t('models.sortLikes'), value: 'likes' },
  { label: t('models.sortUpdated'), value: 'updated' },
  { label: t('models.sortCreated'), value: 'created' }
])

/* ---------------- 筛选 tab（任务/框架/其他/组织，对齐官网带图标） ---------------- */
type FilterTab = 'task' | 'framework' | 'other' | 'org'
const TAB_ICONS: Record<FilterTab, string> = {
  task: 'M4 5h16l-6.2 7.4V19l-3.6 2v-8.6L4 5z',
  framework: 'M12 2l8 4.5v9L12 20l-8-4.5v-9L12 2z|m12 11 8-4.5|m12 11v9|m12 11L4 6.5',
  other: 'M6 6h.01|m12 6h.01|m18 6h.01|m6 12h.01|m12 12h.01|m18 12h.01|m6 18h.01|m12 18h.01|m18 18h.01',
  org: 'M4 21V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v16|m15 21V9h3a1 1 0 0 1 1 1v11|M3 21h18|m8 8h3|m8 12h3|m8 16h3'
}
const ICONS = {
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z|m21 21l-4.35-4.35',
  chevron: 'M8 10l4 4 4-4',
  download: 'M12 4v10|m8 14 4 4 4-4|M5 20h14',
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9-4.3-4.1 5.9-.8L12 3.5z',
  clock: 'M12 7v5l3 3|M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
  model: 'M4 17l5.2-9 3.3 5.6L14.7 11l5.3 6H4z|m9.2 6.8a1.3 1.3 0 1 0 0-.01'
}

const activeTab = ref<FilterTab>('task')
/** 面板内快速搜索（过滤当前 tab 的标签） */
const panelQuery = ref('')

/* ---------------- Criterion 筛选状态（分类 → 选中值集合） ---------------- */
const criteria = ref<Map<MsFilterCategory, Set<string>>>(new Map())

function hasValue(cat: MsFilterCategory, value: string): boolean {
  return criteria.value.get(cat)?.has(value) ?? false
}

function toggleValue(cat: MsFilterCategory, value: string) {
  const next = new Map(criteria.value)
  const set = new Set(next.get(cat) ?? [])
  if (set.has(value)) set.delete(value)
  else set.add(value)
  if (set.size) next.set(cat, set)
  else next.delete(cat)
  criteria.value = next
  void search(1)
}

function buildCriteria(): MsCriterion[] {
  const out: MsCriterion[] = []
  for (const [category, values] of criteria.value) out.push({ category, values: [...values] })
  return out
}

const hasAnyFilter = computed(() => criteria.value.size > 0)
function clearFilters() {
  criteria.value = new Map()
  void search(1)
}

/* ---------------- 标签数据源 ---------------- */
/** 任务标签：/api/v1/tasks 公开接口 */
const taskTags = ref<MsFacetTag[]>([])
/** 框架/协议/结构/语种/标签：搜索响应 FiledAgg 聚合（接口驱动，含命中数） */
const aggs = ref<MsAggregations | null>(null)
const loadingFacets = ref(false)

const zhMode = computed(() => locale.value === 'zh-CN')
const tagLabel = (x: MsFacetTag) => (zhMode.value ? x.zh : x.en)

/** 框架展示名（与主进程 libLabel 对齐的小表） */
const LIB_LABELS: Record<string, string> = {
  pytorch: 'PyTorch', tensorflow: 'TensorFlow', safetensors: 'Safetensors', gguf: 'GGUF',
  onnx: 'ONNX', lora: 'LoRA', transformer: 'Transformers', transformers: 'Transformers',
  diffusers: 'Diffusers', mlx: 'MLX', openvino: 'OpenVINO', llamafile: 'Llamafile',
  xinference: 'Xinference', 'sentence-transformers': 'sentence-transformers',
  paddle: 'PaddlePaddle', paddlepaddle: 'PaddlePaddle', mindspore: 'MindSpore', jax: 'JAX'
}
function libLabel(v: string): string {
  const k = v.toLowerCase()
  return LIB_LABELS[k] ?? (v.charAt(0).toUpperCase() + v.slice(1))
}
const LICENSE_ACRONYMS = new Set(['mit', 'gpl', 'lgpl', 'agpl', 'afl', 'ecl', 'bsd', 'mpl', 'osl', 'cc', 'by', 'nc', 'nd', 'sa', 'ofl', 'unlicense'])
function licenseLabel(v: string): string {
  return v.split(/\s+/).map((w) => (LICENSE_ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(' ')
}
const LANG_NAMES: Record<string, string> = {
  en: '英语', zh: '中文', ja: '日语', fr: '法语', de: '德语', es: '西班牙语', ru: '俄语', ko: '韩语',
  pt: '葡萄牙语', it: '意大利语', ar: '阿拉伯语', vi: '越南语', th: '泰语', id: '印尼语',
  tr: '土耳其语', pl: '波兰语', nl: '荷兰语', hi: '印地语', multilingual: '多语言', other: '其他'
}
function langLabel(v: string): string {
  return LANG_NAMES[v.toLowerCase()] ?? v
}

/** 聚合项 → 展示标签 */
interface AggTag { value: string; label: string; count: number }
function aggTags(items: MsAggItem[] | undefined, labeler: (v: string) => string): AggTag[] {
  return (items ?? []).map((x) => ({ value: x.value, label: labeler(x.value), count: x.count }))
}

/** 领域分组图标与配色（对齐官网按领域着色的小图标） */
const DOMAIN_STYLE: Record<string, { d: string; color: string }> = {
  '多模态': { d: 'M8.5 14a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9z|m15.5 14a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9z', color: '#8b5cf6' },
  '自然语言处理': { d: 'M4 6h16|M4 6v0|M8 6c0 6-1.5 10-4 12|m8 12c0 4 2 7 4 8|M13 20l4-9 4 9|m14.5 16h5', color: '#f97316' },
  '语音': { d: 'M11 5 6 9H3v6h3l5 4V5z|m15.5 8.5a5 5 0 0 1 0 7|m18.5 6a9 9 0 0 1 0 12', color: '#0ea5e9' },
  '计算机视觉': { d: 'M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z|m12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', color: '#10b981' },
  '基础模型应用': { d: 'M12 3 3 8l9 5 9-5-9-5z|m3 13l9 5 9-5|m3 18l9 5 9-5', color: '#f59e0b' },
  '科学计算': { d: 'M9 3h6|m10 3v6l-6.2 9.2A2 2 0 0 0 5.6 21h12.8a2 2 0 0 0 1.8-2.8L14 9V3|m7.5 14h9', color: '#ec4899' }
}
const DOMAIN_FALLBACK = { d: 'M12 3v18|m3 12h18', color: '#6366f1' }
function domainStyle(groupZh?: string) {
  return DOMAIN_STYLE[groupZh ?? ''] ?? DOMAIN_FALLBACK
}

/** 任务 tab：热门任务 + 按领域分组（可折叠），支持快速搜索过滤 */
const HOT_TASKS = ['text-generation', 'text-to-image', 'text-to-video', 'image-text-to-text', 'text-to-speech', 'any-to-any']
function matchQuery(tag: { label?: string; zh?: string; en?: string; q?: string; value?: string }): boolean {
  const q = panelQuery.value.trim().toLowerCase()
  if (!q) return true
  return [tag.label, tag.zh, tag.en, tag.q, tag.value]
    .some((s) => s && s.toLowerCase().includes(q))
}
const hotTaskTags = computed(() =>
  taskTags.value.filter((x) => HOT_TASKS.includes(x.q) || x.hot).filter(matchQuery)
)
const taskGroups = computed(() => {
  const map = new Map<string, MsFacetTag[]>()
  for (const tg of taskTags.value) {
    if (HOT_TASKS.includes(tg.q) || tg.hot) continue
    if (!matchQuery(tg)) continue
    const title = zhMode.value ? (tg.groupZh ?? '') : (tg.groupEn ?? tg.groupZh ?? '')
    if (!map.has(title)) map.set(title, [])
    map.get(title)!.push(tg)
  }
  return [...map.entries()].map(([title, tags]) => ({ title, tags }))
})
/** 折叠的领域分组（默认全部展开） */
const collapsedGroups = ref<Set<string>>(new Set())
function toggleGroup(title: string) {
  const next = new Set(collapsedGroups.value)
  if (next.has(title)) next.delete(title)
  else next.add(title)
  collapsedGroups.value = next
}

/** 框架 tab：搜索聚合 libraries */
const frameworkTags = computed(() =>
  aggTags(aggs.value?.libraries, libLabel).filter(matchQuery)
)
/** 其他 tab：开源协议 / 结构 / 语种 / 标签 四个聚合分组 */
const otherGroups = computed(() => [
  { title: t('models.groupLicense'), cat: 'license' as MsFilterCategory, tags: aggTags(aggs.value?.license, licenseLabel) },
  { title: t('models.groupStructure'), cat: 'model_type' as MsFilterCategory, tags: aggTags(aggs.value?.modelType, (v) => v) },
  { title: t('models.groupLanguage'), cat: 'languages' as MsFilterCategory, tags: aggTags(aggs.value?.language, langLabel) },
  { title: t('models.groupTags'), cat: 'tags' as MsFilterCategory, tags: aggTags(aggs.value?.tags, (v) => v) }
].map((g) => ({ ...g, tags: g.tags.filter(matchQuery) })).filter((g) => g.tags.length))

/* ---- 组织 tab：官网同款 dolphin/organizations 分页（头像 + 已发布模型数） ---- */
const ORG_PAGE_SIZE = 24
const orgPage = ref(1)
const orgTotal = ref(0)
const orgList = ref<MsOrgItem[]>([])
const orgLoading = ref(false)
const orgPages = computed(() => Math.max(1, Math.ceil(orgTotal.value / ORG_PAGE_SIZE)))
let orgReqId = 0

async function loadOrgs(p = 1) {
  const myId = ++orgReqId
  orgLoading.value = true
  try {
    const r = await api.msOrgs({ page: p, pageSize: ORG_PAGE_SIZE, keyword: panelQuery.value.trim() })
    if (myId !== orgReqId) return
    orgPage.value = r.page
    orgTotal.value = r.total
    orgList.value = r.orgs
  } catch (e) {
    if (myId === orgReqId) message.error(t('models.facetsFailed', { msg: (e as Error)?.message ?? String(e) }))
  } finally {
    if (myId === orgReqId) orgLoading.value = false
  }
}

function clickTab(key: FilterTab) {
  activeTab.value = key
  panelQuery.value = ''
  // 组织 tab 懒加载：首次切入时拉取第一页
  if (key === 'org' && !orgList.value.length) void loadOrgs(1)
}

/** 快速搜索：组织 tab 走接口检索（防抖），其余 tab 前端过滤 */
let orgQueryTimer: ReturnType<typeof setTimeout> | null = null
watch(panelQuery, () => {
  if (activeTab.value !== 'org') return
  if (orgQueryTimer) clearTimeout(orgQueryTimer)
  orgQueryTimer = setTimeout(() => void loadOrgs(1), 350)
})

/* ---- 已选筛选 chips（搜索框下方，可单独删除） ---- */
function chipLabel(cat: MsFilterCategory, value: string): string {
  if (cat === 'tasks') {
    const hit = taskTags.value.find((x) => x.q === value)
    if (hit) return tagLabel(hit)
  }
  if (cat === 'libraries') return libLabel(value)
  if (cat === 'license') return licenseLabel(value)
  if (cat === 'languages') return langLabel(value)
  if (cat === 'organizations') {
    const hit = orgList.value.find((o) => o.name === value)
    if (hit) return hit.fullName
  }
  return value
}
const pickedChips = computed(() => {
  const out: { cat: MsFilterCategory; value: string; label: string }[] = []
  for (const [cat, values] of criteria.value) {
    for (const v of values) out.push({ cat, value: v, label: chipLabel(cat, v) })
  }
  return out
})

/* ---------------- 搜索 ---------------- */
const pages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)))

// SWR：进入页面先用上次缓存结果秒出，后台再刷新；并防竞态
const LAST_KEY = 'fd_ms_last_search'
let reqId = 0

function loadLastSearch() {
  try {
    const raw = localStorage.getItem(LAST_KEY)
    if (!raw) return null
    const last = JSON.parse(raw)
    if (last && Array.isArray(last.result?.models)) return last
  } catch { /* ignore */ }
  return null
}

function saveLastSearch() {
  try {
    localStorage.setItem(LAST_KEY, JSON.stringify({
      keyword: appliedKeyword.value, sort: sort.value, page: page.value,
      criteria: buildCriteria(),
      result: { total: total.value, page: page.value, pageSize, models: models.value }
    }))
  } catch { /* 配额/隐私模式忽略 */ }
}

async function search(p = 1) {
  appliedKeyword.value = keyword.value.trim()
  page.value = p
  const myId = ++reqId
  loading.value = true
  try {
    const r = await api.msSearch({
      keyword: appliedKeyword.value,
      page: p,
      pageSize,
      sort: sort.value,
      criteria: buildCriteria()
    })
    if (myId !== reqId) return // 已被新请求覆盖，丢弃过期响应
    models.value = r.models
    total.value = r.total
    if (r.aggregations) aggs.value = r.aggregations
    saveLastSearch()
  } catch (e) {
    if (myId !== reqId) return
    models.value = []
    total.value = 0
    message.error(t('models.searchFailed', { msg: (e as Error)?.message ?? String(e) }))
  } finally {
    if (myId === reqId) loading.value = false
  }
}

function changeSort(v: MsSortKey) {
  sort.value = v
  void search(1)
}

/* ---------------- 展示辅助 ---------------- */

/** 官网同款计数缩写：17.1k / 7.6m */
function fmtCount(n: number): string {
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'm'
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k'
  return String(n)
}

/** 官网同款日期格式 2026.09.10 */
function dateOnly(s: string): string {
  return s ? s.slice(0, 10).replace(/-/g, '.') : ''
}

/** 30 天内更新视为 NEW */
function isNew(s: string): boolean {
  const ts = Date.parse(s)
  if (Number.isNaN(ts)) return false
  return Date.now() - ts < 30 * 24 * 3600 * 1000
}

/** 任务中文名 → 所属领域（取标签库分组，用于卡片图标着色） */
const taskDomainMap = computed(() => {
  const map = new Map<string, string>()
  for (const x of taskTags.value) if (x.zh) map.set(x.zh, x.groupZh ?? '')
  return map
})
function taskStyle(zh: string) {
  return domainStyle(taskDomainMap.value.get(zh))
}

/* ---------------- 详情抽屉：文件树勾选 ---------------- */

const drawerShow = ref(false)
const current = ref<MsModelSummary | null>(null)
const filesLoading = ref(false)
const repo = ref<MsRepoInfo | null>(null)
/** 勾选的文件路径集合（默认全选） */
const selected = ref<Set<string>>(new Set())
/** 展开的目录 */
const expanded = ref<Set<string>>(new Set())
const saveDir = ref('')

async function openDrawer(model: MsModelSummary) {
  current.value = model
  drawerShow.value = true
  filesLoading.value = true
  repo.value = null
  selected.value = new Set()
  expanded.value = new Set()
  // 主目录：优先用上次记忆，否则默认下载目录
  const st = await api.getSettings()
  saveDir.value = st.modelscope?.saveDir || st.storage.defaultDir
  try {
    const info = await api.msFiles(model.namespace, model.name)
    repo.value = info
    // 默认全选所有文件；根级目录默认展开一层
    const allFiles: string[] = []
    const walk = (nodes: MsFileNode[], depth: number) => {
      for (const n of nodes) {
        if (n.type === 'dir') {
          if (depth === 0) expanded.value.add(n.path)
          walk(n.children ?? [], depth + 1)
        } else {
          allFiles.push(n.path)
        }
      }
    }
    walk(info.files, 0)
    selected.value = new Set(allFiles)
  } catch (e) {
    message.error(t('models.loadFilesFailed', { msg: (e as Error)?.message ?? String(e) }))
    drawerShow.value = false
  } finally {
    filesLoading.value = false
  }
}

/** 收集某目录下全部文件路径 */
function collectFiles(node: MsFileNode, out: string[] = []): string[] {
  if (node.type === 'file') out.push(node.path)
  else for (const c of node.children ?? []) collectFiles(c, out)
  return out
}

const allFilePaths = computed(() => {
  const out: string[] = []
  if (repo.value) for (const n of repo.value.files) collectFiles(n, out)
  return out
})

/** 计算每个节点的勾选状态（含目录三态） */
const stateMap = computed(() => {
  const map = new Map<string, CheckState>()
  if (!repo.value) return map
  const walk = (nodes: MsFileNode[]): [number, number] => {
    // 返回 [选中文件数, 总文件数]
    let on = 0
    let totalN = 0
    for (const n of nodes) {
      if (n.type === 'file') {
        const isOn = selected.value.has(n.path)
        map.set(n.path, isOn ? 'on' : 'off')
        on += isOn ? 1 : 0
        totalN++
      } else {
        const [con, ctotal] = walk(n.children ?? [])
        map.set(n.path, con === 0 ? 'off' : con === ctotal ? 'on' : 'part')
        on += con
        totalN += ctotal
      }
    }
    return [on, totalN]
  }
  walk(repo.value.files)
  return map
})

function toggleCheck(node: MsFileNode, checked: boolean) {
  const paths = node.type === 'file' ? [node.path] : collectFiles(node)
  for (const p of paths) {
    if (checked) selected.value.add(p)
    else selected.value.delete(p)
  }
  // 触发 Set 响应式更新
  selected.value = new Set(selected.value)
}

function toggleExpand(path: string) {
  if (expanded.value.has(path)) expanded.value.delete(path)
  else expanded.value.add(path)
  expanded.value = new Set(expanded.value)
}

function selectAll() {
  selected.value = new Set(allFilePaths.value)
}
function unselectAll() {
  selected.value = new Set()
}

const selectedCount = computed(() => selected.value.size)
const selectedSize = computed(() => {
  if (!repo.value) return 0
  // 依据文件路径映射大小
  let sum = 0
  const walk = (nodes: MsFileNode[]) => {
    for (const n of nodes) {
      if (n.type === 'file') {
        if (selected.value.has(n.path)) sum += n.size
      } else walk(n.children ?? [])
    }
  }
  walk(repo.value.files)
  return sum
})

const selectedPaths = computed(() => [...selected.value])

/* ---------------- 保存目录与下载 ---------------- */

async function pickSaveDir() {
  const dir = await api.pickDir(saveDir.value)
  if (dir) {
    saveDir.value = dir
    // 记住本次主目录，下次打开默认填入
    void settingsStore.update({ modelscope: { saveDir: dir } })
  }
}

const downloading = ref(false)

async function downloadSelected() {
  if (!current.value || !selected.value.size || !saveDir.value) return
  downloading.value = true
  try {
    const r = await api.msDownload({
      namespace: current.value.namespace,
      name: current.value.name,
      paths: selectedPaths.value,
      saveDir: saveDir.value
    })
    if (r.skipped.length) message.warning(t('models.downloadPartial', { n: r.ids.length, skip: r.skipped.length }))
    else message.success(t('models.downloadOk', { n: r.ids.length }))
    drawerShow.value = false
  } catch (e) {
    message.error(t('models.searchFailed', { msg: (e as Error)?.message ?? String(e) }))
  } finally {
    downloading.value = false
  }
}

function openOnSite() {
  if (current.value) {
    void api.openExternal(`https://www.modelscope.cn/models/${current.value.namespace}/${current.value.name}`)
  }
}

onMounted(() => {
  // 任务标签走 /api/v1/tasks 公开接口；其余面板由搜索响应聚合驱动
  loadingFacets.value = true
  api.msFacets()
    .then((f) => { taskTags.value = f.tasks })
    .catch((e) => message.error(t('models.facetsFailed', { msg: (e as Error)?.message ?? String(e) })))
    .finally(() => { loadingFacets.value = false })
  // SWR：先用上次搜索结果秒出，再后台刷新
  const last = loadLastSearch()
  if (last) {
    keyword.value = last.keyword ?? ''
    sort.value = (last.sort ?? 'default') as MsSortKey
    page.value = last.page ?? 1
    models.value = last.result.models
    total.value = last.result.total
    if (Array.isArray(last.criteria)) {
      const m = new Map<MsFilterCategory, Set<string>>()
      for (const c of last.criteria as MsCriterion[]) m.set(c.category, new Set(c.values))
      criteria.value = m
    }
  }
  // 后台刷新（若已有主进程预热缓存则很快）
  void search(1)
})
</script>

<template>
  <div class="models-view">
    <!-- 顶部：标题 + 大搜索框（还原魔搭模型库头部） -->
    <div class="ms-header">
      <div class="ms-title">
        <FdIcon :d="ICONS.model" :size="22" />
        <span>{{ t('models.title') }}</span>
      </div>
      <div class="ms-search-wrap">
        <n-input
          v-model:value="keyword"
          round
          clearable
          :placeholder="total > 0 ? t('models.searchPlaceholderN', { n: total.toLocaleString() }) : t('models.searchPlaceholder')"
          @keyup.enter="search(1)"
          @clear="search(1)"
        >
          <template #prefix>
            <FdIcon :d="ICONS.search" :size="16" />
          </template>
        </n-input>
      </div>
    </div>

    <div class="ms-body">
      <!-- 左侧筛选栏：任务/框架/其他/组织 四个横向 tab（带图标），标签可跨分类多选 -->
      <aside class="ms-aside">
        <div class="aside-tabs">
          <button
            v-for="tab in (['task', 'framework', 'other', 'org'] as FilterTab[])"
            :key="tab"
            class="aside-tab"
            :class="{ active: activeTab === tab }"
            @click="clickTab(tab)"
          >
            <FdIcon :d="TAB_ICONS[tab]" :size="13" />
            <span>{{ t(`models.tab${tab === 'task' ? 'Task' : tab === 'framework' ? 'Framework' : tab === 'other' ? 'Other' : 'Organization'}`) }}</span>
          </button>
        </div>
        <n-input
          v-model:value="panelQuery"
          size="small"
          round
          :placeholder="t('models.quickSearch')"
          class="aside-quick"
        >
          <template #prefix>
            <FdIcon :d="ICONS.search" :size="13" />
          </template>
        </n-input>

        <div class="aside-scroll">
          <!-- 任务：热门任务 + 领域分组（可折叠） -->
          <template v-if="activeTab === 'task'">
            <div v-if="loadingFacets" class="aside-hint">{{ t('models.loading') }}</div>
            <template v-else>
              <template v-if="hotTaskTags.length">
                <div class="aside-sub aside-sub-strong">{{ t('models.hotTasks') }}</div>
                <div class="aside-tags">
                  <button
                    v-for="tag in hotTaskTags"
                    :key="tag.q"
                    class="aside-tag"
                    :class="{ on: hasValue('tasks', tag.q) }"
                    @click="toggleValue('tasks', tag.q)"
                  >
                    <FdIcon :d="domainStyle(tag.groupZh).d" :size="12" :style="{ color: hasValue('tasks', tag.q) ? '#fff' : domainStyle(tag.groupZh).color }" />
                    {{ tagLabel(tag) }}
                  </button>
                </div>
              </template>
              <template v-for="g in taskGroups" :key="g.title">
                <div class="aside-sub aside-group" @click="toggleGroup(g.title)">
                  <span>{{ g.title }}</span>
                  <FdIcon class="group-chevron" :class="{ open: !collapsedGroups.has(g.title) }" :d="ICONS.chevron" :size="13" />
                </div>
                <div v-show="!collapsedGroups.has(g.title)" class="aside-tags">
                  <button
                    v-for="tag in g.tags"
                    :key="tag.q"
                    class="aside-tag"
                    :class="{ on: hasValue('tasks', tag.q) }"
                    @click="toggleValue('tasks', tag.q)"
                  >
                    <FdIcon :d="domainStyle(tag.groupZh).d" :size="12" :style="{ color: hasValue('tasks', tag.q) ? '#fff' : domainStyle(tag.groupZh).color }" />
                    {{ tagLabel(tag) }}
                  </button>
                </div>
              </template>
            </template>
          </template>

          <!-- 框架：搜索聚合 libraries -->
          <template v-else-if="activeTab === 'framework'">
            <div v-if="!aggs" class="aside-hint">{{ t('models.loading') }}</div>
            <div v-else-if="!frameworkTags.length" class="aside-hint">{{ t('models.panelEmpty') }}</div>
            <div v-else class="aside-tags">
              <button
                v-for="tag in frameworkTags"
                :key="tag.value"
                class="aside-tag"
                :class="{ on: hasValue('libraries', tag.value) }"
                @click="toggleValue('libraries', tag.value)"
              >
                {{ tag.label }}
                <span class="tag-count">{{ tag.count }}</span>
              </button>
            </div>
          </template>

          <!-- 其他：开源协议 / 结构 / 语种 / 标签 -->
          <template v-else-if="activeTab === 'other'">
            <div v-if="!aggs" class="aside-hint">{{ t('models.loading') }}</div>
            <div v-else-if="!otherGroups.length" class="aside-hint">{{ t('models.panelEmpty') }}</div>
            <template v-for="g in otherGroups" :key="g.title">
              <div class="aside-sub aside-group" @click="toggleGroup(g.title)">
                <span>{{ g.title }}</span>
                <FdIcon class="group-chevron" :class="{ open: !collapsedGroups.has(g.title) }" :d="ICONS.chevron" :size="13" />
              </div>
              <div v-show="!collapsedGroups.has(g.title)" class="aside-tags">
                <button
                  v-for="tag in g.tags"
                  :key="tag.value"
                  class="aside-tag"
                  :class="{ on: hasValue(g.cat, tag.value) }"
                  @click="toggleValue(g.cat, tag.value)"
                >
                  {{ tag.label }}
                  <span class="tag-count">{{ tag.count }}</span>
                </button>
              </div>
            </template>
          </template>

          <!-- 组织：头像 + 已发布模型数，点击筛选 -->
          <template v-else>
            <div v-if="orgLoading && !orgList.length" class="aside-hint">{{ t('models.loading') }}</div>
            <div v-else class="org-list">
              <button
                v-for="o in orgList"
                :key="o.name"
                class="org-item"
                :class="{ on: hasValue('organizations', o.name) }"
                @click="toggleValue('organizations', o.name)"
              >
                <img v-if="o.avatar" class="org-avatar" :src="o.avatar" loading="lazy" alt="" />
                <span v-else class="org-avatar org-avatar-fallback">{{ o.fullName.charAt(0) }}</span>
                <span class="org-info">
                  <span class="org-name">{{ o.fullName }}</span>
                  <span class="org-cnt">{{ t('models.orgModelCnt', { n: o.modelCnt }) }}</span>
                </span>
              </button>
            </div>
            <div v-if="orgPages > 1" class="org-pager">
              <button :disabled="orgPage <= 1 || orgLoading" @click="loadOrgs(orgPage - 1)">‹</button>
              <span class="org-page-info">{{ orgPage }} / {{ orgPages }}</span>
              <button :disabled="orgPage >= orgPages || orgLoading" @click="loadOrgs(orgPage + 1)">›</button>
            </div>
          </template>
        </div>
      </aside>

      <!-- 右侧：排序 + 结果统计 + 模型卡片网格 -->
      <main class="ms-main">
        <div class="ms-toolbar">
          <n-select
            class="sort-select"
            :value="sort"
            :options="sortOptions"
            size="small"
            @update:value="changeSort"
          />
          <span class="found-total">{{ t('models.foundResults', { n: total.toLocaleString() }) }}</span>
          <div class="pager">
            <n-pagination
              :page="page"
              :item-count="total"
              :page-size="pageSize"
              size="small"
              :page-count="pages"
              @update:page="(p: number) => search(p)"
            />
          </div>
        </div>

        <!-- 已选筛选条件 chips（对齐官网"共找到 N 个结果 | 标签 清空"） -->
        <div v-if="pickedChips.length" class="picked-row">
          <span v-for="pt in pickedChips" :key="`${pt.cat}:${pt.value}`" class="picked-tag">
            {{ pt.label }}
            <i class="picked-x" @click.stop="toggleValue(pt.cat, pt.value)">×</i>
          </span>
          <button class="picked-clear" @click="clearFilters">{{ t('models.clear') }}</button>
        </div>

        <div v-if="loading" class="ms-loading">
          <n-spin size="medium" />
          <span>{{ t('models.loading') }}</span>
        </div>

        <n-empty v-else-if="!models.length" :description="t('models.empty')" class="ms-empty">
          <template #extra>
            <span class="empty-hint">{{ t('models.emptyHint') }}</span>
          </template>
        </n-empty>

        <div v-else class="card-grid">
          <div v-for="m in models" :key="m.id" class="model-card" @click="openDrawer(m)">
            <div class="card-head">
              <span class="card-name" :title="m.id">{{ m.displayName }}</span>
              <span v-if="isNew(m.updatedAt)" class="badge-new">NEW</span>
            </div>
            <div class="card-tags">
              <span v-if="m.tasks[0]" class="task-tag" :style="{ color: taskStyle(m.tasks[0]).color }">
                <FdIcon :d="taskStyle(m.tasks[0]).d" :size="12" />
                {{ m.tasks[0] }}
              </span>
              <span v-if="m.paramLabel" class="chip chip-param">
                <FdIcon :d="ICONS.model" :size="11" />
                {{ m.paramLabel }}
              </span>
              <template v-if="m.libraries.length">
                <span class="chip">{{ m.libraries[0] }}</span>
                <span v-if="m.libraries.length > 1" class="chip">{{ t('models.moreFrameworks', { n: m.libraries.length }) }}</span>
              </template>
              <span v-if="m.license" class="chip">{{ m.license }}</span>
              <span v-if="m.modelTypes[0]" class="chip">{{ m.modelTypes[0] }}</span>
            </div>
            <div class="card-meta">
              <span class="meta-org" :title="m.organization">
                <img v-if="m.avatar" class="meta-avatar" :src="m.avatar" loading="lazy" alt="" />
                {{ m.organization }}
              </span>
              <span class="meta-date">
                <FdIcon :d="ICONS.clock" :size="12" />
                {{ dateOnly(m.updatedAt) }}
              </span>
              <span class="meta-num" :title="t('models.downloads')">
                <FdIcon :d="ICONS.download" :size="12" />
                {{ fmtCount(m.downloads) }}
              </span>
              <span class="meta-num" :title="t('models.likes')">
                <FdIcon :d="ICONS.star" :size="12" />
                {{ fmtCount(m.likes) }}
              </span>
            </div>
          </div>
        </div>
      </main>
    </div>

    <!-- 模型详情抽屉：文件树勾选下载 -->
    <n-drawer v-model:show="drawerShow" :width="640" placement="right">
      <n-drawer-content :title="current ? current.id : t('models.detailTitle')" closable>
        <div v-if="current" class="model-meta-row">
          <span>↓ {{ fmtCount(current.downloads) }} {{ t('models.downloads') }}</span>
          <span>♡ {{ fmtCount(current.likes) }} {{ t('models.likes') }}</span>
          <span v-if="dateOnly(current.updatedAt)">{{ t('models.updated') }} {{ dateOnly(current.updatedAt) }}</span>
          <n-button class="meta-site-btn" size="tiny" quaternary @click="openOnSite">
            {{ t('models.openOnSite') }}
          </n-button>
        </div>
        <div v-if="current?.description" class="model-desc">{{ current.description }}</div>

        <n-spin v-if="filesLoading" size="medium" class="files-spin" />

        <template v-else-if="repo">
          <div class="files-toolbar">
            <div class="files-actions">
              <n-checkbox
                size="small"
                :checked="selectedCount === allFilePaths.length && allFilePaths.length > 0"
                :indeterminate="selectedCount > 0 && selectedCount < allFilePaths.length"
                @update:checked="(v: boolean) => (v ? selectAll() : unselectAll())"
              >
                {{ t('models.selectAll') }}
              </n-checkbox>
            </div>
            <span class="files-summary">{{ t('models.selectedSummary', { count: selectedCount, size: formatBytes(selectedSize) }) }}</span>
          </div>

          <div class="files-tree">
            <MsFileRow
              v-for="node in repo.files"
              :key="node.path"
              :node="node"
              :depth="0"
              :expanded="expanded"
              :states="stateMap"
              @toggle-check="toggleCheck"
              @toggle-expand="toggleExpand"
            />
          </div>
        </template>

        <template #footer>
          <div class="drawer-footer">
            <div class="dir-row">
              <span class="dir-label">{{ t('models.saveDir') }}</span>
              <n-input v-model:value="saveDir" size="small" readonly placeholder="..." />
              <n-button size="small" @click="pickSaveDir">{{ t('models.pickDir') }}</n-button>
            </div>
            <div class="dir-hint">
              {{ t('models.dirHint', { model: current ? `${current.namespace}_${current.name}` : '' }) }}
            </div>
            <n-button
              type="primary"
              block
              :disabled="!selectedCount || !saveDir"
              :loading="downloading"
              @click="downloadSelected"
            >
              {{ t('models.downloadSelected', { n: selectedCount }) }}
            </n-button>
          </div>
        </template>
      </n-drawer-content>
    </n-drawer>
  </div>
</template>

<style scoped>
.models-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
/* 头部 */
.ms-header {
  padding: 18px 24px 12px;
  display: flex;
  align-items: center;
  gap: 20px;
  flex-shrink: 0;
}
.ms-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 18px;
  font-weight: 700;
  color: var(--fd-text);
  white-space: nowrap;
}
.ms-search-wrap {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 12px;
  max-width: 640px;
}
/* 主体两栏 */
.ms-body {
  flex: 1;
  display: flex;
  min-height: 0;
}
.ms-aside {
  width: 236px;
  flex-shrink: 0;
  padding: 4px 12px 16px 24px;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
/* 筛选 tab（任务/框架/其他/组织，带图标），对齐官网底部蓝线样式 */
.aside-tabs {
  display: flex;
  border-bottom: 1px solid var(--fd-border);
  margin-bottom: 10px;
  flex-shrink: 0;
}
.aside-tab {
  position: relative;
  flex: 1 1 0;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--fd-text-2);
  font-size: 12px;
  padding: 7px 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  cursor: pointer;
  transition: color 0.15s;
  white-space: nowrap;
}
.aside-tab:hover {
  color: var(--fd-text);
}
.aside-tab.active {
  color: var(--fd-primary);
  font-weight: 600;
}
.aside-tab.active::after {
  content: '';
  position: absolute;
  left: 18%;
  right: 18%;
  bottom: -1px;
  height: 2px;
  border-radius: 1px;
  background: var(--fd-primary);
}
.aside-quick {
  margin-bottom: 8px;
  flex-shrink: 0;
}
.aside-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-right: 2px;
}
.aside-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 4px;
}
.aside-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 1px solid var(--fd-border);
  background: var(--fd-surface);
  color: var(--fd-text-2);
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.15s;
}
.aside-tag:hover {
  border-color: var(--fd-primary);
  color: var(--fd-primary);
}
.aside-tag.on {
  background: var(--fd-primary);
  border-color: var(--fd-primary);
  color: #fff;
  font-weight: 600;
}
.tag-count {
  font-size: 10px;
  opacity: 0.65;
}
/* 分组标题（可折叠） */
.aside-sub {
  margin: 8px 0 6px;
  font-size: 11px;
  font-weight: 600;
  color: var(--fd-text-3);
}
.aside-sub-strong {
  color: var(--fd-text-2);
  font-size: 12px;
}
.aside-sub:not(:first-child) {
  border-top: 1px dashed var(--fd-border);
  padding-top: 8px;
}
.aside-group {
  display: flex;
  align-items: center;
  justify-content: space-between;
  cursor: pointer;
  user-select: none;
}
.aside-group:hover {
  color: var(--fd-primary);
}
.group-chevron {
  transition: transform 0.18s ease;
  transform: rotate(180deg);
}
.group-chevron.open {
  transform: rotate(0deg);
}
/* 组织列表 */
.org-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.org-item {
  display: flex;
  align-items: center;
  gap: 8px;
  border: 1px solid transparent;
  background: transparent;
  border-radius: 8px;
  padding: 6px 8px;
  cursor: pointer;
  text-align: left;
  transition: all 0.15s;
}
.org-item:hover {
  background: var(--fd-hover);
}
.org-item.on {
  background: var(--fd-active);
  border-color: var(--fd-primary);
}
.org-avatar {
  width: 28px;
  height: 28px;
  border-radius: 6px;
  object-fit: cover;
  flex-shrink: 0;
  background: var(--fd-surface-2);
}
.org-avatar-fallback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--fd-text-2);
  font-size: 13px;
  font-weight: 600;
}
.org-info {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.org-name {
  font-size: 12.5px;
  color: var(--fd-text);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.org-item.on .org-name {
  color: var(--fd-primary);
}
.org-cnt {
  font-size: 11px;
  color: var(--fd-text-3);
}
/* 组织翻页 */
.org-pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  margin-top: 10px;
}
.org-pager button {
  width: 24px;
  height: 22px;
  border: 1px solid var(--fd-border);
  background: var(--fd-surface);
  color: var(--fd-text-2);
  border-radius: 6px;
  cursor: pointer;
  font-size: 13px;
  line-height: 1;
}
.org-pager button:hover:not(:disabled) {
  border-color: var(--fd-primary);
  color: var(--fd-primary);
}
.org-pager button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.org-page-info {
  font-size: 11px;
  color: var(--fd-text-3);
}
.aside-hint {
  margin-top: 10px;
  font-size: 11px;
  color: var(--fd-text-3);
  line-height: 1.6;
}
/* 已选筛选 chips */
.picked-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
  flex-shrink: 0;
}
.picked-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px 2px 9px;
  background: var(--fd-primary);
  color: #fff;
  font-size: 12px;
  border-radius: 6px;
  white-space: nowrap;
}
.picked-x {
  font-style: normal;
  cursor: pointer;
  font-size: 13px;
  line-height: 1;
  opacity: 0.75;
  padding: 0 2px;
}
.picked-x:hover {
  opacity: 1;
}
.picked-clear {
  border: none;
  background: transparent;
  color: var(--fd-text-3);
  font-size: 12px;
  cursor: pointer;
  padding: 2px 6px;
}
.picked-clear:hover {
  color: var(--fd-primary);
}
/* 右侧列表 */
.ms-main {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: 4px 24px 24px 12px;
  display: flex;
  flex-direction: column;
}
.ms-toolbar {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 10px;
  flex-shrink: 0;
}
.sort-select {
  width: 130px;
}
.found-total {
  font-size: 12px;
  color: var(--fd-text-3);
  white-space: nowrap;
}
.pager {
  margin-left: auto;
}
.ms-loading {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--fd-text-3);
  font-size: 13px;
}
.ms-empty {
  margin-top: 80px;
}
.empty-hint {
  font-size: 12px;
  color: var(--fd-text-3);
}
/* 模型卡片网格（还原魔搭卡片） */
.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 12px;
}
.model-card {
  background: var(--fd-surface);
  border: 1px solid var(--fd-border);
  border-radius: 10px;
  padding: 14px 16px;
  cursor: pointer;
  transition: box-shadow 0.15s, border-color 0.15s, transform 0.15s;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.model-card:hover {
  border-color: var(--fd-primary);
  box-shadow: 0 4px 16px rgba(79, 124, 255, 0.12);
  transform: translateY(-1px);
}
.card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.card-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--fd-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.badge-new {
  font-size: 10px;
  font-weight: 700;
  color: #fff;
  background: linear-gradient(135deg, #f97316, #ec4899);
  border-radius: 4px;
  padding: 1px 5px;
  flex-shrink: 0;
}
.card-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.task-tag {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}
.chip {
  font-size: 11px;
  color: var(--fd-text-2);
  background: var(--fd-surface-2);
  border: 1px solid var(--fd-border);
  border-radius: 5px;
  padding: 1px 6px;
  white-space: nowrap;
}
.chip-param {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--fd-primary);
  border-color: var(--fd-primary);
  background: transparent;
}
.card-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 12px;
  color: var(--fd-text-3);
  min-width: 0;
}
.meta-org {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.meta-avatar {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  object-fit: cover;
  flex-shrink: 0;
  background: var(--fd-surface-2);
}
.meta-date {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  white-space: nowrap;
}
.meta-num {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--fd-text-2);
  white-space: nowrap;
}
/* 抽屉内部 */
.model-meta-row {
  display: flex;
  align-items: center;
  gap: 16px;
  font-size: 12px;
  color: var(--fd-text-3);
  margin-bottom: 10px;
}
.meta-site-btn {
  margin-left: auto;
}
.files-spin {
  margin: 40px auto;
  display: block;
}
.files-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.files-summary {
  font-size: 12px;
  color: var(--fd-text-2);
}
.files-tree {
  border: 1px solid var(--fd-border);
  border-radius: 8px;
  background: var(--fd-surface-2);
  padding: 6px;
  max-height: calc(100vh - 340px);
  overflow-y: auto;
}
.drawer-footer {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dir-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dir-label {
  font-size: 13px;
  color: var(--fd-text-2);
  white-space: nowrap;
}
.dir-hint {
  font-size: 11px;
  color: var(--fd-text-3);
}
</style>
