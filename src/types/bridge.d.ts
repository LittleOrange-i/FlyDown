/** window.flydown 全局类型声明 */
import type { IpcChannels, PushChannel, PushEvents } from '../../electron/shared/types'

export interface FlydownBridge {
  invoke<K extends keyof IpcChannels>(
    channel: K,
    payload: IpcChannels[K]['payload']
  ): Promise<IpcChannels[K]['result']>
  invoke(channel: string, payload?: unknown): Promise<unknown>
  on<K extends PushChannel>(channel: K, listener: (payload: PushEvents[K]) => void): () => void
  on(channel: string, listener: (...args: unknown[]) => void): () => void
  platform: string
}

declare global {
  interface Window {
    flydown: FlydownBridge
  }
}

export {}
