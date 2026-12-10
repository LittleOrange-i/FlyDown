<script setup lang="ts">
/** 左侧分类导航栏 */
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import FdIcon from './FdIcon.vue'
import { useTasksStore } from '../stores/tasks'
import type { CategoryKey } from '../../electron/shared/types'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const tasks = useTasksStore()

interface NavItem {
  key: string
  label: string
  d: string
  count?: number
  to?: string
}

const ICONS = {
  all: 'M4 6h16|M4 12h16|M4 18h10',
  download: 'M12 4v10|m8 14 4 4 4-4|M5 20h14',
  wait: 'M12 7v5l3 3|M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
  check: 'M4 12l5 5L20 7',
  error: 'M12 8v5|M12 16v.01|M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
  model: 'M9 3v2|M15 3v2|M9 19v2|M15 19v2|M3 9h2|M3 15h2|M19 9h2|M19 15h2|M6 6h12v12H6z|M10 10h4v4h-4z',
  video: 'M4 6h11a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z|m16 10 5-3v10l-5-3',
  audio: 'M9 18V6l10-2v12|M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0z|m19 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  document: 'M7 3h7l5 5v13H7V3z|m14 3v5h5',
  image: 'M4 5h16v14H4V5z|m6 15 4-4 3 3 3-3 4 4',
  archive: 'M4 4h16v5H4V4z|m5 9v11h14V9|M10 13h4',
  program: 'M12 2l8 4.5v9L12 20l-8-4.5v-9L12 2z|m12 7v10|m7.7 9.5 8.6 5|m16.3 9.5-8.6 5',
  media: 'M15 10l5-3v10l-5-3|m15 10H4a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-7z',
  capture: 'M6.3 10a5.7 5.7 0 1 1 11.4 0|m6.3 10h11.4|M6.3 10a5.7 5.7 0 0 0 11.4 0|M12 4.3v11.4|M8 20h8|m12 15.7V20',
  models: 'M4 17l5.2-9 3.3 5.6L14.7 11l5.3 6H4z|m9.2 6.8a1.3 1.3 0 1 0 0-.01',
  hf: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z|m9 10v.01|m15 10v.01|M8.5 14a4.5 4.5 0 0 0 7 0',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z|m19.4 12a7.4 7.4 0 0 0-.1-1.2l2-1.5-2-3.5-2.4 1a7.5 7.5 0 0 0-2-1.2L14.5 3h-5L9 5.6a7.5 7.5 0 0 0-2 1.2l-2.4-1-2 3.5 2 1.5a7.4 7.4 0 0 0 0 2.4l-2 1.5 2 3.5 2.4-1a7.5 7.5 0 0 0 2 1.2L9.5 21h5l.4-2.6a7.5 7.5 0 0 0 2-1.2l2.4 1 2-3.5-2-1.5c.07-.4.1-.8.1-1.2z',
  about: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z|m12 8v.01|M12 11v6',
  chevron: 'M8 10l4 4 4-4'
}

const statusNav = computed<NavItem[]>(() => [
  { key: 'all', label: t('nav.all'), d: ICONS.all, count: tasks.counts.all },
  { key: 'downloading', label: t('nav.downloading'), d: ICONS.download, count: tasks.counts.active },
  { key: 'waiting', label: t('nav.waiting'), d: ICONS.wait, count: tasks.counts.waiting },
  { key: 'completed', label: t('nav.completed'), d: ICONS.check, count: tasks.counts.completed },
  { key: 'failed', label: t('nav.failed'), d: ICONS.error, count: tasks.counts.failed }
])

const categoryNav = computed<NavItem[]>(() => {
  const cats: CategoryKey[] = ['model', 'video', 'audio', 'document', 'image', 'archive', 'program', 'other']
  return cats.map((c) => ({
    key: `cat-${c}`,
    label: t(`nav.${c}`),
    d: ICONS[c as keyof typeof ICONS] ?? ICONS.all,
    count: tasks.counts[c]
  }))
})

/* 站点抓取分组：父项可展开，子项为各站点抓取功能（魔搭社区、HF 镜像等） */
const captureExpanded = ref(true)
const captureChildren = computed<NavItem[]>(() => [
  { key: 'models', label: t('nav.models'), d: ICONS.models, to: '/models' },
  { key: 'hfmirror', label: t('nav.hfmirror'), d: ICONS.hf, to: '/hf-mirror' }
])

const mainNav = computed<NavItem[]>(() => [
  { key: 'media', label: t('nav.media'), d: ICONS.media, to: '/media' },
  { key: 'settings', label: t('nav.settings'), d: ICONS.settings, to: '/settings' },
  { key: 'about', label: t('nav.about'), d: ICONS.about, to: '/about' }
])

function clickStatus(item: NavItem) {
  router.push('/')
  tasks.filter.status = item.key as never
  tasks.filter.category = 'all'
}

function clickCategory(item: NavItem) {
  router.push('/')
  tasks.filter.category = item.key.replace('cat-', '') as never
  tasks.filter.status = 'all'
}

function clickCaptureParent() {
  captureExpanded.value = !captureExpanded.value
  // 收起分组时若正停在子页面则回到首页，避免出现"入口不可见但页面停留"的状态
  if (!captureExpanded.value && isCaptureParentActive()) router.push('/')
}

function clickMain(item: NavItem) {
  if (item.to) router.push(item.to)
}

function isActive(item: NavItem): boolean {
  if (route.path !== '/' && item.to) return route.path === item.to
  if (route.path === '/') {
    if (item.key.startsWith('cat-')) {
      return tasks.filter.category === item.key.replace('cat-', '')
    }
    if (['all', 'downloading', 'waiting', 'completed', 'failed'].includes(item.key)) {
      return tasks.filter.category === 'all' && tasks.filter.status === item.key
    }
  }
  return false
}

