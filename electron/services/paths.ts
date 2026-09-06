/** 资源路径解析（开发态 / 打包态） */
import { app } from 'electron'
import { resolve, join } from 'node:path'

/** 项目根（开发态）；打包后为 resources 目录 */
export function appResourceDir(): string {
  if (app.isPackaged) return process.resourcesPath
  return resolve(__dirname, '..', '..')
}

export function iconPath(name = 'icon.png'): string {
  if (app.isPackaged) return join(process.resourcesPath, 'icons', name)
  return resolve(appResourceDir(), 'resources', 'icons', name)
}

export function trayIconPath(): string {
  return iconPath(process.platform === 'win32' ? 'tray.png' : 'tray@2x.png')
}

/** 浏览器扩展目录（打包时经 extraResources 布置） */
export function extensionDir(): string {
  if (app.isPackaged) return join(process.resourcesPath, 'extension')
  return resolve(appResourceDir(), 'extension')
}

export function isMac(): boolean {
  return process.platform === 'darwin'
}
