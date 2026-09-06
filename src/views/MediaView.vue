<script setup lang="ts">
/** 媒体嗅探页 */
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NEmpty, NTag, useMessage } from 'naive-ui'
import FdIcon from '../components/FdIcon.vue'
import { api } from '../api'
import { useTasksStore } from '../stores/tasks'
import type { MediaItem } from '../../electron/shared/types'
import { formatBytes, formatDate } from '../utils/format'

const { t } = useI18n()
const items = ref<MediaItem[]>([])
const tasks = useTasksStore()
const message = useMessage()

const typeColor: Record<string, string> = {
  video: '#8b5cf6',
  audio: '#f59e0b',
  m3u8: '#22d3ee',
  mpd: '#10b981'
}

async function load() {
  items.value = await api.listMedia()
}

async function download(item: MediaItem) {
  await api.downloadMedia(item.id)
  message.success(t('newTask.ok') + ' · ' + item.filename)
}

async function copyLink(item: MediaItem) {
  await navigator.clipboard.writeText(item.url)
  message.success(t('media.copyLink'))
}

async function clear() {
  await api.clearMedia()
  await load()
}

onMounted(load)
</script>

<template>
  <div class="media-view">
    <div class="toolbar">
      <div class="title">
        <FdIcon d="M15 10l5-3v10l-5-3|m15 10H4a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-7z" />
        <span>{{ t('media.title') }}</span>
      </div>
      <n-button v-if="items.length" size="small" quaternary type="error" @click="clear">
        {{ t('media.clear') }}
      </n-button>
    </div>

    <div v-if="!items.length" class="fd-empty">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" style="width: 64px; height: 64px; color: #4f7cff">
        <path d="M15 10l5-3v10l-5-3" />
        <rect x="2" y="6" width="13" height="12" rx="2" />
      </svg>
      <div style="font-weight: 600">{{ t('media.empty') }}</div>
      <div style="font-size: 12px">{{ t('media.emptyHint') }}</div>
    </div>

    <div v-else class="list">
      <div v-for="item in items" :key="item.id" class="media-row fd-fade-up">
        <n-tag size="small" round :bordered="false" :color="{ color: typeColor[item.mediaType] ?? '#666', textColor: '#fff' }">
          {{ item.mediaType.toUpperCase() }}
        </n-tag>
        <div class="info">
          <div class="name" :title="item.filename">{{ item.filename }}</div>
          <div class="sub fd-selectable" :title="item.pageUrl">
            {{ item.size > 0 ? formatBytes(item.size) + ' · ' : '' }}{{ item.pageUrl }}
          </div>
        </div>
        <span class="time">{{ formatDate(item.createdAt) }}</span>
        <div class="actions">
          <n-button size="tiny" quaternary @click="copyLink(item)">{{ t('media.copyLink') }}</n-button>
          <n-button size="tiny" type="primary" @click="download(item)">
            <template #icon>
              <FdIcon d="M12 4v10|m8 14 4 4 4-4|M5 20h14" :size="13" />
            </template>
            {{ t('media.download') }}
          </n-button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.media-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  padding: 12px 16px;
  min-height: 0;
}
.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}
.title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
  font-size: 15px;
}
.list {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.media-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  background: var(--fd-surface);
  border: 1px solid var(--fd-border);
  border-radius: 10px;
}
.info {
  flex: 1;
  min-width: 0;
}
.name {
  font-weight: 600;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sub {
  font-size: 11.5px;
  color: var(--fd-text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.time {
  font-size: 11px;
  color: var(--fd-text-3);
  flex-shrink: 0;
}
.actions {
  display: flex;
  gap: 4px;
  flex-shrink: 0;
}
</style>
