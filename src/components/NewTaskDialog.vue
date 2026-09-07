<script setup lang="ts">
/** 新建下载任务对话框：单个/批量/通配符 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NModal, NButton, NInput, NInputNumber, NCheckbox, NSelect, NSlider, useMessage } from 'naive-ui'
import { useAppStore } from '../stores/app'
import { useTasksStore } from '../stores/tasks'
import { useSettingsStore } from '../stores/settings'
import { api } from '../api'
import { expandWildcardUrls } from '../utils/urls'
import { useSliderWheel } from '../utils/sliderWheel'
import { extCategory } from '../../electron/shared/constants'
// 与主进程同一份文件名解析实现
import { filenameFromUrl } from '../../electron/shared/filename'

const { t } = useI18n()
const app = useAppStore()
const tasks = useTasksStore()
const settings = useSettingsStore()
const message = useMessage()

const url = ref('')
const filename = ref('')
const saveDir = ref('')
const segments = ref(16)
const limit = ref(0)
const priority = ref<'high' | 'normal' | 'low'>('normal')
const startNow = ref(true)
const creating = ref(false)
// 记录上一次"自动填充"的文件名，用于区分用户手动输入与程序填充
const autoName = ref('')

watch(
  () => app.newTaskOpen,
  (open) => {
    if (open) {
      url.value = app.newTaskUrl || ''
      filename.value = ''
      autoName.value = ''
      const s = settings.settings
      segments.value = s?.download.defaultSegments ?? 16
      limit.value = 0
      priority.value = 'normal'
      startNow.value = true
      saveDir.value = ''
    }
  }
)

const detectedUrls = computed(() => expandWildcardUrls(url.value))

// 单个 URL 且能解析出文件名时自动填入；用户手动改过之后不再覆盖
watch(
  () => [app.newTaskOpen, url.value] as const,
  () => {
    if (!app.newTaskOpen) return
    const name = detectedUrls.value.length === 1 ? filenameFromUrl(detectedUrls.value[0]) : ''
    // 为空或等于上次自动填充值，说明用户没有手改，可以覆盖
    if (!filename.value || filename.value === autoName.value) {
      filename.value = name
      autoName.value = name
    }
  },
  { immediate: true }
)

const priorityOptions = computed(() => [
  { label: t('newTask.priorityHigh'), value: 'high' },
  { label: t('newTask.priorityNormal'), value: 'normal' },
  { label: t('newTask.priorityLow'), value: 'low' }
])

async function pickDir() {
  const dir = await api.pickDir(saveDir.value || settings.settings?.storage.defaultDir)
  if (dir) saveDir.value = dir
}

const canSubmit = computed(() => detectedUrls.value.length > 0 && !creating.value)

// 连接数滑块：点击激活后支持鼠标滚轮调节
const segWheel = useSliderWheel({
  value: segments,
  min: 1,
  max: () => settings.settings?.download.maxSegments ?? 64
})

async function submit() {
  if (!canSubmit.value) return
  creating.value = true
  try {
    const priorityMap = { high: 0, normal: 1, low: 2 } as const
    const res = (await api.createTask({
      url: url.value.trim(),
      filename: filename.value.trim() || undefined,
      saveDir: saveDir.value.trim() || undefined,
      segments: segments.value,
      speedLimitKB: limit.value,
      priority: priorityMap[priority.value],
      startNow: startNow.value
    })) as { ids: string[]; skipped: string[] }
    if (res.ids.length) {
      message.success(`${t('newTask.ok')} × ${res.ids.length}`)
      app.newTaskOpen = false
    } else {
      // 一个都没建成功时给出明确反馈，避免"点了没反应"
      message.error(t('newTask.invalidUrl'))
    }
    if (res.skipped.length) {
      message.warning(t('newTask.invalidUrl') + ` (${res.skipped.length})`)
    }
  } finally {
    creating.value = false
  }
}

// 猜测分类提示
const categoryHint = computed(() => {
  if (!detectedUrls.value.length) return ''
  const first = detectedUrls.value[0]
  const name = filename.value || filenameFromUrl(first)
  return extCategory(name)
})
</script>

<template>
  <n-modal
    v-model:show="app.newTaskOpen"
    preset="card"
    :title="t('newTask.title')"
    style="width: 560px"
    :bordered="false"
    :mask-closable="true"
  >
    <div class="form">
      <div class="field">
        <div class="label">
          {{ t('newTask.url') }}
          <span v-if="detectedUrls.length > 1" class="detected">
            {{ t('newTask.detected', { n: detectedUrls.length }) }}
          </span>
        </div>
        <n-input
          v-model:value="url"
          type="textarea"
          :rows="4"
          :placeholder="t('newTask.urlPlaceholder')"
          class="fd-selectable"
        />
      </div>

      <div class="field" v-if="detectedUrls.length === 1">
        <div class="label">{{ t('newTask.filename') }}</div>
        <n-input v-model:value="filename" :placeholder="filenameFromUrl(detectedUrls[0] || '')" />
      </div>

      <div class="field">
        <div class="label">{{ t('newTask.saveDir') }}</div>
        <div class="dir-row">
          <n-input
            v-model:value="saveDir"
            :placeholder="settings.settings?.storage.defaultDir || ''"
            class="fd-selectable"
          />
          <n-button @click="pickDir">{{ t('newTask.pickDir') }}</n-button>
        </div>
      </div>

      <div class="row2">
        <div
          class="field slider-field"
          :class="{ 'slider-active': segWheel.active.value }"
          :title="t('common.wheelHint')"
          @pointerdown="segWheel.activate()"
          @focusin="segWheel.activate()"
          @focusout="segWheel.deactivate($event)"
          @wheel="segWheel.onWheel($event)"
        >
          <div class="label">{{ t('newTask.segments') }}: <b>{{ segments }}</b></div>
          <n-slider v-model:value="segments" :min="1" :max="settings.settings?.download.maxSegments ?? 64" :step="1" />
        </div>
        <div class="field small">
          <div class="label">{{ t('newTask.limit') }}</div>
          <n-input-number v-model:value="limit" :min="0" :max="1048576" :step="256" style="width: 100%" />
        </div>
      </div>

      <div class="row2">
        <div class="field small">
          <div class="label">{{ t('newTask.priority') }}</div>
          <n-select v-model:value="priority" :options="priorityOptions" />
        </div>
        <div class="field small" style="align-self: end; padding-bottom: 2px">
          <n-checkbox v-model:checked="startNow">{{ t('newTask.startNow') }}</n-checkbox>
        </div>
      </div>
    </div>

    <template #footer>
      <div class="footer">
        <n-button quaternary @click="app.newTaskOpen = false">{{ t('newTask.cancel') }}</n-button>
        <n-button type="primary" :disabled="!canSubmit" :loading="creating" @click="submit">
          {{ t('newTask.ok') }}
        </n-button>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.field .label {
  font-size: 12px;
  color: var(--fd-text-2);
  margin-bottom: 6px;
  display: flex;
  gap: 8px;
  align-items: center;
}
.detected {
  color: var(--fd-primary);
  font-weight: 600;
}
.dir-row {
  display: flex;
  gap: 8px;
}
/* 滑块被点击/聚焦（激活）后高亮，提示此时可用鼠标滚轮调值 */
.slider-field {
  padding: 4px 6px;
  margin: -4px -6px;
  border-radius: 8px;
  transition: box-shadow 0.15s ease;
}
.slider-active {
  box-shadow: 0 0 0 2px rgba(79, 124, 255, 0.35);
}
.row2 {
  display: grid;
  grid-template-columns: 1fr 180px;
  gap: 16px;
}
.footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
