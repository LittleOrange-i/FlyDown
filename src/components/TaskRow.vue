<script setup lang="ts">
/** 单个任务行 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NProgress, NTooltip, NDropdown, useDialog, useMessage } from 'naive-ui'
import FdIcon from './FdIcon.vue'
import type { TaskRow as TaskRowType } from '../stores/tasks'
import { useTasksStore } from '../stores/tasks'
import { useAppStore } from '../stores/app'
import { api } from '../api'
import { formatBytes, formatSpeed, formatEta, formatDate, percent } from '../utils/format'

const props = defineProps<{ task: TaskRowType }>()

const { t } = useI18n()
const tasks = useTasksStore()
const app = useAppStore()
const dialog = useDialog()
const message = useMessage()

const catColors: Record<string, string> = {
  model: '#0ea5e9',
  video: '#8b5cf6',
  audio: '#f59e0b',
  document: '#3b82f6',
  image: '#ec4899',
  archive: '#eab308',
  program: '#10b981',
  other: '#6b7280'
}

const ext = computed(() => {
  const m = /\.([a-z0-9]+)$/i.exec(props.task.filename)
  return (m ? m[1] : '?').slice(0, 4).toUpperCase()
})
const catColor = computed(() => catColors[props.task.category] ?? '#6b7280')

const pct = computed(() => percent(props.task.received, props.task.totalSize))
const progressStatus = computed(() => {
  const s = props.task.status
  if (s === 'failed') return 'error'
  if (s === 'completed') return 'success'
  if (s === 'paused' || s === 'waiting' || s === 'canceled') return 'default'
  return 'default'
})
const showPct = computed(() => props.task.status === 'downloading' || props.task.status === 'probing' || pct.value > 0)

// 只有下载中/连接中的任务才显示速度；完成任务不再显示残存速度
const showSpeed = computed(
  () => ['downloading', 'probing'].includes(props.task.status) && props.task._speed > 0
)

// 剩余时间：刚起步速度还不真实（预热期）时一律显示"预估中"，
// 避免按瞬时小速度估算出几万小时的离谱预估让用户误以为程序出错；
// 速度稳定前引擎会返回 _eta = -1（未知）
const etaText = computed(() => {
  if (props.task.status !== 'downloading') return '-'
  if (props.task._speed <= 0 || props.task._eta < 0) return t('task.estimating')
  return formatEta(props.task._eta)
})

const statusLabel = computed(() => {
  if (props.task.status === 'downloading') {
    return props.task.kind === 'hls' ? `HLS · ${t('status.downloading')}` : t('status.downloading')
  }
  return t(`status.${props.task.status}`)
})

const sizeText = computed(() => {
  if (props.task.kind === 'hls') {
    return props.task.totalSize > 0 ? `${props.task.received}/${props.task.totalSize} 分片` : 'HLS'
  }
  if (props.task.totalSize < 0) {
    return props.task.status === 'completed' ? formatBytes(props.task.received) : t('task.unknownSize')
  }
  return `${formatBytes(props.task.received)} / ${formatBytes(props.task.totalSize)}`
})

const selected = computed(() => tasks.selectedIds.has(props.task.id))

function toggleSelect() {
  tasks.toggleSelect(props.task.id)
}

async function togglePause() {
  const s = props.task.status
  if (s === 'downloading' || s === 'probing' || s === 'waiting') {
    await tasks.pause(props.task.id)
  } else if (s === 'paused' || s === 'failed') {
    await tasks.resume(props.task.id)
  }
}

async function restart() {
  await tasks.restart(props.task.id)
}

function confirmDelete() {
  dialog.warning({
    title: t('task.deleteConfirm'),
    content: props.task.filename,
    positiveText: t('common.delete'),
    negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      await tasks.remove(props.task.id, false)
    }
  })
}

const menuOptions = computed(() => [
  { label: t('task.detail'), key: 'detail' },
  { label: t('task.copyUrl'), key: 'copyUrl' },
  { type: 'divider', key: 'd1' },
  { label: t('task.openFolder'), key: 'openFolder', disabled: props.task.status !== 'completed' },
  { label: t('task.openFile'), key: 'openFile', disabled: props.task.status !== 'completed' },
  { type: 'divider', key: 'd2' },
  { label: t('task.restart'), key: 'restart' },
  { label: t('task.delete'), key: 'delete', props: { style: { color: '#e5484d' } } }
])

async function onMenu(key: string) {
  switch (key) {
    case 'detail':
      tasks.openDetail(props.task.id)
      break
    case 'copyUrl':
      await tasks.copyUrl(props.task.id)
      message.success(t('task.copyUrl'))
      break
    case 'openFolder':
      await api.showInFolder(props.task.filePath)
      break
    case 'openFile':
      await api.openPath(props.task.filePath)
      break
    case 'restart':
      await restart()
      break
    case 'delete':
      confirmDelete()
      break
  }
}
</script>

<template>
  <div class="task-row fd-fade-up" :class="{ selected }" @dblclick="tasks.openDetail(task.id)">
    <div class="col-check">
      <input type="checkbox" :checked="selected" @change="toggleSelect" />
    </div>
    <div class="col-name">
      <div class="file-icon" :style="{ background: `linear-gradient(135deg, ${catColor}, ${catColor}bb)` }">
        {{ ext }}
      </div>
      <div class="name-block">
        <div class="name" :title="task.filename">
          {{ task.filename }}
          <span v-if="task.speedLimitKB > 0" class="limit-badge">{{ t('task.limit') }}</span>
        </div>
        <div class="sub">
          <span class="status" :class="task.status">{{ statusLabel }}</span>
          <span v-if="task.status === 'failed' && task.error" class="err" :title="task.error">· {{ task.error }}</span>
        </div>
      </div>
    </div>
    <div class="col-size fd-selectable" :title="sizeText">{{ sizeText }}</div>
    <div class="col-progress">
      <n-progress
        type="line"
        :percentage="pct"
        :show-indicator="false"
        :status="progressStatus"
        :height="6"
        :border-radius="3"
        class="fd-progress"
        :color="task.status === 'completed' ? undefined : undefined"
      />
      <span v-if="showPct" class="pct">{{ pct.toFixed(1) }}%</span>
    </div>
    <div class="col-speed" :class="{ live: showSpeed }">
      {{ showSpeed ? formatSpeed(task._speed) : '-' }}
    </div>
    <div class="col-eta">{{ etaText }}</div>
    <div class="col-actions">
      <!-- 已完成/已取消的任务没有暂停/继续操作，不渲染该按钮 -->
      <n-tooltip v-if="task.status !== 'completed' && task.status !== 'canceled'" trigger="hover">
        <template #trigger>
          <button class="act-btn" @click.stop="togglePause">
            <FdIcon
              v-if="['downloading', 'probing', 'waiting'].includes(task.status)"
              d="M8 5v14|M16 5v14"
              :size="15"
            />
            <FdIcon v-else d="M7 4l14 8-14 8V4z" :size="15" />
          </button>
        </template>
        {{ ['downloading', 'probing', 'waiting'].includes(task.status) ? t('task.pause') : t('task.resume') }}
      </n-tooltip>
      <n-tooltip trigger="hover">
        <template #trigger>
          <button class="act-btn" @click.stop="tasks.openDetail(task.id)">
            <FdIcon d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z|m12 8v.01|m12 11v6" :size="15" />
          </button>
        </template>
        {{ t('task.detail') }}
      </n-tooltip>
      <n-dropdown trigger="click" :options="menuOptions" @select="onMenu">
        <button class="act-btn" @click.stop>
          <FdIcon d="M6 12h.01|M12 12h.01|M18 12h.01" :size="15" />
        </button>
      </n-dropdown>
    </div>
  </div>
</template>

<style scoped>
.task-row {
  display: grid;
  grid-template-columns: 30px minmax(180px, 1fr) 150px minmax(160px, 1.2fr) 90px 70px 120px;
  gap: 10px;
  align-items: center;
  padding: 9px 12px;
  border-radius: 10px;
  background: var(--fd-surface);
  border: 1px solid var(--fd-border);
  transition: border-color 0.15s, transform 0.1s;
  cursor: default;
}
.task-row:hover {
  border-color: rgba(79, 124, 255, 0.45);
}
.task-row.selected {
  border-color: var(--fd-primary);
  background: var(--fd-active);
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
  gap: 10px;
  min-width: 0;
}
.file-icon {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  color: #fff;
  font-size: 10.5px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  letter-spacing: 0.3px;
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
.limit-badge {
  font-size: 10px;
  color: var(--fd-primary);
  border: 1px solid currentColor;
  border-radius: 4px;
  padding: 0 4px;
  margin-left: 6px;
  opacity: 0.8;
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
.status.probing {
  color: #22c55e;
}
.status.completed {
  color: var(--fd-primary);
}
.status.failed {
  color: #e5484d;
}
.err {
  overflow: hidden;
  text-overflow: ellipsis;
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
.col-speed {
  font-size: 12px;
  color: var(--fd-text-2);
  font-variant-numeric: tabular-nums;
}
.col-speed.live {
  color: #22c55e;
  font-weight: 600;
}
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
.task-row:hover .col-actions {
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
</style>
