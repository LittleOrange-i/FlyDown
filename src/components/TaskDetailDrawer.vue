<script setup lang="ts">
/** 任务详情抽屉：连接分块可视化 + 请求信息 + 日志 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NDrawer, NDrawerContent, NTabs, NTabPane, NLog, NEmpty } from 'naive-ui'
import { useTasksStore } from '../stores/tasks'
import { api } from '../api'
import { formatBytes, formatSpeed, formatDate, percent } from '../utils/format'

const { t } = useI18n()
const tasks = useTasksStore()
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

const catNames: Record<string, string> = {
  video: '视频', audio: '音乐', document: '文档', image: '图片', archive: '压缩包', program: '程序', other: '其他'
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
        <div class="head">
          <div class="filename">{{ task.filename }}</div>
          <div class="meta">
            <span class="kind">{{ kindLabel }}</span>
            <span v-if="task.totalSize >= 0" class="fd-selectable">{{ formatBytes(task.received) }} / {{ formatBytes(task.totalSize) }} · {{ overallPct.toFixed(1) }}%</span>
            <span v-else class="fd-selectable">{{ formatBytes(task.received) }}</span>
            <span v-if="task._speed > 0" class="speed">{{ formatSpeed(task._speed) }}</span>
          </div>
        </div>

        <n-tabs type="line" animated style="margin-top: 10px">
          <n-tab-pane name="segments" :tab="t('detail.segments')">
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

          <n-tab-pane name="info" :tab="t('detail.request')">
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

          <n-tab-pane name="logs" :tab="t('detail.logs')">
            <n-log v-if="logs.length" :log="logs.join('\n')" :font-size="12" trim class="log" />
            <n-empty v-else :description="t('detail.noLogs')" style="padding: 40px 0" />
          </n-tab-pane>
        </n-tabs>
      </template>
    </n-drawer-content>
  </n-drawer>
</template>

<style scoped>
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
.log {
  background: var(--fd-surface-2);
  border-radius: 8px;
  padding: 8px;
}
</style>
