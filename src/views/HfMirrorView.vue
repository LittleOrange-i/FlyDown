<script setup lang="ts">
/**
 * HF-Mirror（HuggingFace 国内镜像）模型库页：
 * 交互对齐魔搭模型库页（搜索 → 卡片 → 文件树勾选 → 按目录结构批量下载），
 * 数据走 hf-mirror.com（与 huggingface.co 同构的 Hub API），国内直连无需代理。
 * HF 接口不返回搜索总数，分页用 hasMore 探测下一页。
 */
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  NButton, NCheckbox, NConfigProvider, NDrawer, NDrawerContent, NEmpty, NInput, NModal, NPagination, NSelect, NSpin, useMessage, darkTheme
} from 'naive-ui'
import FdIcon from '../components/FdIcon.vue'
import MsFileRow from '../components/MsFileRow.vue'
import type { CheckState } from '../types/ui'
import { api } from '../api'
import { useAppStore } from '../stores/app'
import { useSettingsStore } from '../stores/settings'
import { formatBytes } from '../utils/format'
import { defaultCategoryDir } from '../../electron/shared/constants'
import type { HfModelSummary, HfSortKey, MsFileNode, MsRepoInfo } from '../../electron/shared/types'

const { t } = useI18n()
const message = useMessage()
const settingsStore = useSettingsStore()
const appStore = useAppStore()

/** 抽屉主题：跟随应用明暗，主色改为 HF 品牌琥珀（抽屉被传送出页面，CSS 变量不可达） */
const drawerTheme = computed(() => (appStore.theme === 'dark' ? darkTheme : null))
const drawerOverrides = {
  common: {
    primaryColor: '#f59e0b',
    primaryColorHover: '#fbbf24',
    primaryColorPressed: '#d97706',
    primaryColorSuppl: '#fbbf24'
  }
}

/* ---------------- 搜索状态 ---------------- */
const keyword = ref('')
const appliedKeyword = ref('')
const sort = ref<HfSortKey>('default')
const page = ref(1)
const pageSize = 30
const hasMore = ref(false)
const models = ref<HfModelSummary[]>([])
const loading = ref(false)
/** 顶部大搜索框聚焦态（琥珀描边） */
const searchFocused = ref(false)

/** 主列表滚动容器；滚过一屏后显示"回到顶部"按钮 */
const mainEl = ref<HTMLElement | null>(null)
const showBackTop = ref(false)
function onMainScroll() {
  showBackTop.value = (mainEl.value?.scrollTop ?? 0) > 300
}
function backToTop() {
  mainEl.value?.scrollTo({ top: 0, behavior: 'smooth' })
}

const sortOptions = computed(() => [
  { label: t('hf.sortDefault'), value: 'default' },
  { label: t('hf.sortDownloads'), value: 'downloads' },
  { label: t('hf.sortLikes'), value: 'likes' },
  { label: t('hf.sortUpdated'), value: 'updated' },
  { label: t('hf.sortCreated'), value: 'created' }
])

/** 分页器页数：HF 无总数，有下一页时多给一页让"下一页"可点 */
const pageCount = computed(() => (hasMore.value ? page.value + 1 : page.value))

const ICONS = {
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z|m21 21l-4.35-4.35',
  close: 'M6 6l12 12|M18 6 6 18',
  download: 'M12 4v10|m8 14 4 4 4-4|M5 20h14',
  heart: 'M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z',
  clock: 'M12 7v5l3 3|M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
  model: 'M4 17l5.2-9 3.3 5.6L14.7 11l5.3 6H4z|m9.2 6.8a1.3 1.3 0 1 0 0-.01',
  top: 'M12 19V5|m5 12l7-7 7 7',
  login: 'M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4|M10 17l5-5-5-5|M15 12H3',
  key: 'M14.5 18.5a4.5 4.5 0 1 0-4.47-4.5|M12 4.5 3 13.5l1.4 1.4L5.3 15.3l3.2 3.2 1.4-1.4 1.3 1.3 3.2-3.2 1.4 1.4L19.5 8.5'
}

