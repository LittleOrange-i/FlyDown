<script setup lang="ts">
/** 设置页：常规 / 下载 / 存储 / 浏览器接管 / 限速与计划 / 完成后 / 高级 */
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  NCard, NForm, NFormItem, NInput, NInputNumber, NSelect, NSwitch, NButton,
  NSlider, NCheckboxGroup, NCheckbox, NTag, NRadioGroup, NRadio, useMessage
} from 'naive-ui'
import FdIcon from '../components/FdIcon.vue'
import { useSliderWheel } from '../utils/sliderWheel'
import { useSettingsStore } from '../stores/settings'
import { useAppStore } from '../stores/app'
import { api } from '../api'
import { defaultCategoryDir } from '../../electron/shared/constants'
import type { AppSettings, DeepPartial, SpeedSchedule } from '../../electron/shared/types'

const { t } = useI18n()
const settings = useSettingsStore()
const app = useAppStore()
const message = useMessage()

const tab = ref('general')

onMounted(async () => {
  if (!settings.settings) await settings.load()
  await refreshCapture()
})

const s = computed(() => settings.settings)

/* ---------- 常规 ---------- */
const languageOptions = [
  { label: '简体中文', value: 'zh-CN' },
  { label: 'English', value: 'en-US' }
]
const themeOptions = computed(() => [
  { label: t('settings.general.themeLight'), value: 'light' },
  { label: t('settings.general.themeDark'), value: 'dark' },
  { label: t('settings.general.themeSystem'), value: 'system' }
])

function patch(p: DeepPartial<AppSettings>) {
  void settings.update(p)
}

/* ---------- 下载 ---------- */
// 滑块的可写代理：拖动 / 滚轮都走同一条 patch 通道
const maxConcurrent = computed({
  get: () => s.value?.download.maxConcurrent ?? 3,
  set: (v: number) => patch({ download: { maxConcurrent: v } })
})
const defaultSegments = computed({
  get: () => s.value?.download.defaultSegments ?? 16,
  set: (v: number) => patch({ download: { defaultSegments: v } })
})
// 点击激活滑块后可用鼠标滚轮调节
const maxConcurrentWheel = useSliderWheel({ value: maxConcurrent, min: 1, max: () => 20 })
const defaultSegmentsWheel = useSliderWheel({ value: defaultSegments, min: 1, max: () => 64 })

const proxyModeOptions = computed(() => [
  { label: t('settings.download.proxyNone'), value: 'none' },
  { label: t('settings.download.proxyManual'), value: 'manual' }
])
const proxyProtoOptions = computed(() => [
  { label: 'HTTP', value: 'http' },
  { label: 'SOCKS5', value: 'socks5' }
])

/* ---------- 存储 ---------- */
async function pickDefaultDir() {
  const dir = await api.pickDir(s.value?.storage.defaultDir)
  if (dir) patch({ storage: { defaultDir: dir } })
}
async function pickCategoryDir(cat: string) {
  const cur = s.value?.storage.categoryDirs[cat as never]
  const fallback = cat === 'model' ? defaultCategoryDir('model', s.value?.storage.defaultDir ?? '') : s.value?.storage.defaultDir
  const dir = await api.pickDir(cur || fallback)
  if (dir) {
    const dirs = { ...s.value!.storage.categoryDirs, [cat]: dir }
    patch({ storage: { categoryDirs: dirs } })
  }
}
function clearCategoryDir(cat: string) {
  const dirs = { ...s.value!.storage.categoryDirs, [cat]: '' }
  patch({ storage: { categoryDirs: dirs } })
}

/* ---------- 接管 ---------- */
const captureStatus = ref<{ listening: boolean; port: number; clients: number } | null>(null)
async function refreshCapture() {
  captureStatus.value = await api.captureStatus()
}
async function openExtDir() {
  await api.openPath(app.extensionDir)
}
// 访问令牌：生成后在扩展弹窗粘贴同一令牌，防止本机其它程序伪造接管/嗅探请求
function genCaptureToken() {
  const buf = new Uint8Array(16)
  crypto.getRandomValues(buf)
  const token = Array.from(buf).map((b) => b.toString(16).padStart(2, '0')).join('')
  patch({ capture: { token } })
}
async function copyCaptureToken() {
  const token = s.value?.capture.token
  if (!token) return
  await navigator.clipboard.writeText(token)
  message.success(t('settings.capture.tokenCopied'))
}
function clearCaptureToken() {
  patch({ capture: { token: '' } })
}

