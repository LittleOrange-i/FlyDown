/** 设置管理：默认值 + 深合并补丁 + 持久化 */
import { DEFAULT_SETTINGS } from '../shared/constants'
import type { AppSettings, DeepPartial } from '../shared/types'
import { kvGet, kvSet } from './db'
import { createLogger } from './logger'
import { homedir } from 'node:os'
import { join } from 'node:path'

const log = createLogger('settings')
const KEY = 'app-settings-v1'

let cache: AppSettings | null = null

function deepMerge<T>(base: T, patch: DeepPartial<T> | undefined | null): T {
  if (patch === undefined || patch === null) return base
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return patch as T
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    const bv = (base as Record<string, unknown>)[k]
    if (v !== undefined && v !== null && typeof bv === 'object' && bv !== null && !Array.isArray(bv) && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = deepMerge(bv, v as DeepPartial<unknown>)
    } else if (v !== undefined) {
      out[k] = v
    }
  }
  return out as T
}

export function getSettings(): AppSettings {
  if (cache) return cache
  let saved: unknown = null
  try {
    const raw = kvGet(KEY)
    if (raw) saved = JSON.parse(raw)
  } catch (e) {
    log.warn('parse saved settings failed, use defaults:', e)
  }
  const s = deepMerge<AppSettings>(structuredClone(DEFAULT_SETTINGS), saved as DeepPartial<AppSettings>)
  // 存储目录默认值
  if (!s.storage.defaultDir) s.storage.defaultDir = join(homedir(), 'Downloads')
  cache = s
  return s
}

export function setSettings(patch: DeepPartial<AppSettings>): AppSettings {
  const cur = getSettings()
  const next = deepMerge(cur, patch)
  try {
    kvSet(KEY, JSON.stringify(next))
    cache = next
  } catch (e) {
    log.error('save settings failed:', e)
  }
  return next
}

export function exportSettingsJson(): string {
  return JSON.stringify(getSettings(), null, 2)
}

export function importSettingsJson(text: string): AppSettings | null {
  try {
    const parsed = JSON.parse(text)
    return setSettings(parsed as DeepPartial<AppSettings>)
  } catch (e) {
    log.warn('import settings failed:', e)
    return null
  }
}
