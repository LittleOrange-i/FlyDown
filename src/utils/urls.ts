/** 渲染进程专用工具（不能引用主进程模块） */

/** 与主进程 expandWildcardUrls 逻辑一致：多行 + [n-m] 通配符展开 */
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

export function extOf(filename: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(filename)
  return m ? m[1].toLowerCase() : ''
}
