<script setup lang="ts">
/**
 * 魔搭社区（ModelScope）模型库页：
 * 搜索 → 模型卡片网格 → 文件树勾选 → 批量下载（复用多线程引擎）。
 * 界面风格尽量还原魔搭官网"模型库"页。
 */
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  NButton, NCheckbox, NDrawer, NDrawerContent, NEmpty, NInput, NSelect, NSpin, NTag, useMessage
} from 'naive-ui'
import FdIcon from '../components/FdIcon.vue'
import MsFileRow from '../components/MsFileRow.vue'
import type { CheckState } from '../types/ui'
import { api } from '../api'
import { useSettingsStore } from '../stores/settings'
import { formatBytes } from '../utils/format'
import type { MsFacetTag, MsFileNode, MsFacets, MsModelSummary, MsRepoInfo, MsSortKey } from '../../electron/shared/types'

const { t, locale } = useI18n()
const message = useMessage()
const settingsStore = useSettingsStore()

/* ---------------- 搜索状态 ---------------- */
const keyword = ref('')
const appliedKeyword = ref('')
const sort = ref<MsSortKey>('default')
const page = ref(1)
const pageSize = 20
const total = ref(0)
const models = ref<MsModelSummary[]>([])
const loading = ref(false)
const searched = ref(false)

const sortOptions = computed(() => [
  { label: t('models.sortDefault'), value: 'default' },
  { label: t('models.sortDownloads'), value: 'downloads' },
  { label: t('models.sortLikes'), value: 'likes' },
  { label: t('models.sortUpdated'), value: 'updated' }
])

/** 筛选栏（对齐官网 任务/框架/其他/组织 四个横向 tab；标签可跨分类多选组合搜索） */
type FilterTab = 'task' | 'framework' | 'other' | 'org'
const activeTab = ref<FilterTab>('task')

/**
 * facets：主进程从魔搭接口拉取。
 * - 任务 / 框架：真实公开接口（/api/v1/tasks、/api/v1/frameworks）
 * - 组织 / 协议 / 语言：官方未提供未登录公开接口，主进程用内置精选兜底；
 *   其中"组织"还会在搜索后由结果动态聚合补充（接口驱动）
 */
const facets = ref<MsFacets | null>(null)
const loadingFacets = ref(false)
const dynamicOrgs = ref<MsFacetTag[]>([])

const tagLabel = (x: MsFacetTag) => (locale.value === 'zh-CN' ? x.zh : x.en)

/** 四个分类分组（横向 tab + 当前标签云） */
const filterGroups = computed(() => [
  { key: 'task' as FilterTab, title: t('models.tabTask'), tags: facets.value?.tasks ?? [] },
  { key: 'framework' as FilterTab, title: t('models.tabFramework'), tags: facets.value?.frameworks ?? [] },
  { key: 'other' as FilterTab, title: t('models.tabOther'), tags: [
    ...(facets.value?.licenses ?? []),
    ...(facets.value?.languages ?? [])
  ] },
  { key: 'org' as FilterTab, title: t('models.tabOrganization'), tags: orgList.value }
])

/** 当前 tab 显示的标签 */
const currentTags = computed(() =>
  filterGroups.value.find((x) => x.key === activeTab.value)?.tags ?? []
)

/** 当前 tab 的标签按组渲染：任务按领域分组（对齐官网），其它分类单组平铺 */
const activeTagGroups = computed(() => {
  const tags = currentTags.value
  if (activeTab.value === 'task') {
    const zhMode = locale.value === 'zh-CN'
    const map = new Map<string, MsFacetTag[]>()
    for (const tg of tags) {
      const title = zhMode ? (tg.groupZh ?? '') : (tg.groupEn ?? tg.groupZh ?? '')
      if (!map.has(title)) map.set(title, [])
      map.get(title)!.push(tg)
    }
    return [...map.entries()].map(([title, ts]) => ({ title, tags: ts }))
  }
  return [{ title: '', tags }]
})

/* ---- 组织：分页拉取（ms:orgs），第一页并入搜索结果动态聚合的组织 ---- */
const ORG_PAGE_SIZE = 24
const orgPage = ref(1)
const orgTotal = ref(0)
const orgList = ref<MsFacetTag[]>([])
const orgLoading = ref(false)
const orgSource = ref<'api' | 'builtin'>('builtin')
const orgPages = computed(() => Math.max(1, Math.ceil(orgTotal.value / ORG_PAGE_SIZE)))

