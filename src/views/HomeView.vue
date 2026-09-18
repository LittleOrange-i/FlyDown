<script setup lang="ts">
/** 主界面：工具栏 + 任务列表 */
import { useI18n } from 'vue-i18n'
import { NButton, NInput, NTooltip, NDropdown, NIcon, useMessage, useDialog } from 'naive-ui'
import { computed, ref } from 'vue'
import FdIcon from '../components/FdIcon.vue'
import TaskRow from '../components/TaskRow.vue'
import TaskGroupRow from '../components/TaskGroupRow.vue'
import { useTasksStore } from '../stores/tasks'
import { useAppStore } from '../stores/app'
import { useSettingsStore } from '../stores/settings'

const { t } = useI18n()
const tasks = useTasksStore()
const app = useAppStore()
const settings = useSettingsStore()
const message = useMessage()
const dialog = useDialog()

const searchRef = ref()
const search = computed({
  get: () => tasks.filter.search,
  set: (v: string) => (tasks.filter.search = v)
})

// 站点抓取批量下载按"整体文件结构"聚合展示，分组可折叠；默认展开
const collapsedGroups = ref(new Set<string>())
function toggleGroup(groupId: string) {
  if (collapsedGroups.value.has(groupId)) collapsedGroups.value.delete(groupId)
  else collapsedGroups.value.add(groupId)
}
function itemKey(item: (typeof tasks.grouped)[number]) {
  return item.kind === 'group' ? `g:${item.groupId}` : item.id
}

const hasActive = computed(() => tasks.counts.active > 0)

// 工具条的"开始/暂停"遵循：有勾选时只作用于勾选任务，无勾选时作用于当前列表全部
const selectedCount = computed(() => tasks.selectedRows.length)
const selectedPausable = computed(
  () => tasks.selectedRows.filter((t) => ['downloading', 'probing', 'waiting'].includes(t.status)).length
)
const selectedResumable = computed(
  () => tasks.selectedRows.filter((t) => t.status === 'paused' || t.status === 'failed').length
)
const canPause = computed(() =>
  selectedCount.value ? selectedPausable.value > 0 : hasActive.value
)
const canStart = computed(() =>
  selectedCount.value ? selectedResumable.value > 0 : tasks.counts.paused + tasks.counts.failed > 0
)
const startTip = computed(() =>
  selectedCount.value ? t('toolbar.startSelected', { n: selectedCount.value }) : t('toolbar.startAll')
)
const pauseTip = computed(() =>
  selectedCount.value ? t('toolbar.pauseSelected', { n: selectedCount.value }) : t('toolbar.pauseAll')
)

async function onNewTask() {
  app.openNewTask('')
}

async function onStartAll() {
  if (selectedCount.value) await tasks.resumeSelected()
  else await tasks.resumeAll()
  message.success(startTip.value)
}

async function onPauseAll() {
  if (selectedCount.value) await tasks.pauseSelected()
  else await tasks.pauseAll()
  message.success(pauseTip.value)
}

// 清除失效任务：先扫描磁盘上的目标文件，确认后再删记录
const clearing = ref(false)
async function onClearInvalid() {
  if (clearing.value) return
  clearing.value = true
  try {
    const ids = await tasks.findInvalid()
    if (!ids.length) {
      message.info(t('task.noInvalid'))
      return
    }
    dialog.warning({
      title: t('toolbar.clearInvalid'),
      content: t('task.clearInvalidConfirm', { n: ids.length }),
      positiveText: t('common.delete'),
      negativeText: t('common.cancel'),
      onPositiveClick: async () => {
        await tasks.clearInvalid(ids)
        message.success(t('task.clearedInvalid', { n: ids.length }))
      }
    })
  } finally {
    clearing.value = false
  }
}

function toggleTheme() {
  const cur = settings.settings?.system.theme ?? 'dark'
  const next = cur === 'dark' ? 'light' : 'dark'
  void settings.update({ system: { theme: next } })
}

const themeOptions = computed(() => [
  { label: t('settings.general.themeLight'), key: 'light' },
  { label: t('settings.general.themeDark'), key: 'dark' },
  { label: t('settings.general.themeSystem'), key: 'system' }
])

function onThemeSelect(key: string) {
  void settings.update({ system: { theme: key as never } })
}
</script>