/* ---------- 限速计划 ---------- */
const dayOptions = computed(() =>
  [0, 1, 2, 3, 4, 5, 6].map((d) => ({ label: t(`settings.speed.weekday.${d}`), value: d }))
)

function addSchedule() {
  const sched: SpeedSchedule = {
    enabled: true,
    start: '09:00',
    end: '18:00',
    limitKB: 1024,
    days: [1, 2, 3, 4, 5]
  }
  patch({ speedSchedules: [...(s.value?.speedSchedules ?? []), sched] })
}
function updateSchedule(i: number, p: Partial<SpeedSchedule>) {
  const list = (s.value?.speedSchedules ?? []).map((x, idx) => (idx === i ? { ...x, ...p } : x))
  patch({ speedSchedules: list })
}
function removeSchedule(i: number) {
  patch({ speedSchedules: (s.value?.speedSchedules ?? []).filter((_, idx) => idx !== i) })
}

/* ---------- 高级 ---------- */
const logLevelOptions = ['debug', 'info', 'warn', 'error'].map((v) => ({ label: v, value: v }))
async function exportSettings() {
  const path = await api.saveFileDialog('flydown-settings.json')
  if (path) {
    await api.exportSettings(path)
    message.success(t('common.saved'))
  }
}
async function importSettingsFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  const path = (file as unknown as { path: string }).path
  if (path) {
    const next = await api.importSettings(path)
    if (next) {
      message.success(t('common.saved'))
      app.applyTheme(next.system.theme)
    }
  }
  input.value = ''
}
</script>

