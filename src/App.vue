<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import {
  NConfigProvider, NMessageProvider, NDialogProvider, NNotificationProvider,
  darkTheme, zhCN, dateZhCN, enUS, dateEnUS
  // @ts-ignore naive-ui 子模块路径
} from 'naive-ui'
import TitleBar from './components/TitleBar.vue'
import CategorySidebar from './components/CategorySidebar.vue'
import StatusFooter from './components/StatusFooter.vue'
import NewTaskDialog from './components/NewTaskDialog.vue'
import TaskDetailDrawer from './components/TaskDetailDrawer.vue'
import AskDialogs from './components/AskDialogs.vue'
import { useAppStore } from './stores/app'
import { useTasksStore } from './stores/tasks'
import { useSettingsStore } from './stores/settings'
import type { GlobalTheme } from 'naive-ui'

const app = useAppStore()
const tasks = useTasksStore()
const settings = useSettingsStore()

const naiveTheme = computed<GlobalTheme | null>(() => (app.theme === 'dark' ? darkTheme : null))

const themeOverrides = computed(() => ({
  common: {
    primaryColor: '#4f7cff',
    primaryColorHover: '#6b8fff',
    primaryColorPressed: '#3d63d6',
    primaryColorSuppl: '#22d3ee',
    borderRadius: '8px',
    fontFamily:
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
  },
  Card: { borderRadius: '12px' }
}))

const naiveLocale = computed(() => (app.theme === undefined ? zhCN : settings.settings?.system.language === 'en-US' ? enUS : zhCN))
const naiveDateLocale = computed(() => (settings.settings?.system.language === 'en-US' ? dateEnUS : dateZhCN))

onMounted(async () => {
  await app.init()
  await settings.load()
  tasks.subscribe()
  await tasks.load()
})

// 拖拽 URL 到窗口
const dragging = ref(false)
function onDrop(e: DragEvent) {
  dragging.value = false
  const text = e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain') || ''
  if (text && /https?:\/\//i.test(text)) {
    app.openNewTask(text.trim())
  }
}
function onDragOver(e: DragEvent) {
  if (e.dataTransfer?.types.includes('text/uri-list') || e.dataTransfer?.types.includes('text/plain')) {
    dragging.value = true
    e.preventDefault()
  }
}
</script>

<template>
  <n-config-provider
    :theme="naiveTheme"
    :theme-overrides="themeOverrides"
    :locale="naiveLocale"
    :date-locale="naiveDateLocale"
    class="fd-provider"
  >
    <n-message-provider>
      <n-dialog-provider>
        <n-notification-provider>
          <div
            class="app-shell"
            :class="[`theme-${app.theme}`, dragging ? 'fd-drop-active' : '']"
            @drop="onDrop"
            @dragover="onDragOver"
            @dragleave="dragging = false"
          >
            <TitleBar />
            <div class="app-body">
              <CategorySidebar />
              <main class="app-main">
                <router-view />
              </main>
            </div>
            <StatusFooter />
            <NewTaskDialog />
            <TaskDetailDrawer />
            <AskDialogs />
          </div>
        </n-notification-provider>
      </n-dialog-provider>
    </n-message-provider>
  </n-config-provider>
</template>

<style scoped>
.fd-provider {
  height: 100%;
}
.app-shell {
  height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--fd-bg);
  color: var(--fd-text);
  transition: background 0.25s ease;
}
.app-body {
  flex: 1;
  display: flex;
  min-height: 0;
}
.app-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
</style>

<style>
/* 主题变量（浅色/深色） */
.theme-light {
  --fd-bg: #f3f5f9;
  --fd-surface: #ffffff;
  --fd-surface-2: #f7f8fa;
  --fd-border: #e4e7ee;
  --fd-text: #1c1f26;
  --fd-text-2: #5d6577;
  --fd-text-3: #9aa3b5;
  --fd-hover: rgba(28, 31, 38, 0.05);
  --fd-active: rgba(79, 124, 255, 0.1);
}
.theme-dark {
  --fd-bg: #141519;
  --fd-surface: #1b1d23;
  --fd-surface-2: #22242c;
  --fd-border: #2c2f38;
  --fd-text: #e8eaf0;
  --fd-text-2: #a2a9ba;
  --fd-text-3: #6b7280;
  --fd-hover: rgba(255, 255, 255, 0.06);
  --fd-active: rgba(79, 124, 255, 0.16);
}
</style>