<template>
  <div class="home">
    <!-- 工具栏 -->
    <div class="toolbar">
      <div class="left">
        <n-button type="primary" size="small" class="new-btn" @click="onNewTask">
          <template #icon>
            <FdIcon d="M12 5v14|M5 12h14" />
          </template>
          {{ t('toolbar.newTask') }}
        </n-button>
        <n-tooltip trigger="hover">
          <template #trigger>
            <n-button quaternary size="small" :disabled="!canPause" @click="onPauseAll">
              <template #icon>
                <FdIcon d="M8 5v14|M16 5v14" />
              </template>
            </n-button>
          </template>
          {{ pauseTip }}
        </n-tooltip>
        <n-tooltip trigger="hover">
          <template #trigger>
            <n-button quaternary size="small" :disabled="!canStart" @click="onStartAll">
              <template #icon>
                <FdIcon d="M7 4l14 8-14 8V4z" />
              </template>
            </n-button>
          </template>
          {{ startTip }}
        </n-tooltip>
        <n-tooltip trigger="hover">
          <template #trigger>
            <n-button
              quaternary
              size="small"
              :disabled="!tasks.counts.all"
              :loading="clearing"
              @click="onClearInvalid"
            >
              <template #icon>
                <FdIcon d="M4 7h16|M10 4h4|M6 7l1 13h10l1-13|M10 11v6|M14 11v6" />
              </template>
            </n-button>
          </template>
          {{ t('toolbar.clearInvalid') }}
        </n-tooltip>
      </div>
      <div class="right">
        <n-input
          v-model:value="search"
          size="small"
          :placeholder="t('toolbar.search')"
          clearable
          class="search"
          round
        >
          <template #prefix>
            <FdIcon d="M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z|m20 20-4.2-4.2" :size="14" />
          </template>
        </n-input>
        <n-dropdown :options="themeOptions" @select="onThemeSelect">
          <n-button quaternary size="small">
            <template #icon>
              <FdIcon
                :d="app.theme === 'dark' ? 'M20 13.5A8.5 8.5 0 0 1 10.5 4 7.5 7.5 0 1 0 20 13.5z' : 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z|m12 2v2|m12 20v2|m4.9 4.9 1.4 1.4|m17.7 17.7 1.4 1.4|m2 12h2|m20 12h2|m4.9 19.1 1.4-1.4|m17.7 6.3 1.4-1.4'"
              />
            </template>
          </n-button>
        </n-dropdown>
      </div>
    </div>

    <!-- 列表 -->
    <div class="list-head">
      <div class="col-check"></div>
      <div class="col-name">{{ t('task.name') }}</div>
      <div class="col-size">{{ t('task.size') }}</div>
      <div class="col-progress">{{ t('task.progress') }}</div>
      <div class="col-speed">{{ t('task.speed') }}</div>
      <div class="col-eta">{{ t('task.eta') }}</div>
      <div class="col-actions"></div>
    </div>
    <div class="list-body">
      <div v-if="!tasks.grouped.length" class="fd-empty">
        <svg viewBox="0 0 256 256">
          <defs>
            <linearGradient id="empty-lg" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stop-color="#4f7cff" />
              <stop offset="1" stop-color="#22d3ee" />
            </linearGradient>
          </defs>
          <rect x="30" y="30" width="196" height="196" rx="46" fill="none" stroke="url(#empty-lg)" stroke-width="8" opacity="0.5" />
          <rect x="106" y="70" width="44" height="60" rx="4" fill="url(#empty-lg)" opacity="0.8" />
          <polygon points="80,128 176,128 128,184" fill="url(#empty-lg)" opacity="0.8" />
          <rect x="80" y="196" width="96" height="14" rx="7" fill="url(#empty-lg)" opacity="0.8" />
        </svg>
        <div style="font-weight: 600">{{ t('task.empty') }}</div>
        <div style="font-size: 12px">{{ t('task.emptyHint') }}</div>
      </div>
      <template v-for="item in tasks.grouped" :key="itemKey(item)">
        <TaskGroupRow
          v-if="item.kind === 'group'"
          :group="item"
          :collapsed="collapsedGroups.has(item.groupId)"
          @toggle="toggleGroup(item.groupId)"
        />
        <TaskRow v-else :task="item" />
      </template>
    </div>
  </div>
</template>

<style scoped>
.home {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 12px 16px 8px;
}
.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
  flex-shrink: 0;
}
.toolbar .left,
.toolbar .right {
  display: flex;
  align-items: center;
  gap: 6px;
}
.new-btn {
  font-weight: 600;
}
.search {
  width: 220px;
}
.list-head {
  display: grid;
  grid-template-columns: 30px minmax(180px, 1fr) 150px minmax(160px, 1.2fr) 90px 70px 120px;
  gap: 10px;
  align-items: center;
  padding: 0 12px 6px;
  font-size: 11.5px;
  color: var(--fd-text-3);
  flex-shrink: 0;
}
.list-body {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-bottom: 8px;
}
</style>
