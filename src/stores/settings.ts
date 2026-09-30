/** 设置状态管理 */
import { defineStore } from 'pinia'
import { api } from '../api'
import type { AppSettings, DeepPartial } from '../../electron/shared/types'
import { useAppStore } from './app'
import { setLocale } from '../i18n'

let current: AppSettings | null = null

export const useSettingsStore = defineStore('settings', {
  state: () => ({
    settings: null as AppSettings | null
  }),
  actions: {
    async load() {
      this.settings = await api.getSettings()
      current = this.settings
      this.syncSideEffects()
    },
    async update(patch: DeepPartial<AppSettings>) {
      this.settings = await api.setSettings(patch)
      current = this.settings
      this.syncSideEffects()
    },
    syncSideEffects() {
      const s = this.settings
      if (!s) return
      setLocale(s.system.language)
      useAppStore().applyTheme(s.system.theme)
    }
  }
})

/** 供非组件模块同步读取（settings:changed 推送时更新） */
export function getSettings(): AppSettings {
  if (!current) throw new Error('settings not loaded yet')
  return current
}

export function setCachedSettings(s: AppSettings) {
  current = s
}
