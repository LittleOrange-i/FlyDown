<script setup lang="ts">
/** 关于页 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '../stores/app'

const { t } = useI18n()
const app = useAppStore()

const techs = computed(() => [
  'Electron ' + (app.electronVersion || ''),
  'Vue 3 + Naive UI',
  'better-sqlite3',
  'Node.js ' + (process.versions.node || '')
])
</script>

<template>
  <div class="about-view">
    <div class="card">
      <svg class="logo" viewBox="0 0 256 256">
        <defs>
          <linearGradient id="about-lg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="#4f7cff" />
            <stop offset="1" stop-color="#22d3ee" />
          </linearGradient>
        </defs>
        <rect x="10" y="10" width="236" height="236" rx="56" fill="url(#about-lg)" />
        <rect x="106" y="58" width="44" height="74" rx="4" fill="#fff" />
        <polygon points="74,128 182,128 128,190" fill="#fff" />
        <rect x="70" y="204" width="116" height="18" rx="9" fill="#fff" />
      </svg>
      <h1 class="fd-gradient-text">FlyDown</h1>
      <p class="desc">{{ t('about.desc') }}</p>

      <div class="rows">
        <div class="row">
          <span class="k">{{ t('about.version') }}</span>
          <span class="v">v{{ app.version }}</span>
        </div>
        <div class="row">
          <span class="k">{{ t('about.electron') }}</span>
          <span class="v">{{ app.electronVersion }}</span>
        </div>
        <div class="row">
          <span class="k">{{ t('about.tech') }}</span>
          <span class="v">{{ techs.join(' · ') }}</span>
        </div>
        <div class="row">
          <span class="k">{{ t('about.license') }}</span>
          <span class="v">{{ t('about.licenseValue') }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.about-view {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: auto;
}
.card {
  text-align: center;
  padding: 40px 56px;
  background: var(--fd-surface);
  border: 1px solid var(--fd-border);
  border-radius: 16px;
  max-width: 560px;
}
.logo {
  width: 84px;
  height: 84px;
}
h1 {
  font-size: 30px;
  margin: 14px 0 6px;
}
.desc {
  color: var(--fd-text-2);
  font-size: 13px;
  line-height: 1.8;
  margin: 0 0 22px;
}
.rows {
  display: flex;
  flex-direction: column;
  gap: 10px;
  text-align: left;
}
.row {
  display: flex;
  gap: 16px;
  font-size: 13px;
}
.k {
  width: 90px;
  color: var(--fd-text-3);
  flex-shrink: 0;
}
.v {
  color: var(--fd-text);
}
</style>
