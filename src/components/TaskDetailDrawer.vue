<script setup lang="ts">
/** 任务详情抽屉：连接分块可视化 + 请求信息 + 日志 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NDrawer, NDrawerContent, NTabs, NTabPane, NLog, NEmpty, NButton, NIcon, NTooltip, useMessage } from 'naive-ui'
import { useTasksStore } from '../stores/tasks'
import { api } from '../api'
import { formatBytes, formatSpeed, formatDate, percent } from '../utils/format'

const { t } = useI18n()
const tasks = useTasksStore()
const message = useMessage()
const show = computed({
  get: () => tasks.detailId !== null,
  set: (v: boolean) => {
    if (!v) tasks.openDetail(null)
  }
})
const task = computed(() => tasks.detailTask)
const segments = computed(() => tasks.detailSegments)

// 日志：定期从主进程拉取
const logs = ref<string[]>([])
const logText = computed(() => logs.value.join('\n'))
let logTimer: ReturnType<typeof setInterval> | null = null

watch(
  () => tasks.detailId,
  async (id) => {
    if (logTimer) clearInterval(logTimer)
    logs.value = []
    if (!id) return
    const load = async () => {
      if (!tasks.detailId) return
      const d = await api.taskDetail(tasks.detailId)
      if (d) logs.value = d.logs
    }
    await load()
    logTimer = setInterval(load, 2000)
  }
)

// 一键复制所有日志到剪贴板
async function copyAllLogs() {
  if (!logText.value) {
    message.warning(t('detail.noLogs'))
    return
  }
  try {
    await navigator.clipboard.writeText(logText.value)
    message.success(t('detail.logsCopied'))
  } catch {
    message.error(t('detail.copyFailed'))
  }
}

const catNames: Record<string, string> = {
  model: '大模型', video: '视频', audio: '音乐', document: '文档', image: '图片', archive: '压缩包', program: '程序', other: '其他'
}

const segColor = (i: number) => {
  const hue = (i * 47) % 360
  return `hsl(${hue}, 80%, 62%)`
}

const segPct = (s: { start: number; end: number; downloaded: number }) => {
  const total = s.end - s.start + 1
  if (total <= 0) return 100
  return Math.min(100, (s.downloaded / total) * 100)
}

const kindLabel = computed(() => (task.value?.kind ?? '').toUpperCase())
const overallPct = computed(() =>
  task.value ? percent(task.value.received, task.value.totalSize) : 0
)
</script>

<template>
  <n-drawer v-model:show="show" :width="520" placement="right">
    <n-drawer-content :title="t('detail.title')" closable>
      <template v-if="task">
        <div class="detail-shell">
          <div class="head">
            <div class="filename">{{ task.filename }}</div>
            <div class="meta">
              <span class="kind">{{ kindLabel }}</span>
              <span v-if="task.totalSize >= 0" class="fd-selectable">{{ formatBytes(task.received) }} / {{ formatBytes(task.totalSize) }} · {{ overallPct.toFixed(1) }}%</span>
              <span v-else class="fd-selectable">{{ formatBytes(task.received) }}</span>
              <!-- 只有下载中/连接中的任务才显示速度，避免任务结束后残留速度显示 -->
              <span v-if="task._speed > 0 && ['downloading', 'probing'].includes(task.status)" class="speed">{{ formatSpeed(task._speed) }}</span>
            </div>
          </div>

          <!-- 关键：type="line" 时，n-tabs-pane 需要外面的 flex 容器把可用高度传下去，否则日志只能"看一半"
               这里用一个独立的 .tabs-shell 占满剩余空间，并把日志面板内部设为 100% 高度 -->
          <div class="tabs-shell">
            <n-tabs type="line" animated class="detail-tabs">
              <n-tab-pane name="segments" :tab="t('detail.segments')" class="detail-pane scroll-pane">
                <div v-if="segments.length" class="segs">
                  <div v-for="s in segments" :key="s.idx" class="seg">
                    <div class="seg-bar-wrap">
                      <div class="seg-bar">
                        <div class="seg-fill" :style="{ width: segPct(s) + '%', background: segColor(s.idx) }"></div>
                      </div>
                    </div>
                    <div class="seg-info">
                      <span>#{{ s.idx }}</span>
                      <span class="fd-selectable">{{ formatBytes(s.downloaded) }} / {{ s.end < 0 ? '?' : formatBytes(s.end - s.start + 1) }}</span>
                      <span v-if="s.speed > 0" class="seg-speed">{{ formatSpeed(s.speed) }}</span>
                      <span v-else-if="task.status === 'downloading'" class="idle">idle</span>
                    </div>
                  </div>
                </div>
                <n-empty v-else :description="t('detail.noSegments')" style="padding: 40px 0" />
              </n-tab-pane>

              <n-tab-pane name="info" :tab="t('detail.request')" class="detail-pane scroll-pane">
                <div class="info">
                  <div class="info-row">
                    <div class="info-label">{{ t('detail.url') }}</div>
                    <div class="info-value fd-selectable">{{ task.url }}</div>
                  </div>
                  <div class="info-row">
                    <div class="info-label">{{ t('detail.savePath') }}</div>
                    <div class="info-value fd-selectable">{{ task.filePath }}</div>
                  </div>
                  <div class="info-row">
                    <div class="info-label">{{ t('detail.category') }}</div>
                    <div class="info-value">{{ catNames[task.category] ?? task.category }}</div>
                  </div>
                  <div class="info-row">
                    <div class="info-label">{{ t('detail.created') }}</div>
                    <div class="info-value">{{ formatDate(task.createdAt) }}</div>
                  </div>
                  <div v-if="task.error" class="info-row">
                    <div class="info-label">{{ t('detail.errorMsg') }}</div>
                    <div class="info-value err fd-selectable">{{ task.error }}</div>
                  </div>
                </div>
              </n-tab-pane>

              <n-tab-pane name="logs" :tab="t('detail.logs')" class="detail-pane log-pane">
                <!-- 工具栏：行数 + 一键复制；选中日志里的文本可直接 Ctrl/Cmd+C 复制 -->
                <div class="log-toolbar">
                  <span class="log-meta">{{ logs.length }} {{ t('detail.logLines') }}</span>
                  <n-tooltip>
                    <template #trigger>
                      <n-button size="tiny" tertiary :disabled="!logs.length" @click="copyAllLogs">
                        <template #icon>
                          <n-icon>
                            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                              <path d="M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h11v14z" />
                            </svg>
                          </n-icon>
                        </template>
                        {{ t('detail.copyAll') }}
                      </n-button>
                    </template>
                    {{ t('detail.copyAllHint') }}
                  </n-tooltip>
                </div>
                <div class="log-body">
                  <n-log v-if="logs.length" :log="logText" :font-size="12" trim class="log" />
                  <n-empty v-else :description="t('detail.noLogs')" style="padding: 40px 0" />
                </div>
              </n-tab-pane>
            </n-tabs>
          </div>
        </div>
      </template>
    </n-drawer-content>
  </n-drawer>
</template>

<style scoped>
/* 抽屉内部整体布局：head(自适应) + tabs(撑满剩余) */
.detail-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
/* 让 n-drawer-content 不裁掉自身高度，给 detail-shell 提供可计算的 100% */
:deep(.n-drawer .n-drawer-main .n-drawer-body) {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
}
:deep(.n-drawer .n-drawer-container) {
  display: flex;
  flex-direction: column;
}
.head .filename {
  font-size: 15px;
  font-weight: 700;
  word-break: break-all;
}
.head .meta {
  display: flex;
  gap: 10px;
  align-items: center;
  margin-top: 6px;
  font-size: 12px;
  color: var(--fd-text-2);
  flex-wrap: wrap;
}
.kind {
  background: var(--fd-active);
  color: var(--fd-primary);
  border-radius: 5px;
  padding: 1px 8px;
  font-weight: 700;
  font-size: 11px;
}
.speed {
  color: #22c55e;
  font-weight: 600;
}
/* 把 tabs 区撑满抽屉剩余高度，并把每个 pane 撑成弹性盒子，避免日志只显示半截 */
.tabs-shell {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  margin-top: 10px;
}
.detail-tabs {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
/* 关键：n-tabs 内部把 n-tabs-content 作为 pane 的父元素，
   需要把它的显示也改成立体盒子并占满剩余高度，flex 链才能传到日志面板 */
.detail-tabs :deep(.n-tabs),
.detail-tabs :deep(.n-tabs-content) {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.detail-tabs :deep(.n-tab-pane) {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
/* 普通面板：内容超出时滚动 */
.detail-pane.scroll-pane {
  overflow-y: auto;
  padding-right: 4px;
}
/* 日志面板：工具栏 + 日志体两段式，n-log 占满剩余高度 */
.log-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.log-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 2px 6px;
  flex-shrink: 0;
}
.log-meta {
  font-size: 11px;
  color: var(--fd-text-3);
  font-variant-numeric: tabular-nums;
}
.log-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.segs {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.seg {
  display: flex;
  align-items: center;
  gap: 10px;
}
.seg-bar-wrap {
  flex: 1;
}
.seg-bar {
  height: 8px;
  background: var(--fd-hover);
  border-radius: 4px;
  overflow: hidden;
}
.seg-fill {
  height: 100%;
  border-radius: 4px;
  transition: width 0.3s ease;
}
.seg-info {
  width: 150px;
  flex-shrink: 0;
  display: flex;
  gap: 6px;
  font-size: 11px;
  color: var(--fd-text-2);
  font-variant-numeric: tabular-nums;
}
.seg-speed {
  color: #22c55e;
  font-weight: 600;
}
.idle {
  color: var(--fd-text-3);
  opacity: 0.6;
}
.info {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.info-row {
  display: grid;
  grid-template-columns: 76px 1fr;
  gap: 10px;
  font-size: 12.5px;
}
.info-label {
  color: var(--fd-text-3);
  flex-shrink: 0;
}
.info-value {
  word-break: break-all;
  color: var(--fd-text);
}
.info-value.err {
  color: #e5484d;
}
/* 关键：n-log 默认 min-height: 240px，会让容器从顶部"截半截"；
   强制 inline-flex + 1 + min-height:0 让它跟随父级；可滚动区域由 n-log 自身提供 */
.log {
  flex: 1;
  min-height: 0;
  background: var(--fd-surface-2);
  border-radius: 8px;
  padding: 8px 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  user-select: text;
}
.log :deep(.n-log) {
  height: 100% !important;
  min-height: 0 !important;
  background: transparent;
}
.log :deep(.n-log .n-log-scrollbar) {
  /* 让滚动条贴近右下角 */
  inset: auto 4px 4px auto;
}
</style>