<template>
  <div class="settings-view">
    <n-card :title="t('settings.title')" size="small" class="head-card" :bordered="false">
      <template #header-extra>
        <n-tag size="small" round :bordered="false" type="info">v{{ app.version }}</n-tag>
      </template>
    </n-card>

    <div class="tabs">
      <button v-for="(label, key) in {
        general: t('settings.tabs.general'),
        download: t('settings.tabs.download'),
        storage: t('settings.tabs.storage'),
        capture: t('settings.tabs.capture'),
        speed: t('settings.tabs.speed'),
        done: t('settings.tabs.done'),
        advanced: t('settings.tabs.advanced')
      }" :key="key" class="tab" :class="{ active: tab === key }" @click="tab = key">
        {{ label }}
      </button>
    </div>

    <div class="content" v-if="s">
      <!-- 常规 -->
      <template v-if="tab === 'general'">
        <n-card size="small">
          <n-form label-placement="left" label-width="170">
            <n-form-item :label="t('settings.general.language')">
              <n-select :value="s.system.language" :options="languageOptions" style="width: 200px"
                @update:value="(v: string) => patch({ system: { language: v as never } })" />
            </n-form-item>
            <n-form-item :label="t('settings.general.theme')">
              <n-select :value="s.system.theme" :options="themeOptions" style="width: 200px"
                @update:value="(v: string) => patch({ system: { theme: v as never } })" />
            </n-form-item>
            <n-form-item :label="t('settings.general.autoStart')">
              <n-switch :value="s.system.autoStart" @update:value="(v: boolean) => patch({ system: { autoStart: v } })" />
            </n-form-item>
            <n-form-item :label="t('settings.general.closeToTray')">
              <n-switch :value="s.system.closeToTray" @update:value="(v: boolean) => patch({ system: { closeToTray: v } })" />
            </n-form-item>
            <n-form-item :label="t('settings.general.notifyComplete')">
              <n-switch :value="s.system.notifyComplete" @update:value="(v: boolean) => patch({ system: { notifyComplete: v } })" />
            </n-form-item>
            <n-form-item :label="t('settings.general.notifyCapture')">
              <n-switch :value="s.system.notifyCapture" @update:value="(v: boolean) => patch({ system: { notifyCapture: v } })" />
            </n-form-item>
            <n-form-item :label="t('settings.general.clipboardMonitor')">
              <n-switch :value="s.system.clipboardMonitor" @update:value="(v: boolean) => patch({ system: { clipboardMonitor: v } })" />
            </n-form-item>
            <n-form-item :label="t('settings.general.globalHotkey')">
              <n-input :value="s.system.globalHotkey" style="width: 260px" :placeholder="t('settings.general.hotkeyHint')"
                @update:value="(v: string) => patch({ system: { globalHotkey: v } })" />
            </n-form-item>
          </n-form>
        </n-card>
      </template>

      <!-- 下载 -->
      <template v-else-if="tab === 'download'">
        <n-card size="small">
          <n-form label-placement="left" label-width="190">
            <n-form-item :label="t('settings.download.maxConcurrent')">
              <div
                class="slider-field"
                :class="{ 'slider-active': maxConcurrentWheel.active.value }"
                :title="t('common.wheelHint')"
                style="margin-right: 14px"
                @pointerdown="maxConcurrentWheel.activate()"
                @focusin="maxConcurrentWheel.activate()"
                @focusout="maxConcurrentWheel.deactivate($event)"
                @wheel="maxConcurrentWheel.onWheel($event)"
              >
                <n-slider v-model:value="maxConcurrent" :min="1" :max="20" :step="1" style="width: 260px" />
              </div>
              <b>{{ s.download.maxConcurrent }}</b>
            </n-form-item>
            <n-form-item :label="t('settings.download.defaultSegments')">
              <div
                class="slider-field"
                :class="{ 'slider-active': defaultSegmentsWheel.active.value }"
                :title="t('common.wheelHint')"
                style="margin-right: 14px"
                @pointerdown="defaultSegmentsWheel.activate()"
                @focusin="defaultSegmentsWheel.activate()"
                @focusout="defaultSegmentsWheel.deactivate($event)"
                @wheel="defaultSegmentsWheel.onWheel($event)"
              >
                <n-slider v-model:value="defaultSegments" :min="1" :max="64" :step="1" style="width: 260px" />
              </div>
              <b>{{ s.download.defaultSegments }}</b>
            </n-form-item>
            <n-form-item :label="t('settings.download.maxSegments')">
              <n-input-number :value="s.download.maxSegments" :min="1" :max="128"
                @update:value="(v: number | null) => patch({ download: { maxSegments: v ?? 64 } })" />
            </n-form-item>
            <n-form-item :label="t('settings.download.minSplitSize')">
              <n-input-number :value="s.download.minSplitSizeMB" :min="0.1" :max="100" :step="0.5"
                @update:value="(v: number | null) => patch({ download: { minSplitSizeMB: v ?? 1 } })" />
            </n-form-item>
            <n-form-item :label="t('settings.download.timeout')">
              <n-input-number :value="s.download.timeoutSec" :min="5" :max="300"
                @update:value="(v: number | null) => patch({ download: { timeoutSec: v ?? 30 } })" />
            </n-form-item>
            <n-form-item :label="t('settings.download.retryCount')">
              <n-input-number :value="s.download.retryCount" :min="0" :max="20"
                @update:value="(v: number | null) => patch({ download: { retryCount: v ?? 5 } })" />
            </n-form-item>
            <n-form-item :label="t('settings.download.retryDelay')">
              <n-input-number :value="s.download.retryDelaySec" :min="1" :max="60"
                @update:value="(v: number | null) => patch({ download: { retryDelaySec: v ?? 3 } })" />
            </n-form-item>
            <n-form-item :label="t('settings.download.globalLimit')">
              <n-input-number :value="s.download.globalLimitKB" :min="0" :step="512" style="width: 180px"
                @update:value="(v: number | null) => patch({ download: { globalLimitKB: v ?? 0 } })" />
            </n-form-item>
            <n-form-item :label="t('settings.download.userAgent')">
              <n-input :value="s.download.userAgent" type="textarea" :rows="2" class="fd-selectable"
                @update:value="(v: string) => patch({ download: { userAgent: v } })" />
            </n-form-item>
          </n-form>
        </n-card>
        <n-card :title="t('settings.download.proxy')" size="small" style="margin-top: 12px">
          <n-form label-placement="left" label-width="190">
            <n-form-item :label="t('settings.download.proxyMode')">
              <n-select :value="s.proxy.mode" :options="proxyModeOptions" style="width: 200px"
                @update:value="(v: string) => patch({ proxy: { mode: v as never } })" />
            </n-form-item>
            <template v-if="s.proxy.mode === 'manual'">
              <n-form-item :label="t('settings.download.proxyProtocol')">
                <n-select :value="s.proxy.protocol" :options="proxyProtoOptions" style="width: 200px"
                  @update:value="(v: string) => patch({ proxy: { protocol: v as never } })" />
              </n-form-item>
              <n-form-item :label="t('settings.download.proxyHost')">
                <n-input :value="s.proxy.host" style="width: 260px"
                  @update:value="(v: string) => patch({ proxy: { host: v } })" />
              </n-form-item>
              <n-form-item :label="t('settings.download.proxyPort')">
                <n-input-number :value="s.proxy.port" :min="1" :max="65535"
                  @update:value="(v: number | null) => patch({ proxy: { port: v ?? 7890 } })" />
              </n-form-item>
              <n-form-item :label="t('settings.download.proxyUser')">
                <n-input :value="s.proxy.username" style="width: 260px"
                  @update:value="(v: string) => patch({ proxy: { username: v } })" />
              </n-form-item>
              <n-form-item :label="t('settings.download.proxyPass')">
                <n-input :value="s.proxy.password" type="password" show-password-on="click" style="width: 260px"
                  @update:value="(v: string) => patch({ proxy: { password: v } })" />
              </n-form-item>
            </template>
          </n-form>
        </n-card>
      </template>

      <!-- 存储 -->
      <template v-else-if="tab === 'storage'">
        <n-card size="small">
          <n-form label-placement="left" label-width="190">
            <n-form-item :label="t('settings.storage.defaultDir')">
              <div class="dir-row">
                <n-input :value="s.storage.defaultDir" readonly class="fd-selectable" />
                <n-button @click="pickDefaultDir">{{ t('settings.storage.pick') }}</n-button>
              </div>
            </n-form-item>
            <n-form-item :label="t('settings.storage.diskThreshold')">
              <n-input-number :value="s.storage.diskThresholdMB" :min="0" :step="256"
                @update:value="(v: number | null) => patch({ storage: { diskThresholdMB: v ?? 512 } })" />
            </n-form-item>
          </n-form>
        </n-card>
        <n-card :title="t('settings.storage.categoryDirs')" size="small" style="margin-top: 12px">
          <div class="cat-dirs">
            <div v-for="cat in ['model', 'video', 'audio', 'document', 'image', 'archive', 'program', 'other']" :key="cat" class="cat-row">
              <span class="cat-name">{{ $t(`nav.${cat}`) }}</span>
              <n-input :value="s.storage.categoryDirs[cat as never] || ''" readonly size="small" class="fd-selectable"
                :placeholder="cat === 'model' ? defaultCategoryDir('model', s.storage.defaultDir) : s.storage.defaultDir" />
              <n-button size="small" @click="pickCategoryDir(cat)">{{ t('settings.storage.pick') }}</n-button>
              <n-button v-if="s.storage.categoryDirs[cat as never]" size="small" quaternary @click="clearCategoryDir(cat)">✕</n-button>
            </div>
          </div>
        </n-card>
      </template>

      <!-- 浏览器接管 -->
      <template v-else-if="tab === 'capture'">
        <n-card size="small">
          <n-form label-placement="left" label-width="190">
            <n-form-item :label="t('settings.capture.enabled')">
              <n-switch :value="s.capture.enabled" @update:value="(v: boolean) => patch({ capture: { enabled: v } })" />
            </n-form-item>
            <n-form-item :label="t('settings.capture.status')">
              <span :class="captureStatus?.listening ? 'ok' : 'off'">
                {{ captureStatus?.listening
                  ? t('settings.capture.statusOn', { port: captureStatus.port, n: captureStatus.clients })
                  : t('settings.capture.statusOff') }}
              </span>
            </n-form-item>
            <n-form-item :label="t('settings.capture.port')">
              <n-input-number :value="s.capture.port" :min="1024" :max="65535"
                @update:value="(v: number | null) => patch({ capture: { port: v ?? 21510 } })" />
            </n-form-item>
            <n-form-item :label="t('settings.capture.token')">
              <div class="token-row">
                <div class="dir-row">
                  <n-input :value="s.capture.token" readonly class="fd-selectable" />
                  <n-button size="small" @click="genCaptureToken">{{ t('settings.capture.tokenGen') }}</n-button>
                  <n-button size="small" quaternary :disabled="!s.capture.token" @click="copyCaptureToken">
                    {{ t('settings.capture.tokenCopy') }}
                  </n-button>
                  <n-button v-if="s.capture.token" size="small" quaternary @click="clearCaptureToken">✕</n-button>
                </div>
                <div class="token-hint">{{ t('settings.capture.tokenHint') }}</div>
              </div>
            </n-form-item>
            <n-form-item :label="t('settings.capture.mode')">
              <n-radio-group :value="s.capture.mode" @update:value="(v: string) => patch({ capture: { mode: v as never } })">
                <n-radio value="auto">{{ t('settings.capture.modeAuto') }}</n-radio>
                <n-radio value="ask">{{ t('settings.capture.modeAsk') }}</n-radio>
              </n-radio-group>
            </n-form-item>
            <n-form-item :label="t('settings.capture.extWhitelist')">
              <n-input :value="s.capture.extWhitelist.join(', ')" type="textarea" :rows="3" class="fd-selectable"
                @update:value="(v: string) => patch({ capture: { extWhitelist: v.split(',').map((x) => x.trim()).filter(Boolean) } })" />
            </n-form-item>
            <n-form-item :label="t('settings.capture.minSize')">
              <n-input-number :value="s.capture.minSizeMB" :min="0" :step="1"
                @update:value="(v: number | null) => patch({ capture: { minSizeMB: v ?? 0 } })" />
            </n-form-item>
            <n-form-item :label="t('settings.capture.excluded')">
              <n-input :value="s.capture.excludedDomains.join('\n')" type="textarea" :rows="3" class="fd-selectable"
                @update:value="(v: string) => patch({ capture: { excludedDomains: v.split('\n').map((x) => x.trim()).filter(Boolean) } })" />
            </n-form-item>
          </n-form>
        </n-card>
        <n-card :title="t('settings.capture.installGuide')" size="small" style="margin-top: 12px">
          <ol class="steps">
            <li>{{ t('settings.capture.installStep1') }}</li>
            <li>{{ t('settings.capture.installStep2') }}</li>
            <li>{{ t('settings.capture.installStep3') }}</li>
            <li>{{ t('settings.capture.installStep4') }}</li>
          </ol>
          <n-button type="primary" size="small" @click="openExtDir">
            <template #icon>
              <FdIcon d="M4 5h16v14H4V5z|m9 10 2 2 4-4" />
            </template>
            {{ t('settings.capture.openExtDir') }}
          </n-button>
        </n-card>
      </template>

      <!-- 限速与计划 -->
      <template v-else-if="tab === 'speed'">
        <n-card :title="t('settings.speed.schedules')" size="small">
          <n-button size="small" type="primary" ghost @click="addSchedule" style="margin-bottom: 10px">
            {{ t('settings.speed.add') }}
          </n-button>
          <div v-for="(sched, i) in s.speedSchedules" :key="i" class="sched-row">
            <n-switch size="small" :value="sched.enabled" @update:value="(v: boolean) => updateSchedule(i, { enabled: v })" />
            <input type="time" class="time-input" :value="sched.start" @change="updateSchedule(i, { start: ($event.target as HTMLInputElement).value })" />
            <span>—</span>
            <input type="time" class="time-input" :value="sched.end" @change="updateSchedule(i, { end: ($event.target as HTMLInputElement).value })" />
            <n-input-number size="small" :value="sched.limitKB" :min="1" :step="256" style="width: 140px"
              @update:value="(v: number | null) => updateSchedule(i, { limitKB: v ?? 1024 })" />
            <n-checkbox-group :value="sched.days" size="small" @update:value="(v: (string | number)[]) => updateSchedule(i, { days: v.map(Number) })">
              <n-checkbox v-for="d in [0, 1, 2, 3, 4, 5, 6]" :key="d" :value="d" :label="t(`settings.speed.weekday.${d}`)" />
            </n-checkbox-group>
            <n-button size="small" quaternary type="error" @click="removeSchedule(i)">✕</n-button>
          </div>
          <div v-if="!s.speedSchedules.length" class="empty-line">—</div>
        </n-card>
        <n-card size="small" style="margin-top: 12px">
          <n-form label-placement="left" label-width="190">
            <n-form-item :label="t('settings.speed.timerStart')">
              <n-switch :value="s.timerStart.enabled" @update:value="(v: boolean) => patch({ timerStart: { enabled: v } })" />
              <input type="time" class="time-input" style="margin-left: 12px" :value="s.timerStart.time"
                @change="patch({ timerStart: { time: ($event.target as HTMLInputElement).value } })" />
            </n-form-item>
            <n-form-item :label="t('settings.speed.timerPause')">
              <n-switch :value="s.timerPause.enabled" @update:value="(v: boolean) => patch({ timerPause: { enabled: v } })" />
              <input type="time" class="time-input" style="margin-left: 12px" :value="s.timerPause.time"
                @change="patch({ timerPause: { time: ($event.target as HTMLInputElement).value } })" />
            </n-form-item>
          </n-form>
        </n-card>
      </template>

      <!-- 完成后 -->
      <template v-else-if="tab === 'done'">
        <n-card size="small">
          <n-form label-placement="left" label-width="190">
            <n-form-item :label="t('settings.done.action')">
              <n-select :value="s.afterDone.action" style="width: 260px" :options="[
                { label: t('settings.done.none'), value: 'none' },
                { label: t('settings.done.shutdown'), value: 'shutdown' },
                { label: t('settings.done.sleep'), value: 'sleep' },
                { label: t('settings.done.quit'), value: 'quit' }
              ]" @update:value="(v: string) => patch({ afterDone: { action: v as never } })" />
            </n-form-item>
            <n-form-item :label="t('settings.done.confirm')">
              <n-switch :value="s.afterDone.confirm" @update:value="(v: boolean) => patch({ afterDone: { confirm: v } })" />
            </n-form-item>
          </n-form>
        </n-card>
      </template>

      <!-- 高级 -->
      <template v-else-if="tab === 'advanced'">
        <n-card size="small">
          <n-form label-placement="left" label-width="190">
            <n-form-item :label="t('settings.advanced.logLevel')">
              <n-select :value="s.advanced.logLevel" :options="logLevelOptions" style="width: 160px"
                @update:value="(v: string) => patch({ advanced: { logLevel: v as never } })" />
            </n-form-item>
            <n-form-item :label="t('settings.advanced.dataDir')">
              <span class="fd-selectable path">{{ app.extensionDir }}</span>
            </n-form-item>
            <n-form-item label=" ">
              <div class="btn-row">
                <n-button size="small" @click="exportSettings">{{ t('settings.advanced.export') }}</n-button>
                <label class="import-label">
                  <input type="file" accept=".json" style="display: none" @change="importSettingsFile" />
                  <n-button size="small" tag="span">{{ t('settings.advanced.import') }}</n-button>
                </label>
              </div>
            </n-form-item>
          </n-form>
        </n-card>
      </template>
    </div>
  </div>
