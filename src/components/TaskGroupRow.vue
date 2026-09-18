<script setup lang="ts">
/** 站点抓取批量下载的"整体文件结构"分组行：聚合进度 + 可展开查看子文件 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { NProgress, NTooltip, NDropdown, useDialog, useMessage } from 'naive-ui'
import FdIcon from './FdIcon.vue'
import TaskRow from './TaskRow.vue'
import type { TaskGroupView } from '../stores/tasks'
import { useTasksStore } from '../stores/tasks'
import { api } from '../api'
import { formatBytes, percent } from '../utils/format'

const props = defineProps<{ group: TaskGroupView; collapsed: boolean }>()
const emit = defineEmits<{ toggle: [] }>()

const { t } = useI18n()
const tasks = useTasksStore()
const dialog = useDialog()
const message = useMessage()

const pct = computed(() => percent(props.group.received, props.group.total))
const sizeText = computed(() => {
  if (props.group.total > 0) {
    return `${formatBytes(props.group.received)} / ${formatBytes(props.group.total)}`
  }
  return `${formatBytes(props.group.received)}`
})

const statusLabel = computed(() => {
  const g = props.group
  if (g.active > 0) return t('group.downloading', { n: g.active })
  if (g.completed === g.children.length && g.failed === 0) return t('status.completed')
  if (g.failed > 0 && g.completed > 0) return t('group.partial', { done: g.completed, fail: g.failed })
  if (g.failed > 0 && g.completed === 0) return t('status.failed')
  return t('status.waiting')
})

const statusClass = computed(() => {
  const g = props.group
  if (g.active > 0) return 'downloading'
  if (g.completed === g.children.length && g.failed === 0) return 'completed'
  if (g.failed > 0) return 'failed'
  return 'waiting'
})

const allSelected = computed(
  () => props.group.children.length > 0 && props.group.children.every((c) => tasks.selectedIds.has(c.id))
)
const someSelected = computed(
  () => props.group.children.some((c) => tasks.selectedIds.has(c.id)) && !allSelected.value
)

const showPct = computed(() => props.group.children.some((c) => c.status === 'downloading') || pct.value > 0)

function toggleSelect() {
  tasks.toggleSelectGroup(props.group.groupId)
}

async function togglePause() {
  if (props.group.active > 0) await tasks.pauseGroup(props.group.groupId)
  else await tasks.resumeGroup(props.group.groupId)
}

function confirmDelete() {
  dialog.warning({
    title: t('group.deleteConfirm'),
    content: `${props.group.groupName}（${props.group.children.length} ${t('group.files')}）`,
    positiveText: t('common.delete'),
    negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      await tasks.deleteGroup(props.group.groupId, false)
    }
  })
}

const hasCompleted = computed(() => props.group.children.some((c) => c.status === 'completed'))

const menuOptions = computed(() => [
  { label: t('task.openFolder'), key: 'openFolder', disabled: !hasCompleted.value },
  { label: t('group.copyUrls'), key: 'copyUrls' },
  { type: 'divider', key: 'd1' },
  { label: t('task.delete'), key: 'delete', props: { style: { color: '#e5484d' } } }
])

async function onMenu(key: string) {
  if (key === 'delete') {
    confirmDelete()
  } else if (key === 'openFolder') {
    const first = props.group.children.find((c) => c.status === 'completed')
    if (first) await api.showInFolder(first.filePath)
  } else if (key === 'copyUrls') {
    const urls = props.group.children.map((c) => c.url).join('\n')
    try {
      await navigator.clipboard.writeText(urls)
      message.success(t('group.copied'))
    } catch {
      message.error(t('group.copyFailed'))
    }
  }
}
</script>

<template>
  <div class="group-wrap">
    <div class="group-row" :class="{ collapsed }">
      <div class="col-check">
        <input
          type="checkbox"
          :checked="allSelected"
          :indeterminate="someSelected"
          @change="toggleSelect"
        />
      </div>
      <div class="col-name">
        <button class="expand" :title="collapsed ? t('group.expand') : t('group.collapse')" @click="emit('toggle')">
          <FdIcon :d="collapsed ? 'M9 6l6 6-6 6' : 'M6 9l6 6 6-6'" :size="14" />
        </button>
        <div class="folder-icon">
          <FdIcon d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" :size="18" />
        </div>
        <div class="name-block">
          <div class="name" :title="group.groupName">{{ group.groupName }}</div>
          <div class="sub">
            <span class="status" :class="statusClass">{{ statusLabel }}</span>
            <span class="cnt">· {{ group.children.length }} {{ t('group.files') }}</span>
            <span v-if="group.completed" class="cnt">· {{ group.completed }} {{ t('group.done') }}</span>
            <span v-if="group.failed" class="cnt err">· {{ group.failed }} {{ t('group.failed') }}</span>
          </div>
        </div>
      </div>
      <div class="col-size fd-selectable">{{ sizeText }}</div>
      <div class="col-progress">
        <n-progress
          type="line"
          :percentage="pct"
          :show-indicator="false"
          :status="statusClass === 'failed' ? 'error' : statusClass === 'completed' ? 'success' : 'default'"
          :height="6"
          :border-radius="3"
          class="fd-progress"
        />
        <span v-if="showPct" class="pct">{{ pct.toFixed(1) }}%</span>
      </div>
      <div class="col-speed">-</div>
      <div class="col-eta">-</div>
      <div class="col-actions">
        <n-tooltip trigger="hover">
          <template #trigger>
            <button class="act-btn" @click.stop="togglePause">
              <FdIcon
                v-if="group.active > 0"
                d="M8 5v14|M16 5v14"
                :size="15"
              />
              <FdIcon v-else d="M7 4l14 8-14 8V4z" :size="15" />
            </button>
          </template>
          {{ group.active > 0 ? t('task.pause') : t('task.resume') }}
        </n-tooltip>
        <n-dropdown trigger="click" :options="menuOptions" @select="onMenu">
          <button class="act-btn" @click.stop>
            <FdIcon d="M6 12h.01|M12 12h.01|M18 12h.01" :size="15" />
          </button>
        </n-dropdown>
      </div>
    </div>
    <div v-if="!collapsed" class="children">
      <TaskRow v-for="child in group.children" :key="child.id" :task="child" />
    </div>
  </div>
</template>

<style scoped>
.group-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.group-row {
  display: grid;
  /* 与列表表头 / 子任务行保持同一套列宽，视觉上对齐 */
  grid-template-columns: 30px minmax(180px, 1fr) 150px minmax(160px, 1.2fr) 90px 70px 120px;
  gap: 10px;
  align-items: center;
  padding: 9px 12px;
  border-radius: 10px;
  background: var(--fd-active);
  border: 1px solid var(--fd-border);
  transition: border-color 0.15s;
}
.group-row:hover {
  border-color: rgba(79, 124, 255, 0.45);
}
.col-check {
  display: flex;
  align-items: center;
}
.col-check input {
  accent-color: var(--fd-primary);
  cursor: pointer;
}
.col-name {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}
.expand {
  width: 22px;
  height: 22px;
  border: none;
  background: transparent;
  color: var(--fd-text-3);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  border-radius: 6px;
  flex-shrink: 0;
}
.expand:hover {
  background: var(--fd-hover);
  color: var(--fd-primary);
}
.folder-icon {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  background: linear-gradient(135deg, #f59e0b, #f59e0bbb);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.name-block {
  min-width: 0;
  flex: 1;
}
.name {
  font-weight: 600;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sub {
  display: flex;
  gap: 6px;
  align-items: center;
  font-size: 11.5px;
  color: var(--fd-text-3);
  margin-top: 1px;
  overflow: hidden;
  white-space: nowrap;
}
.status.downloading,
.status.completed {
  color: var(--fd-primary);
}
.status.failed {
  color: #e5484d;
}
.cnt.err {
  color: #e5484d;
}
.col-size {
  font-size: 12px;
  color: var(--fd-text-2);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.col-progress {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.col-progress .fd-progress {
  flex: 1;
}
.pct {
  font-size: 11px;
  color: var(--fd-text-2);
  font-variant-numeric: tabular-nums;
  width: 44px;
  text-align: right;
  flex-shrink: 0;
}
.col-speed,
.col-eta {
  font-size: 12px;
  color: var(--fd-text-3);
  font-variant-numeric: tabular-nums;
}
.col-actions {
  display: flex;
  justify-content: flex-end;
  gap: 2px;
  opacity: 0;
  transition: opacity 0.15s;
}
.group-row:hover .col-actions {
  opacity: 1;
}
.act-btn {
  width: 28px;
  height: 28px;
  border: none;
  background: transparent;
  border-radius: 7px;
  color: var(--fd-text-2);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
}
.act-btn:hover {
  background: var(--fd-hover);
  color: var(--fd-primary);
}
/* 子文件轻微缩进 + 左侧引导线，体现"分组 -> 文件"的层级结构 */
.children {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-left: 40px;
  padding-left: 12px;
  border-left: 2px solid var(--fd-border);
}
</style>