async function loadOrgs(p = 1) {
  orgLoading.value = true
  try {
    const r = await api.msOrgs({ page: p, pageSize: ORG_PAGE_SIZE })
    orgPage.value = r.page
    orgTotal.value = r.total
    orgSource.value = r.source
    // 第一页把搜索结果动态聚合的组织并入展示（接口驱动补充）
    orgList.value = r.page === 1 ? [...r.orgs, ...dynamicOrgs.value] : r.orgs
  } catch (e) {
    message.error(t('models.facetsFailed', { msg: (e as Error)?.message ?? String(e) }))
  } finally {
    orgLoading.value = false
  }
}

function clickTab(key: FilterTab) {
  activeTab.value = key
  // 组织 tab 懒加载：首次切入时拉取第一页
  if (key === 'org' && !orgList.value.length) void loadOrgs(1)
}

/* ---- 已选标签 chips（搜索框后展示，可单独删除） ---- */
const pickedTags = computed(() =>
  [...selectedTags.value].map((q) => {
    for (const g of filterGroups.value) {
      const hit = g.tags.find((x) => x.q === q)
      if (hit) return { q, label: tagLabel(hit) }
    }
    return { q, label: q }
  })
)
/** 删除已选标签（toggle 即移除并触发搜索） */
function removeTag(q: string) {
  toggleTag(q)
}

/** 多选：选中的标签 q 集合（跨分类共存） */
const selectedTags = ref<Set<string>>(new Set())

function toggleTag(q: string) {
  const next = new Set(selectedTags.value)
  if (next.has(q)) next.delete(q)
  else next.add(q)
  selectedTags.value = next
  void search(1) // 实时组合搜索
}

function clearTags() {
  selectedTags.value = new Set()
  void search(1)
}

/** 主搜索框关键词 + 选中标签，组合成空格分隔的查询串 */
function buildQuery(): string {
  const kw = keyword.value.trim()
  const tags = [...selectedTags.value]
  return [kw, ...tags].filter(Boolean).join(' ').trim()
}

async function loadFacets() {
  if (facets.value) return
  loadingFacets.value = true
  try {
    facets.value = await api.msFacets()
  } catch (e) {
    message.error(t('models.facetsFailed', { msg: (e as Error)?.message ?? String(e) }))
  } finally {
    loadingFacets.value = false
  }
}

/** 从搜索结果聚合组织，动态补充到"组织"筛选（接口驱动，非硬编码） */
function aggregateOrgs(list: MsModelSummary[]) {
  const base = new Set((facets.value?.organizations ?? []).map((o) => o.q))
  const out: MsFacetTag[] = []
  for (const m of list) {
    if (m.organization && !base.has(m.organization) && !dynamicOrgs.value.some((d) => d.q === m.organization)) {
      base.add(m.organization)
      out.push({ zh: m.organization, en: m.organization, q: m.organization })
    }
  }
  if (out.length) {
    dynamicOrgs.value = [...dynamicOrgs.value, ...out]
    // 组织列表已加载且在第一页时，同步并入展示
    if (orgPage.value === 1 && orgList.value.length) orgList.value = [...orgList.value, ...out]
  }
}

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
      result: { total: total.value, page: page.value, pageSize, models: models.value }
    }))
  } catch { /* 配额/隐私模式忽略 */ }
}

