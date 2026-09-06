/**
 * Preload：通过 contextBridge 暴露最小、白名单化的 IPC API。
 * 渲染进程通过 window.flydown 调用。
 */
import { contextBridge, ipcRenderer } from 'electron'
import { INVOKE_CHANNELS, PUSH_CHANNELS } from './shared/constants'

const api = {
  invoke: (channel: string, payload?: unknown): Promise<unknown> => {
    if (!(INVOKE_CHANNELS as readonly string[]).includes(channel)) {
      return Promise.reject(new Error(`channel not allowed: ${channel}`))
    }
    return ipcRenderer.invoke(channel, payload)
  },
  on: (channel: string, listener: (...args: unknown[]) => void): (() => void) => {
    if (!(PUSH_CHANNELS as readonly string[]).includes(channel)) {
      throw new Error(`channel not allowed: ${channel}`)
    }
    const wrapped = (_e: Electron.IpcRendererEvent, ...args: unknown[]) => listener(...args)
    ipcRenderer.on(channel, wrapped)
    return () => ipcRenderer.removeListener(channel, wrapped)
  },
  platform: process.platform
}

contextBridge.exposeInMainWorld('flydown', api)

export type FlydownApi = typeof api
