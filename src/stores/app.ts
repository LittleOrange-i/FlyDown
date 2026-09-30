/** 应用全局状态：主题 / 速度曲线 / 对话框状态 */
import { defineStore } from 'pinia'
import { api } from '../api'
import { setLocale } from '../i18n'

export const useAppStore = defineStore('app', {
  state: () => ({
    platform: window.flydown.platform,
    version: '',
    electronVersion: '',
    nodeVersion: '',
    extensionDir: '',
    theme: 'dark' as 'light' | 'dark', // 解析后的实际主题
    systemTheme: 'dark' as 'light' | 'dark',
    speedSamples: [] as number[],
    currentSpeed: 0,
    activeCount: 0,
    waitingCount: 0,
    // 对话框
    newTaskOpen: false,
    newTaskUrl: '',
    clipboardAsk: null as null | { url: string },
    takeoverAsk: null as null | { reqId: string; url: string; filename: string; size: number; fromPage: string },
    // 侧栏折叠
    sidebarCollapsed: false,
    navKey: 'home' as string
  }),
  actions: {
    async init() {
      const info = await api.appInfo()
      this.version = info.version
      this.electronVersion = info.electron
      this.nodeVersion = info.node
      this.extensionDir = info.extensionDir

      // 系统主题监听
      const mq = window.matchMedia('(prefers-color-scheme: light)')
      this.systemTheme = mq.matches ? 'light' : 'dark'
      mq.addEventListener('change', (e) => {
        this.systemTheme = e.matches ? 'light' : 'dark'
      })

      // 推送订阅
      api.on('app:speed', (p) => {
        this.currentSpeed = p.speed
        this.speedSamples = p.samples
        this.activeCount = p.active
        this.waitingCount = p.waiting
      })
      api.on('ui:open-new-task', (p) => this.openNewTask(p.url ?? ''))
      api.on('clipboard:captured', (p) => {
        this.clipboardAsk = { url: p.url }
      })
      api.on('capture:takeover-ask', (p) => {
        this.takeoverAsk = p
      })
    },
    applyTheme(pref: 'light' | 'dark' | 'system') {
      this.theme = pref === 'system' ? this.systemTheme : pref
    },
    openNewTask(url = '') {
      this.newTaskUrl = url
      this.newTaskOpen = true
    },
    setLocaleOf(locale: 'zh-CN' | 'en-US') {
      setLocale(locale)
    }
  }
})
