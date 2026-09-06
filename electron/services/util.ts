/** 通用工具：文件名处理、去重、磁盘空间、通配符 URL 展开 */
import { existsSync, statfsSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'

/** 过滤 Windows/macOS 非法文件名字符 */
export function sanitizeFilename(name: string): string {
  let n = (name || '').trim()
  // 去掉非法字符
  n = n.replace(/[\\/:*?"<>|\r\n\t]/g, '_')
  // 去掉末尾点和空格（Windows）
  n = n.replace(/[. ]+$/, '')
  if (!n || n === '.') n = 'download'
  // Windows 保留名
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
  const base = n.replace(/\.[^.]*$/, '')
  const ext = n.slice(base.length)
  if (reserved.test(base)) n = '_' + base + ext
  return n.slice(0, 200)
}

/** 从 URL 提取文件名 */
export function filenameFromUrl(url: string): string {
  try {
    const u = new URL(url)
    let p = decodeURIComponent(u.pathname)
    let name = basename(p)
    if (!name || name === '/' || name === '') {
      name = u.hostname.replace(/[^\w.-]/g, '_') + '_index.html'
    }
    return sanitizeFilename(name)
  } catch {
    return 'download'
  }
}

/** 目标文件名冲突时自动加 (1) (2)... */
export function dedupeFilename(dir: string, filename: string): string {
  const ext = extOf(filename)
  const stem = filename.slice(0, filename.length - ext.length - (ext ? 1 : 0))
  let candidate = filename
  let i = 1
  while (existsSync(join(dir, candidate))) {
    candidate = ext ? `${stem} (${i}).${ext}` : `${stem} (${i})`
    i++
  }
  return candidate
}

export function extOf(filename: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(filename)
  return m ? m[1].toLowerCase() : ''
}

/** 目录剩余磁盘空间（bytes），失败返回 -1 */
export function diskFree(dir: string): number {
  try {
    // Node 18.15+ fs.statfs
    const s = statfsSync(dir)
    return s.bavail * s.bsize
  } catch {
    return -1
  }
}

/**
 * 展开批量 URL 通配符：
 *   http://x/file[001-100].zip   → 逐个数字（按位数补零）
 *   http://x/file[1-100:2].zip   → 步长 2
 * 不含通配符则原样返回单元素。
 */
export function expandWildcardUrls(input: string): string[] {
  const urls: string[] = []
  for (const rawLine of input.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    for (const piece of line.split(/\s+/)) {
      const u = piece.trim()
      if (!u) continue
      const m = /\[(\d+)-(\d+)(?::(\d+))?\]/.exec(u)
      if (!m) {
        if (/^https?:\/\//i.test(u) || /^ftp:\/\//i.test(u)) urls.push(u)
        continue
      }
      const startStr = m[1]
      const end = parseInt(m[2], 10)
      const start = parseInt(startStr, 10)
      const step = m[3] ? Math.max(1, parseInt(m[3], 10)) : 1
      if (end - start > 10000 || end < start) continue
      const pad = startStr.length
      for (let i = start; i <= end; i += step) {
        urls.push(u.replace(m[0], String(i).padStart(pad, '0')))
      }
    }
  }
  return [...new Set(urls)]
}

export function randomId(): string {
  return (
    Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10) + '-' + Math.random().toString(36).slice(2, 6)
  )
}

export { join, dirname, basename }