async function search(p = 1) {
  appliedKeyword.value = buildQuery()
  page.value = p
  const myId = ++reqId
  loading.value = true
  searched.value = true
  try {
    const r = await api.msSearch({
      keyword: appliedKeyword.value,
      page: p,
      pageSize,
      sort: sort.value
    })
    if (myId !== reqId) return // 已被新请求覆盖，丢弃过期响应
    models.value = r.models
    total.value = r.total
    // 下载量/收藏量排序魔搭 API 不支持，前端在当前页内按字段降序近似
    if (sort.value === 'downloads') {
      models.value = [...r.models].sort((a, b) => b.downloads - a.downloads)
    } else if (sort.value === 'likes') {
      models.value = [...r.models].sort((a, b) => b.likes - a.likes)
    }
    // 从结果动态聚合组织，补充"组织"筛选（接口驱动）
    aggregateOrgs(r.models)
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

function fmtCount(n: number): string {
  if (n >= 10000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(n)
}

function dateOnly(s: string): string {
  return s ? s.slice(0, 10) : ''
}

/** 30 天内更新视为 NEW */
function isNew(s: string): boolean {
  const ts = Date.parse(s)
  if (Number.isNaN(ts)) return false
  return Date.now() - ts < 30 * 24 * 3600 * 1000
}

const tagPalette = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316']
function tagColor(tag: string): string {
  let h = 0
  for (const ch of tag) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return tagPalette[h % tagPalette.length]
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

const allFilePaths = computed(() => repo.value ? collectFilesFiles(repo.value.files) : [])
function collectFilesFiles(nodes: MsFileNode[]): string[] {
  const out: string[] = []
  for (const n of nodes) collectFiles(n, out)
  return out
}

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
  // 拉取筛选标签（任务/框架走接口，组织/协议/语言内置精选 + 组织动态聚合）
  void loadFacets()
  // SWR：先用上次搜索结果秒出，再后台刷新（魔搭首次请求 ~6s，缓存命中后仅 ~100ms）
  const last = loadLastSearch()
  if (last) {
    keyword.value = last.keyword ?? ''
    sort.value = (last.sort ?? 'default') as MsSortKey
    page.value = last.page ?? 1
    models.value = last.result.models
    total.value = last.result.total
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
        <FdIcon d="M4 17l5.2-9 3.3 5.6L14.7 11l5.3 6H4z|m9.2 6.8a1.3 1.3 0 1 0 0-.01" :size="22" />
        <span>{{ t('models.title') }}</span>
      </div>
      <div class="ms-search-wrap">
        <n-input
          v-model:value="keyword"
          round
          clearable
          :placeholder="t('models.searchPlaceholder')"
          @keyup.enter="search(1)"
        >
          <template #prefix>
            <FdIcon d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z|m21 21-4.35-4.35" :size="16" />
          </template>
        </n-input>
        <span v-if="total > 0" class="ms-total">{{ t('models.totalModels', { n: total }) }}</span>
      </div>
    </div>

    <div class="ms-body">
      <!-- 左侧筛选栏：任务/框架/其他/组织 四个横向 tab，标签可跨分类多选 -->
      <aside class="ms-aside">
        <div class="aside-block">
          <div class="aside-tabs">
            <button
              v-for="tab in filterGroups"
              :key="tab.key"
              class="aside-tab"
              :class="{ active: activeTab === tab.key }"
              @click="clickTab(tab.key)"
            >
              {{ tab.title }}
            </button>
          </div>
          <div v-if="loadingFacets || (activeTab === 'org' && orgLoading)" class="aside-hint">
            {{ t('models.loading') }}
          </div>
          <template v-else>
            <template v-for="g in activeTagGroups" :key="g.title || 'all'">
              <div v-if="g.title" class="aside-sub">{{ g.title }}</div>
              <div class="aside-tags">
                <button
                  v-for="tag in g.tags"
                  :key="tag.q"
                  class="aside-tag"
                  :class="{ on: selectedTags.has(tag.q) }"
                  @click="toggleTag(tag.q)"
                >
                  {{ tagLabel(tag) }}
                </button>
              </div>
            </template>
          </template>
          <!-- 组织翻页 -->
          <div v-if="activeTab === 'org' && orgPages > 1" class="org-pager">
            <button :disabled="orgPage <= 1 || orgLoading" @click="loadOrgs(orgPage - 1)">‹</button>
            <span class="org-page-info">{{ orgPage }} / {{ orgPages }}</span>
            <button :disabled="orgPage >= orgPages || orgLoading" @click="loadOrgs(orgPage + 1)">›</button>
          </div>
          <button v-if="selectedTags.size" class="aside-clear" @click="clearTags">
            {{ t('models.clearFilter') }} ({{ selectedTags.size }})
          </button>
        </div>
        <div class="aside-hint aside-foot">{{ t('models.searchHint') }}</div>
      </aside>

      <!-- 右侧：排序 + 模型卡片网格 -->
      <main class="ms-main">
        <div class="ms-toolbar">
          <n-select
            class="sort-select"
            :value="sort"
            :options="sortOptions"
            size="small"
            @update:value="changeSort"
          />
          <!-- 已选筛选标签：可单独删除 -->
          <div v-if="pickedTags.length" class="picked-tags">
            <span v-for="pt in pickedTags" :key="pt.q" class="picked-tag">
              {{ pt.label }}
              <i class="picked-x" title="移除" @click.stop="removeTag(pt.q)">×</i>
            </span>
          </div>
          <div class="pager">
            <n-button size="tiny" quaternary :disabled="page <= 1" @click="search(page - 1)">
              {{ t('models.prev') }}
            </n-button>
            <span class="page-info">{{ t('models.pageInfo', { page, pages }) }}</span>
            <n-button size="tiny" quaternary :disabled="page >= pages" @click="search(page + 1)">
              {{ t('models.next') }}
            </n-button>
          </div>
        </div>

        <div v-if="loading" class="ms-loading">
          <n-spin size="medium" />
          <span>{{ t('models.loading') }}</span>
        </div>

        <n-empty
          v-else-if="!models.length"
          :description="t('models.empty')"
          class="ms-empty"
        >
          <template #extra>
            <span class="empty-hint">{{ t('models.emptyHint') }}</span>
          </template>
        </n-empty>

        <div v-else class="card-grid">
          <div v-for="m in models" :key="m.id" class="model-card" @click="openDrawer(m)">
            <div class="card-head">
              <span class="card-name" :title="m.id">{{ m.id }}</span>
              <span v-if="isNew(m.updatedAt)" class="badge-new">NEW</span>
            </div>
            <div class="card-tags">
              <n-tag
                v-for="task in m.tasks.slice(0, 3)"
                :key="task"
                size="small"
                round
                :bordered="false"
                :color="{ color: tagColor(task) + '1a', textColor: tagColor(task) }"
              >
                {{ task }}
              </n-tag>
              <span v-if="m.sizeLabel" class="chip">{{ m.sizeLabel }}</span>
              <span class="chip">Safetensors</span>
              <span v-if="m.license" class="chip">{{ m.license }}</span>
            </div>
            <div v-if="m.description" class="card-desc" :title="m.description">{{ m.description }}</div>
            <div class="card-meta">
              <span class="meta-org" :title="m.organization">{{ m.organization }}</span>
              <span v-if="dateOnly(m.updatedAt)">{{ dateOnly(m.updatedAt) }}</span>
              <span class="meta-num">↓ {{ fmtCount(m.downloads) }}</span>
              <span class="meta-num">♡ {{ fmtCount(m.likes) }}</span>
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
.ms-total {
  font-size: 12px;
  color: var(--fd-text-3);
  white-space: nowrap;
}
/* 主体两栏 */
.ms-body {
  flex: 1;
  display: flex;
  min-height: 0;
}
.ms-aside {
  width: 224px;
  flex-shrink: 0;
  padding: 4px 12px 16px 24px;
  overflow-y: auto;
}
.aside-block {
  background: var(--fd-surface-2);
  border: 1px solid var(--fd-border);
  border-radius: 10px;
  padding: 10px;
}
.aside-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--fd-text-2);
  margin-bottom: 8px;
}
/* 筛选 tab（任务/框架/其他/组织），四等分防止溢出，对齐官网底部蓝线样式 */
.aside-tabs {
  display: flex;
  border-bottom: 1px solid var(--fd-border);
  margin-bottom: 10px;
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
  text-align: center;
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
  left: 25%;
  right: 25%;
  bottom: -1px;
  height: 2px;
  border-radius: 1px;
  background: var(--fd-primary);
}
.aside-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.aside-tag {
  border: 1px solid var(--fd-border);
  background: var(--fd-surface);
  color: var(--fd-text-2);
  font-size: 12px;
  padding: 2px 9px;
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
.aside-clear {
  width: 100%;
  margin: 8px 0 2px;
  padding: 6px;
  border: 1px dashed var(--fd-border);
  background: transparent;
  color: var(--fd-text-3);
  font-size: 12px;
  border-radius: 8px;
  cursor: pointer;
  transition: all 0.15s;
}
.aside-clear:hover {
  color: var(--fd-primary);
  border-color: var(--fd-primary);
}
.aside-foot {
  margin-top: 12px;
}
/* 任务领域分组小标题 */
.aside-sub {
  margin: 8px 0 6px;
  font-size: 11px;
  font-weight: 600;
  color: var(--fd-text-3);
}
.aside-sub:not(:first-child) {
  border-top: 1px dashed var(--fd-border);
  padding-top: 8px;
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
/* 工具栏已选标签 chips */
.picked-tags {
  flex: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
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
.aside-hint {
  margin-top: 10px;
  font-size: 11px;
  color: var(--fd-text-3);
  line-height: 1.6;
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
  justify-content: space-between;
  margin-bottom: 10px;
  flex-shrink: 0;
}
.sort-select {
  width: 140px;
}
.pager {
  display: flex;
  align-items: center;
  gap: 8px;
}
.page-info {
  font-size: 12px;
  color: var(--fd-text-3);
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
/* 模型卡片网格（两列，还原魔搭卡片） */
.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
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
.chip {
  font-size: 11px;
  color: var(--fd-text-2);
  background: var(--fd-surface-2);
  border: 1px solid var(--fd-border);
  border-radius: 5px;
  padding: 1px 6px;
}
.card-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 12px;
  color: var(--fd-text-3);
}
/* 卡片模型介绍：2 行省略 */
.card-desc {
  font-size: 12px;
  line-height: 1.55;
  color: var(--fd-text-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
/* 抽屉模型介绍 */
.model-desc {
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--fd-text-2);
  background: var(--fd-surface-2);
  border: 1px solid var(--fd-border);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 12px;
  white-space: pre-wrap;
  word-break: break-word;
}
.meta-org {
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.meta-num {
  color: var(--fd-text-2);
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