function isCaptureParentActive(): boolean {
  return captureChildren.value.some((c) => c.to && route.path === c.to)
}
</script>

<template>
  <aside class="sidebar">
    <div class="side-group">
      <button
        v-for="item in statusNav"
        :key="item.key"
        class="side-item"
        :class="{ active: isActive(item) }"
        @click="clickStatus(item)"
      >
        <FdIcon :d="item.d" />
        <span class="side-label">{{ item.label }}</span>
        <span v-if="item.count" class="side-count">{{ item.count }}</span>
      </button>
    </div>

    <div class="side-group">
      <div class="side-title">{{ $t('nav.other') === '其他' ? '分类' : 'Categories' }}</div>
      <button
        v-for="item in categoryNav"
        :key="item.key"
        class="side-item"
        :class="{ active: isActive(item) }"
        @click="clickCategory(item)"
      >
        <FdIcon :d="item.d" />
        <span class="side-label">{{ item.label }}</span>
        <span v-if="item.count" class="side-count">{{ item.count }}</span>
      </button>
    </div>

    <div class="side-spacer"></div>

    <div class="side-group">
      <!-- 站点抓取：可展开分组（父项仅作为分组开关，不参与页面高亮，避免与子项双重高亮） -->
      <button class="side-item side-parent" @click="clickCaptureParent">
        <FdIcon :d="ICONS.capture" />
        <span class="side-label">{{ $t('nav.captureGroup') }}</span>
        <FdIcon class="side-chevron" :class="{ open: captureExpanded }" :d="ICONS.chevron" />
      </button>
      <div class="side-collapse" :class="{ open: captureExpanded }">
        <div class="side-collapse-inner">
          <button
            v-for="item in captureChildren"
            :key="item.key"
            class="side-item side-child"
            :class="{ active: isActive(item), 'accent-ms': item.key === 'models', 'accent-hf': item.key === 'hfmirror' }"
            :tabindex="captureExpanded ? 0 : -1"
            @click="clickMain(item)"
          >
            <FdIcon :d="item.d" />
            <span class="side-label">{{ item.label }}</span>
          </button>
        </div>
      </div>

      <button
        v-for="item in mainNav"
        :key="item.key"
        class="side-item"
        :class="{ active: isActive(item) }"
        @click="clickMain(item)"
      >
        <FdIcon :d="item.d" />
        <span class="side-label">{{ item.label }}</span>
      </button>
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  width: 198px;
  flex-shrink: 0;
  background: var(--fd-surface);
  border-right: 1px solid var(--fd-border);
  display: flex;
  flex-direction: column;
  padding: 10px 8px;
  gap: 14px;
  overflow-y: auto;
  overflow-x: hidden;
}
.side-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.side-title {
  font-size: 11px;
  color: var(--fd-text-3);
  padding: 2px 10px 4px;
  font-weight: 600;
  letter-spacing: 0.4px;
}
.side-item {
  display: flex;
  align-items: center;
  gap: 10px;
  border: none;
  background: transparent;
  color: var(--fd-text-2);
  padding: 7px 10px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 13px;
  transition: background 0.15s, color 0.15s;
  text-align: left;
  width: 100%;
  flex-shrink: 0;
}
.side-item:hover {
  background: var(--fd-hover);
  color: var(--fd-text);
}
.side-item.active {
  background: var(--fd-active);
  color: var(--fd-primary);
  font-weight: 600;
}
/* 魔搭社区入口：跟随页面品牌紫（对齐官网主色） */
.side-item.accent-ms.active {
  background: rgba(98, 74, 255, 0.1);
  color: #624aff;
}
.theme-dark .side-item.accent-ms.active {
  background: rgba(130, 117, 255, 0.15);
  color: #8275ff;
}
/* HF 镜像入口：跟随 HuggingFace 品牌琥珀黄 */
.side-item.accent-hf.active {
  background: rgba(245, 158, 11, 0.12);
  color: #d97706;
}
.theme-dark .side-item.accent-hf.active {
  background: rgba(251, 191, 36, 0.16);
  color: #fbbf24;
}
/* 站点抓取父项：分组开关，不着色高亮，仅弱化文字 */
.side-parent {
  color: var(--fd-text-3);
  font-weight: 600;
}
/* 展开/折叠动画：grid 行高 0fr→1fr 平滑过渡 */
.side-collapse {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.22s ease;
}
.side-collapse.open {
  grid-template-rows: 1fr;
}
.side-collapse-inner {
  overflow: hidden;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
/* 站点抓取子项：缩进 + 左侧圆点提示层级 */
.side-child {
  padding-left: 26px;
  position: relative;
}
.side-child::before {
  content: '';
  position: absolute;
  left: 16px;
  top: 50%;
  transform: translateY(-50%);
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.5;
}
.side-chevron {
  transition: transform 0.18s ease;
  /* 收起时朝右（点击向下游展开），展开后朝下指向子项，避免"向上展开"的误导 */
  transform: rotate(-90deg);
}
.side-chevron.open {
  transform: rotate(0deg);
}
.side-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.side-count {
  font-size: 11px;
  color: var(--fd-text-3);
  background: var(--fd-hover);
  border-radius: 9px;
  padding: 1px 7px;
  min-width: 18px;
  text-align: center;
}
.side-item.active .side-count {
  color: var(--fd-primary);
  background: rgba(79, 124, 255, 0.14);
}
.side-spacer {
  flex: 1;
}
</style>
