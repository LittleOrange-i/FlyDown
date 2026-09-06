<script setup lang="ts">
/** 无边框标题栏：Logo + 拖拽区 + 窗口控制按钮（macOS 使用系统红绿灯） */
import { useAppStore } from '../stores/app'
import { computed } from 'vue'

const app = useAppStore()
const isMac = computed(() => app.platform === 'darwin')

async function winControl(action: 'minimize' | 'maximize' | 'close') {
  // 主进程未暴露窗口控制 → 用标准 ipc 通道之外的方式：通过 shell? 不行。
  // 这里直接用 window 内建 API 不存在，走专用通道:
  const api = (window as unknown as { flydown: { invoke: (c: string, p?: unknown) => Promise<unknown> } }).flydown
  if (action === 'minimize') await api.invoke('app:window', { action: 'minimize' })
  else if (action === 'maximize') await api.invoke('app:window', { action: 'maximize' })
  else await api.invoke('app:window', { action: 'close' })
}
</script>

<template>
  <div class="titlebar">
    <div class="tb-left">
      <svg class="logo" viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="lg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="#4f7cff" />
            <stop offset="1" stop-color="#22d3ee" />
          </linearGradient>
        </defs>
        <rect x="10" y="10" width="236" height="236" rx="56" fill="url(#lg)" />
        <rect x="106" y="58" width="44" height="74" rx="4" fill="#fff" />
        <polygon points="74,128 182,128 128,190" fill="#fff" />
        <rect x="70" y="204" width="116" height="18" rx="9" fill="#fff" />
      </svg>
      <span class="app-name">FlyDown</span>
    </div>
    <div class="tb-drag"></div>
    <div v-if="!isMac" class="tb-controls">
      <button class="tb-btn" title="最小化" @click="winControl('minimize')">
        <svg viewBox="0 0 12 12"><path d="M2 6h8" stroke="currentColor" stroke-width="1.2" /></svg>
      </button>
      <button class="tb-btn" title="最大化/还原" @click="winControl('maximize')">
        <svg viewBox="0 0 12 12"><rect x="2.5" y="2.5" width="7" height="7" rx="1" fill="none" stroke="currentColor" stroke-width="1.2" /></svg>
      </button>
      <button class="tb-btn tb-close" title="关闭" @click="winControl('close')">
        <svg viewBox="0 0 12 12"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.2" /></svg>
      </button>
    </div>
    <div v-else class="tb-mac-space"></div>
  </div>
</template>

<style scoped>
.titlebar {
  height: var(--titlebar-height);
  display: flex;
  align-items: center;
  background: var(--fd-surface);
  border-bottom: 1px solid var(--fd-border);
  -webkit-app-region: drag;
  padding-left: 12px;
  flex-shrink: 0;
}
.tb-left {
  display: flex;
  align-items: center;
  gap: 8px;
}
.logo {
  width: 20px;
  height: 20px;
}
.app-name {
  font-weight: 700;
  font-size: 13.5px;
  letter-spacing: 0.3px;
  background: var(--fd-gradient);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
}
.tb-drag {
  flex: 1;
  height: 100%;
}
.tb-controls {
  display: flex;
  height: 100%;
  -webkit-app-region: no-drag;
}
.tb-btn {
  width: 46px;
  height: 100%;
  border: none;
  background: transparent;
  color: var(--fd-text-2);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  outline: none;
  transition: background 0.15s;
}
.tb-btn:hover {
  background: var(--fd-hover);
  color: var(--fd-text);
}
.tb-btn svg {
  width: 12px;
  height: 12px;
}
.tb-close:hover {
  background: #e81123;
  color: #fff;
}
.tb-mac-space {
  width: 78px;
}
</style>
