<script setup lang="ts">
/** 底部状态栏：全局速度曲线 + 任务计数 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import SpeedChart from './SpeedChart.vue'
import { useAppStore } from '../stores/app'
import { formatSpeed } from '../utils/format'

const { t } = useI18n()
const app = useAppStore()

const statusText = computed(() => {
  if (app.activeCount > 0) {
    return t('status.downloading') + ` · ${app.activeCount}`
  }
  return t('status.waiting')
})
</script>

<template>
  <footer class="statusbar">
    <div class="left">
      <span class="dot" :class="{ on: app.activeCount > 0 }"></span>
      <span>{{ statusText }}</span>
      <span v-if="app.waitingCount > 0" class="muted">· {{ t('nav.waiting') }} {{ app.waitingCount }}</span>
    </div>
    <div class="right">
      <SpeedChart :samples="app.speedSamples" :width="110" :height="20" />
      <span class="speed" :class="{ zero: app.currentSpeed <= 0 }">{{ formatSpeed(app.currentSpeed) }}</span>
    </div>
  </footer>
</template>

<style scoped>
.statusbar {
  height: 30px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 14px;
  background: var(--fd-surface);
  border-top: 1px solid var(--fd-border);
  font-size: 12px;
  color: var(--fd-text-2);
}
.left,
.right {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--fd-text-3);
}
.dot.on {
  background: #22c55e;
  box-shadow: 0 0 6px rgba(34, 197, 94, 0.7);
}
.muted {
  color: var(--fd-text-3);
}
.speed {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  color: var(--fd-primary);
  min-width: 76px;
  text-align: right;
}
.speed.zero {
  color: var(--fd-text-3);
  font-weight: 400;
}
</style>
