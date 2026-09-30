/** 文件名相关纯函数：主进程与渲染进程共用（禁止引用 node 模块） */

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
  // 按 Unicode 码点截断：直接 slice 会切断代理对（emoji 等）产生非法字符
  return Array.from(n).slice(0, 200).join('')
}

/**
 * 从 URL 提取文件名（优先查询参数 filename= / response-content-disposition=）
 * 无法识别时返回空字符串，交由调用方决定是否回退到默认名。
 */
export function filenameFromUrl(url: string): string {
  try {
    const u = new URL(url)
    // CDN 常见约定：?filename=x.gguf 或 ?response-content-disposition=attachment; filename="x.gguf"
    const qf = u.searchParams.get('filename') || u.searchParams.get('response-content-disposition')
    if (qf) {
      let name = qf
      const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(qf)
      if (m) name = m[1]
      try {
        name = decodeURIComponent(name)
      } catch {
        /* 保留原样 */
      }
      if (name.trim()) return sanitizeFilename(name)
    }
    const p = decodeURIComponent(u.pathname)
    let name = p.split(/[\\/]/).pop() || ''
    if (!name) {
      // 无路径文件名（如 https://example.com/）时用主机名兜底
      name = u.hostname.replace(/[^\w.-]/g, '_') + '_index.html'
    }
    return sanitizeFilename(name)
  } catch {
    return ''
  }
}