/** 框架展示名（与主进程 libLabel 对齐的小表） */
const LIB_LABELS: Record<string, string> = {
  transformers: 'Transformers', diffusers: 'Diffusers', 'sentence-transformers': 'sentence-transformers',
  timm: 'Timm', safetensors: 'Safetensors', gguf: 'GGUF', onnx: 'ONNX', pytorch: 'PyTorch',
  tensorflow: 'TensorFlow', jax: 'JAX', mlx: 'MLX', paddlepaddle: 'PaddlePaddle', openvino: 'OpenVINO'
}
function libLabel(v: string): string {
  const k = v.toLowerCase()
  return LIB_LABELS[k] ?? (v.charAt(0).toUpperCase() + v.slice(1))
}
const LICENSE_ACRONYMS = new Set(['mit', 'gpl', 'lgpl', 'agpl', 'afl', 'ecl', 'bsd', 'mpl', 'osl', 'cc', 'by', 'nc', 'nd', 'sa', 'ofl', 'unlicense'])
function licenseLabel(v: string): string {
  return v.split(/[-\s]+/).map((w) => (LICENSE_ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(' ')
}

function clearKeyword() {
  keyword.value = ''
  void search(1)
}

/* ---------------- 搜索 ---------------- */

// SWR：进入页面先用上次缓存结果秒出，后台再刷新；并防竞态
const LAST_KEY = 'fd_hf_last_search'
let reqId = 0

function loadLastSearch() {
  try {
    const raw = localStorage.getItem(LAST_KEY)
    if (!raw) return null
    const last = JSON.parse(raw)
    if (last && Array.isArray(last.models)) return last
  } catch { /* ignore */ }
  return null
}

function saveLastSearch() {
  try {
    localStorage.setItem(LAST_KEY, JSON.stringify({
      keyword: appliedKeyword.value, sort: sort.value, page: page.value,
      hasMore: hasMore.value, models: models.value
    }))
  } catch { /* 配额/隐私模式忽略 */ }
}

async function search(p = 1) {
  appliedKeyword.value = keyword.value.trim()
  page.value = p
  const myId = ++reqId
  loading.value = true
  try {
    const r = await api.hfSearch({
      keyword: appliedKeyword.value,
      page: p,
      pageSize,
      sort: sort.value
    })
    if (myId !== reqId) return // 已被新请求覆盖，丢弃过期响应
    models.value = r.models
    hasMore.value = r.hasMore
    saveLastSearch()
  } catch (e) {
    if (myId !== reqId) return
    models.value = []
    hasMore.value = false
    message.error(t('models.searchFailed', { msg: (e as Error)?.message ?? String(e) }))
  } finally {
    if (myId === reqId) loading.value = false
  }
}

function changeSort(v: HfSortKey) {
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

/** 卡片任务标签展示名：HF pipeline_tag 是英文枚举，做个常用映射 */
const TASK_LABELS: Record<string, string> = {
  'text-generation': '文本生成', 'text-to-image': '文生图', 'text-to-video': '文生视频',
  'image-text-to-text': '图文理解', 'text-to-speech': '语音合成', 'automatic-speech-recognition': '语音识别',
  'image-classification': '图像分类', 'object-detection': '目标检测',
  'feature-extraction': '特征提取', translation: '翻译', summarization: '摘要',
  'question-answering': '问答', 'text-classification': '文本分类', 'text2text-generation': '文本到文本'
}
function taskLabel(v: string): string {
  return TASK_LABELS[v] ?? v
}

/* ---------------- 详情抽屉：文件树勾选 ---------------- */

const drawerShow = ref(false)
const current = ref<HfModelSummary | null>(null)
const filesLoading = ref(false)
const repo = ref<MsRepoInfo | null>(null)
/** 勾选的文件路径集合（默认全选） */
const selected = ref<Set<string>>(new Set())
/** 展开的目录 */
const expanded = ref<Set<string>>(new Set())
const saveDir = ref('')
const hfToken = ref('')
const loggingIn = ref(false)
/** 登录方式选择对话框 */
const loginChoiceShow = ref(false)
/** token 输入对话框 */
const tokenDialogShow = ref(false)
const tokenInput = ref('')

async function checkLoginStatus() {
  const st = await api.getSettings()
  hfToken.value = st.hfmirror?.token?.trim() ?? ''
}

/** 点击登录：先弹出两个选项（已有 token 直接填 / 前往源站获取） */
function openLoginChoice() {
  loginChoiceShow.value = true
}

/** 选项一：直接填写已有 token */
function chooseEnterToken() {
  loginChoiceShow.value = false
  tokenInput.value = hfToken.value
  tokenDialogShow.value = true
}

/** 选项二：前往 HuggingFace 源站获取 token */
async function chooseGetToken() {
  loginChoiceShow.value = false
  loggingIn.value = true
  try {
    await api.hfLogin()
  } catch (e) {
    message.error(t('hf.loginFailed'))
  } finally {
    loggingIn.value = false
  }
}

function saveToken() {
  const val = tokenInput.value.trim()
  if (!val) {
    message.warning(t('hf.tokenRequired'))
    return
  }
  hfToken.value = val
  void settingsStore.update({ hfmirror: { token: val } })
  tokenDialogShow.value = false
  message.success(t('hf.tokenSaved'))
}

function cancelToken() {
  tokenDialogShow.value = false
}

function logout() {
  hfToken.value = ''
  void settingsStore.update({ hfmirror: { token: '' } })
}

async function openDrawer(model: HfModelSummary) {
  current.value = model
  drawerShow.value = true
  filesLoading.value = true
  repo.value = null
  selected.value = new Set()
  expanded.value = new Set()
  // 统一的大模型目录：两个站点共用，未配置时落到「默认目录/大模型」
  const st = await api.getSettings()
  saveDir.value = st.storage.categoryDirs.model || defaultCategoryDir('model', st.storage.defaultDir)
  try {
    const info = await api.hfFiles(model.id)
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

/** 展开全部目录 */
function expandAll() {
  const out = new Set<string>()
  const walk = (nodes: MsFileNode[]) => {
    for (const n of nodes) {
      if (n.type === 'dir') {
        out.add(n.path)
        walk(n.children ?? [])
      }
    }
  }
  if (repo.value) walk(repo.value.files)
  expanded.value = out
}

/** 收起全部目录 */
function collapseAll() {
  expanded.value = new Set()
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
    // 大模型目录两个站点共用，改一次即全局生效
    void settingsStore.update({ storage: { categoryDirs: { model: dir } } })
  }
}

const downloading = ref(false)

async function downloadSelected() {
  if (!current.value || !selected.value.size || !saveDir.value) return
  downloading.value = true
  try {
    const r = await api.hfDownload({
      repoId: current.value.id,
      paths: selectedPaths.value,
      saveDir: saveDir.value
    })
    if (r.skipped.length) message.warning(t('models.downloadPartial', { n: r.ids.length, skip: r.skipped.length }))
    else message.success(t('models.downloadOk', { n: r.ids.length }))
    drawerShow.value = false
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e)
    if (msg.includes('Token') || msg.includes('登录') || msg.includes('token')) {
      message.error(t('hf.authRequired', { msg }))
    } else {
      message.error(t('models.searchFailed', { msg }))
    }
  } finally {
    downloading.value = false
  }
}

function openOnSite() {
  if (current.value) {
    void api.openExternal(`https://hf-mirror.com/${current.value.id}`)
  }
}

/** 受限仓库：打开 HuggingFace 源站模型页申请/同意访问（gated: auto 同意即通过） */
function openAccessPage() {
  if (current.value) {
    void api.openExternal(`https://huggingface.co/${current.value.id}`)
  }
}

onMounted(() => {
  // SWR：先用上次搜索结果秒出，再后台刷新
  const last = loadLastSearch()
  if (last) {
    keyword.value = last.keyword ?? ''
    appliedKeyword.value = keyword.value
    sort.value = (last.sort ?? 'default') as HfSortKey
    page.value = last.page ?? 1
    models.value = last.models
    hasMore.value = !!last.hasMore
  }
  // 后台刷新（接口本身很快，无需预热）
  void search(1)
  void checkLoginStatus()
})
</script>

<template>
  <div class="hf-view">
    <!-- 顶部：标题 + 大搜索框 -->
    <div class="hf-header">
      <div class="hf-title">
        <FdIcon :d="ICONS.model" :size="22" />
        <span>{{ t('hf.title') }}</span>
      </div>
      <div class="hf-search-wrap">
        <div class="hf-search" :class="{ focused: searchFocused }">
          <FdIcon class="hf-search-icon" :d="ICONS.search" :size="16" />
          <input
            v-model="keyword"
            class="hf-search-input"
            :placeholder="t('hf.searchPlaceholder')"
            @keyup.enter="search(1)"
            @focus="searchFocused = true"
            @blur="searchFocused = false"
          />
          <button v-if="keyword" class="hf-search-clear" :title="t('models.clear')" @click="clearKeyword">
            <FdIcon :d="ICONS.close" :size="11" />
          </button>
          <button class="hf-search-btn" @click="search(1)">{{ t('hf.search') }}</button>
        </div>
        <button
          class="hf-login-btn"
          :class="{ loggedIn: hfToken }"
          :title="hfToken ? t('hf.loggedIn') : t('hf.notLoggedIn')"
          @click="hfToken ? logout() : openLoginChoice()"
        >
          <FdIcon :d="ICONS.login" :size="14" />
          <span>{{ hfToken ? t('hf.loggedIn') : t('hf.login') }}</span>
        </button>
      </div>
    </div>

    <main ref="mainEl" class="hf-main" @scroll.passive="onMainScroll">
      <!-- 工具条：排序 + 已加载数 + 分页（HF 无总数，按页码翻页） -->
      <div class="hf-toolbar">
        <n-select
          class="sort-select"
          :value="sort"
          :options="sortOptions"
          size="small"
          @update:value="changeSort"
        />
        <span class="found-total">{{ t('hf.loadedCount', { n: (page - 1) * pageSize + models.length }) }}</span>
        <div class="pager">
          <n-pagination
            :page="page"
            :page-count="pageCount"
            :page-size="pageSize"
            size="small"
            @update:page="(p: number) => search(p)"
          />
        </div>
      </div>

      <div v-if="loading" class="hf-loading">
        <n-spin size="medium" />
        <span>{{ t('models.loading') }}</span>
      </div>

      <n-empty v-else-if="!models.length" :description="t('hf.empty')" class="hf-empty">
        <template #extra>
          <span class="empty-hint">{{ t('hf.emptyHint') }}</span>
        </template>
      </n-empty>

      <div v-else class="card-grid">
        <div v-for="m in models" :key="m.id" class="model-card" @click="openDrawer(m)">
          <div class="card-head">
            <span class="card-name" :title="m.id">{{ m.displayName }}</span>
            <span v-if="m.isNew" class="badge-new">NEW</span>
          </div>
          <div class="card-tags">
            <span v-if="m.tasks[0]" class="tag tag-task">{{ taskLabel(m.tasks[0]) }}</span>
            <template v-if="m.libraries.length">
              <span class="tag">{{ m.libraries[0] }}</span>
            </template>
            <span v-if="m.license" class="tag">{{ licenseLabel(m.license) }}</span>
            <span v-if="m.gated" class="tag tag-gated" :title="t('hf.gatedTagHint')">{{ t('hf.gatedTag') }}</span>
          </div>
          <div class="card-meta">
            <span class="meta-org" :title="m.organization">{{ m.organization }}</span>
            <span class="meta-date">
              <FdIcon :d="ICONS.clock" :size="12" />
              {{ dateOnly(m.updatedAt) }}
            </span>
            <span class="meta-num" :title="t('models.downloads')">
              <FdIcon :d="ICONS.download" :size="12" />
              {{ fmtCount(m.downloads) }}
            </span>
            <span class="meta-num" :title="t('models.likes')">
              <FdIcon :d="ICONS.heart" :size="12" />
              {{ fmtCount(m.likes) }}
            </span>
          </div>
        </div>
      </div>
    </main>

    <!-- 回到顶部：滚过一屏后浮现（跟随品牌琥珀） -->
    <button class="back-top" :class="{ show: showBackTop }" :title="t('models.backToTop')" @click="backToTop">
      <FdIcon :d="ICONS.top" :size="16" />
    </button>

    <!-- 模型详情抽屉：文件树勾选下载（局部主题提供者：品牌琥珀，跟随明暗） -->
    <n-config-provider abstract :theme="drawerTheme" :theme-overrides="drawerOverrides">
      <n-drawer v-model:show="drawerShow" :width="640" placement="right">
      <n-drawer-content :title="current ? current.id : t('models.detailTitle')" closable>
        <div v-if="current" class="model-meta-row">
          <span>↓ {{ fmtCount(current.downloads) }} {{ t('models.downloads') }}</span>
          <span>♡ {{ fmtCount(current.likes) }} {{ t('models.likes') }}</span>
          <span v-if="dateOnly(current.updatedAt)">{{ t('models.updated') }} {{ dateOnly(current.updatedAt) }}</span>
          <n-button class="meta-site-btn" size="tiny" quaternary @click="openOnSite">
            {{ t('hf.openOnSite') }}
          </n-button>
        </div>

        <n-spin v-if="filesLoading" size="medium" class="files-spin" />

        <template v-else-if="repo">
          <div v-if="repo.gated" class="gated-banner">
            <div class="gated-text">
              {{ repo.gated === 'manual' ? t('hf.gatedManual') : t('hf.gatedAuto') }}
            </div>
            <n-button size="tiny" type="primary" ghost @click="openAccessPage">
              {{ t('hf.requestAccess') }}
            </n-button>
          </div>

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
            <div class="files-toolbar-right">
              <n-button size="tiny" quaternary @click="expandAll">{{ t('models.expandAll') }}</n-button>
              <n-button size="tiny" quaternary @click="collapseAll">{{ t('models.collapseAll') }}</n-button>
              <span class="files-summary">{{ t('models.selectedSummary', { count: selectedCount, size: formatBytes(selectedSize) }) }}</span>
            </div>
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
              {{ t('models.dirHint', { model: current ? current.id.replace('/', '_') : '' }) }}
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
    </n-config-provider>

    <!-- 登录方式选择对话框 -->
    <n-modal v-model:show="loginChoiceShow" :title="t('hf.loginChoiceTitle')" preset="dialog">
      <div class="login-choice-body">
        <button class="login-choice-item" @click="chooseEnterToken">
          <FdIcon :d="ICONS.key" :size="20" />
          <span class="login-choice-text">
            <strong>{{ t('hf.choiceEnterToken') }}</strong>
            <em>{{ t('hf.choiceEnterTokenHint') }}</em>
          </span>
        </button>
        <button class="login-choice-item" @click="chooseGetToken">
          <FdIcon :d="ICONS.login" :size="20" />
          <span class="login-choice-text">
            <strong>{{ t('hf.choiceGetToken') }}</strong>
            <em>{{ t('hf.choiceGetTokenHint') }}</em>
          </span>
        </button>
      </div>
    </n-modal>

    <!-- Token 输入对话框 -->
    <n-modal v-model:show="tokenDialogShow" :title="t('hf.tokenDialogTitle')" preset="dialog">
      <div class="token-dialog-body">
        <p class="token-tip">{{ t('hf.tokenDialogTip') }}</p>
        <n-input
          v-model:value="tokenInput"
          type="textarea"
          :rows="3"
          :placeholder="t('hf.tokenPlaceholder')"
          @keyup.enter="saveToken"
        />
      </div>
      <template #action>
        <n-button @click="cancelToken">{{ t('common.cancel') }}</n-button>
        <n-button type="primary" @click="saveToken">{{ t('common.save') }}</n-button>
      </template>
    </n-modal>
  </div>
</template>

<style scoped>
/* ============ 页面级设计令牌（对齐 HuggingFace 品牌：琥珀黄） ============ */
.hf-view {
  position: relative;
  --hf-primary: #f59e0b;
  --hf-primary-hover: #fbbf24;
  --hf-primary-soft: #fef3e2;
  --hf-primary-soft-2: rgba(245, 158, 11, 0.14);
  --hf-grad: linear-gradient(90deg, #f59e0b, #ffd21e);
  --hf-new-bg: #00c8a8;
  --hf-new-text: #05382f;
  --hf-ring: rgba(245, 158, 11, 0.2);
  --hf-card-shadow: 0 2px 6px rgba(44, 43, 71, 0.05);
  --hf-card-shadow-hover: 0 8px 24px rgba(44, 43, 71, 0.12);
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.theme-dark .hf-view {
  --hf-primary: #fbbf24;
  --hf-primary-hover: #fcd34d;
  --hf-primary-soft: rgba(251, 191, 36, 0.14);
  --hf-primary-soft-2: rgba(251, 191, 36, 0.2);
  --hf-new-text: #04291f;
  --hf-ring: rgba(251, 191, 36, 0.25);
  --hf-card-shadow: 0 2px 6px rgba(0, 0, 0, 0.2);
  --hf-card-shadow-hover: 0 8px 24px rgba(0, 0, 0, 0.4);
}

/* ============ 头部：标题 + 大搜索框（与魔搭页同款结构） ============ */
.hf-header {
  padding: 18px 24px 14px;
  display: flex;
  align-items: center;
  gap: 20px;
  flex-shrink: 0;
}
.hf-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 18px;
  font-weight: 700;
  color: var(--fd-text);
  white-space: nowrap;
}
.hf-title :deep(svg) {
  color: var(--hf-primary);
}
.hf-search-wrap {
  flex: 1;
  max-width: 680px;
  display: flex;
  gap: 10px;
}
.hf-search {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  height: 38px;
  padding: 0 4px 0 12px;
  gap: 8px;
  background: var(--fd-surface);
  border: 1px solid var(--fd-border);
  border-radius: 10px;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.hf-search.focused {
  border-color: var(--hf-primary);
  box-shadow: 0 0 0 3px var(--hf-ring);
}
.hf-search-icon {
  color: var(--fd-text-3);
  flex-shrink: 0;
}
.hf-search.focused .hf-search-icon {
  color: var(--hf-primary);
}
.hf-search-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  font: inherit;
  font-size: 13px;
  color: var(--fd-text);
  user-select: text;
}
.hf-search-input::placeholder {
  color: var(--fd-text-3);
}
.hf-search-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  border: none;
  border-radius: 50%;
  background: var(--fd-hover);
  color: var(--fd-text-3);
  cursor: pointer;
  transition: all 0.15s;
}
.hf-search-clear:hover {
  background: var(--fd-active);
  color: var(--hf-primary);
}
.hf-search-btn {
  height: 28px;
  padding: 0 16px;
  flex-shrink: 0;
  border: none;
  border-radius: 8px;
  background-image: var(--hf-grad);
  color: #452503;
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
  transition: filter 0.15s;
  white-space: nowrap;
}
.hf-search-btn:hover {
  filter: brightness(1.05);
}
.hf-search-btn:active {
  filter: brightness(0.95);
}

/* ============ 登录按钮 ============ */
.hf-login-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 38px;
  padding: 0 14px;
  flex-shrink: 0;
  border: 1px solid var(--fd-border);
  border-radius: 10px;
  background: var(--fd-surface);
  color: var(--fd-text-2);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s;
  white-space: nowrap;
}
.hf-login-btn:hover {
  border-color: var(--hf-primary);
  color: var(--hf-primary);
}
.hf-login-btn.loggedIn {
  border-color: var(--hf-primary);
  color: var(--hf-primary);
  background: var(--hf-primary-soft);
}

/* ============ 主列表 ============ */
.hf-main {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 24px 24px;
  display: flex;
  flex-direction: column;
}
.hf-toolbar {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 12px;
  flex-shrink: 0;
}
.sort-select {
  width: 140px;
}
.found-total {
  font-size: 12px;
  color: var(--fd-text-3);
  white-space: nowrap;
}
.pager {
  margin-left: auto;
}
.hf-loading {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--fd-text-3);
  font-size: 13px;
}
.hf-empty {
  margin-top: 80px;
}
.empty-hint {
  font-size: 12px;
  color: var(--fd-text-3);
}

/* ============ 模型卡片（与魔搭页同款：白卡 + 柔和阴影 + pill 标签） ============ */
.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(330px, 1fr));
  gap: 14px;
  align-content: start;
}
.model-card {
  background: var(--fd-surface);
  border: 1px solid var(--fd-border);
  border-radius: 10px;
  padding: 16px 18px;
  cursor: pointer;
  box-shadow: var(--hf-card-shadow);
  transition: box-shadow 0.18s, border-color 0.18s, transform 0.18s;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.model-card:hover {
  border-color: var(--hf-primary);
  box-shadow: var(--hf-card-shadow-hover);
  transform: translateY(-2px);
}
.card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.card-name {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--fd-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition: color 0.15s;
}
.model-card:hover .card-name {
  color: var(--hf-primary);
}
.badge-new {
  font-size: 10px;
  font-weight: 700;
  color: var(--hf-new-text);
  background: var(--hf-new-bg);
  border-radius: 4px;
  padding: 1px 6px;
  flex-shrink: 0;
}
.card-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--fd-text-2);
  background: var(--fd-surface-2);
  border-radius: 999px;
  padding: 2px 9px;
  white-space: nowrap;
}
.tag-task {
  color: var(--hf-primary);
  background: var(--hf-primary-soft);
  font-weight: 500;
}
.tag-gated {
  color: #b45309;
  background: rgba(245, 158, 11, 0.16);
  font-weight: 500;
}
.theme-dark .tag-gated {
  color: #fcd34d;
  background: rgba(251, 191, 36, 0.2);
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

/* ============ 抽屉内部 ============ */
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
.gated-banner {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  margin-bottom: 10px;
  border: 1px solid rgba(245, 158, 11, 0.35);
  border-radius: 8px;
  background: var(--hf-primary-soft);
}
.gated-text {
  flex: 1;
  font-size: 12px;
  line-height: 1.6;
  color: var(--fd-text-2);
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
.files-toolbar-right {
  display: flex;
  align-items: center;
  gap: 10px;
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

/* ============ Naive-ui 组件的页面级琥珀覆盖 ============ */
.hf-main :deep(.n-base-selection) {
  --n-border-hover: var(--hf-primary);
  --n-border-active: var(--hf-primary);
  --n-box-shadow-hover: 0 0 0 3px var(--hf-ring);
  --n-box-shadow-active: 0 0 0 3px var(--hf-ring);
  --n-arrow-color-active: var(--hf-primary);
}
.pager :deep(.n-pagination-item--active) {
  --n-item-color-active: var(--hf-primary);
  --n-item-border-active: 1px solid var(--hf-primary);
  --n-item-text-color-active: #452503;
}
.drawer-footer :deep(.n-button--primary-type) {
  background-image: linear-gradient(90deg, #f59e0b, #ffd21e);
  border: none;
}
.drawer-footer :deep(.n-button--primary-type:hover) {
  filter: brightness(1.05);
}
.drawer-footer :deep(.n-button--primary-type.n-button--disabled) {
  background-image: none;
}

/* ============ 回到顶部（滚过一屏浮现） ============ */
.back-top {
  position: absolute;
  right: 28px;
  bottom: 28px;
  width: 38px;
  height: 38px;
  border: none;
  border-radius: 50%;
  background: var(--hf-primary);
  color: #452503;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  box-shadow: 0 4px 14px rgba(44, 43, 71, 0.28);
  opacity: 0;
  pointer-events: none;
  transform: translateY(10px);
  transition: opacity 0.2s, transform 0.2s, background 0.15s;
  z-index: 5;
}
.back-top.show {
  opacity: 1;
  pointer-events: auto;
  transform: none;
}
.back-top:hover {
  background: var(--hf-primary-hover);
}
.back-top:active {
  transform: scale(0.94);
}

/* ============ Token 输入对话框 ============ */
.token-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.token-tip {
  font-size: 13px;
  color: var(--fd-text-2);
  line-height: 1.6;
  margin: 0;
}

/* ============ 登录方式选择对话框 ============ */
.login-choice-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.login-choice-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border: 1px solid var(--fd-border);
  border-radius: 10px;
  background: var(--fd-surface);
  cursor: pointer;
  text-align: left;
  transition: all 0.15s;
}
.login-choice-item:hover {
  border-color: var(--hf-primary);
  background: var(--hf-primary-soft);
  color: var(--hf-primary);
}
.login-choice-item svg {
  color: var(--hf-primary);
  flex-shrink: 0;
}
.login-choice-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.login-choice-text strong {
  font-size: 14px;
  color: var(--fd-text);
}
.login-choice-item:hover .login-choice-text strong {
  color: var(--hf-primary);
}
.login-choice-text em {
  font-size: 12px;
  font-style: normal;
  color: var(--fd-text-3);
}
</style>
