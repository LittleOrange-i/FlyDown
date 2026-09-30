<script setup lang="ts">
/** 剪贴板链接 / 浏览器接管确认对话框 */
import { useI18n } from 'vue-i18n'
import { NModal, NButton } from 'naive-ui'
import { useAppStore } from '../stores/app'
import { useTasksStore } from '../stores/tasks'
import { api } from '../api'
import { formatBytes } from '../utils/format'

const { t } = useI18n()
const app = useAppStore()
const tasks = useTasksStore()

async function acceptClipboard() {
  const url = app.clipboardAsk?.url
  app.clipboardAsk = null
  if (url) app.openNewTask(url)
}

// 接管弹窗只能给每个 reqId 答复一次：naive-ui 的 positive/negative 触发后还会补发 close，
// 不去重的话"接受"会被随后的 close 当成"忽略"覆盖
let settledReqId = ''
function settleTakeover(info: NonNullable<typeof app.takeoverAsk>, accepted: boolean) {
  if (settledReqId === info.reqId) return
  settledReqId = info.reqId
  void api.confirmCapture(info.reqId, accepted)
}

async function acceptTakeover() {
  const info = app.takeoverAsk
  app.takeoverAsk = null
  if (!info) return
  settleTakeover(info, true)
  await tasks.create({
    url: info.url,
    filename: info.filename || undefined,
    referer: info.fromPage || undefined
  })
}

function dismissTakeover() {
  const info = app.takeoverAsk
  app.takeoverAsk = null
  if (info) settleTakeover(info, false)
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

  <!-- 浏览器接管：忽略/关闭时浏览器原生下载继续（两阶段确认，先答复再取消原生下载） -->
  <n-modal
    :show="!!app.takeoverAsk"
    preset="dialog"
    type="info"
    :title="t('capture.takeoverTitle')"
    :positive-text="t('capture.accept')"
    :negative-text="t('capture.ignore')"
    @positive-click="acceptTakeover"
    @negative-click="dismissTakeover"
    @close="dismissTakeover"
    @mask-click="dismissTakeover"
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
