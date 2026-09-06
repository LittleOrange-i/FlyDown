<script setup lang="ts">
/** 剪贴板链接 / 浏览器接管确认对话框 */
import { useI18n } from 'vue-i18n'
import { NModal, NButton } from 'naive-ui'
import { useAppStore } from '../stores/app'
import { useTasksStore } from '../stores/tasks'
import { formatBytes } from '../utils/format'

const { t } = useI18n()
const app = useAppStore()
const tasks = useTasksStore()

async function acceptClipboard() {
  const url = app.clipboardAsk?.url
  app.clipboardAsk = null
  if (url) app.openNewTask(url)
}

async function acceptTakeover() {
  const info = app.takeoverAsk
  app.takeoverAsk = null
  if (!info) return
  await tasks.create({
    url: info.url,
    filename: info.filename || undefined,
    referer: info.fromPage || undefined
  })
}
</script>

<template>
  <!-- 剪贴板链接 -->
  <n-modal
    :show="!!app.clipboardAsk"
    preset="dialog"
    type="info"
    :title="t('capture.clipboardTitle')"
    :positive-text="t('common.ok')"
    :negative-text="t('common.cancel')"
    @positive-click="acceptClipboard"
    @negative-click="app.clipboardAsk = null"
    @close="app.clipboardAsk = null"
    @mask-click="app.clipboardAsk = null"
  >
    <div class="ask-body fd-selectable">
      {{ app.clipboardAsk?.url }}
    </div>
  </n-modal>

  <!-- 浏览器接管 -->
  <n-modal
    :show="!!app.takeoverAsk"
    preset="dialog"
    type="info"
    :title="t('capture.takeoverTitle')"
    :positive-text="t('capture.accept')"
    :negative-text="t('capture.ignore')"
    @positive-click="acceptTakeover"
    @negative-click="app.takeoverAsk = null"
    @close="app.takeoverAsk = null"
    @mask-click="app.takeoverAsk = null"
  >
    <div class="ask-body">
      <div class="ask-filename">{{ app.takeoverAsk?.filename }}</div>
      <div v-if="app.takeoverAsk?.size" class="ask-size">{{ formatBytes(app.takeoverAsk.size) }}</div>
      <div v-if="app.takeoverAsk?.fromPage" class="ask-from fd-selectable">
        {{ t('capture.from') }}: {{ app.takeoverAsk.fromPage }}
      </div>
    </div>
  </n-modal>
</template>

<style scoped>
.ask-body {
  font-size: 12.5px;
  word-break: break-all;
  color: var(--fd-text-2);
}
.ask-filename {
  font-weight: 600;
  color: var(--fd-text);
  font-size: 13.5px;
  margin-bottom: 4px;
}
.ask-size {
  margin-bottom: 4px;
}
</style>