</template>

<style scoped>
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
.settings-view {
  flex: 1;
  overflow-y: auto;
  padding: 12px 16px;
}
.head-card {
  background: var(--fd-surface);
}
.tabs {
  display: flex;
  gap: 4px;
  margin: 10px 0;
  flex-wrap: wrap;
}
.tab {
  border: none;
  background: transparent;
  color: var(--fd-text-2);
  font-size: 12.5px;
  padding: 6px 14px;
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.tab:hover {
  background: var(--fd-hover);
}
.tab.active {
  background: var(--fd-active);
  color: var(--fd-primary);
  font-weight: 600;
}
.content :deep(.n-card) {
  background: var(--fd-surface);
}
.dir-row {
  display: flex;
  gap: 8px;
  width: 100%;
}
.token-row {
  width: 100%;
}
.token-hint {
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--fd-text-3);
  line-height: 1.5;
}
.cat-dirs {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cat-row {
  display: grid;
  grid-template-columns: 60px 1fr auto auto;
  gap: 8px;
  align-items: center;
}
.cat-name {
  font-size: 12.5px;
  color: var(--fd-text-2);
}
.steps {
  margin: 0 0 12px 18px;
  padding: 0;
  font-size: 12.5px;
  color: var(--fd-text-2);
  line-height: 2;
}
.ok {
  color: #22c55e;
  font-weight: 600;
}
.off {
  color: var(--fd-text-3);
}
.sched-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 0;
  flex-wrap: wrap;
}
.time-input {
  border: 1px solid var(--fd-border);
  background: var(--fd-surface-2);
  color: var(--fd-text);
  border-radius: 6px;
  padding: 3px 6px;
  font-size: 12px;
  outline: none;
}
.empty-line {
  color: var(--fd-text-3);
  text-align: center;
  padding: 12px;
}
.path {
  font-size: 12px;
  color: var(--fd-text-2);
}
.btn-row {
  display: flex;
  gap: 10px;
}
.import-label {
  cursor: pointer;
}
</style>
