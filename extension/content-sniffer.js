/**
 * 内容脚本：扫描页面 DOM 中的 video/audio/source 资源，发给后台。
 * 配合后台 webRequest 观察到的流媒体，构成完整嗅探能力。
 */
;(function () {
  if (window.__flydownSniffed) return
  window.__flydownSniffed = true

  const found = new Set()

  function absolute(url) {
    try {
      return new URL(url, location.href).toString()
    } catch {
      return null
    }
  }

  function scan() {
    const items = []
    const els = document.querySelectorAll('video, audio, source')
    for (const el of els) {
      const src = el.getAttribute('src') || ''
      if (!src || src.startsWith('blob:') || src.startsWith('data:')) continue
      const url = absolute(src)
      if (!url || found.has(url)) continue
      found.add(url)
      const tag = el.tagName.toLowerCase()
      const ext = (/\.([a-z0-9]{1,8})$/i.exec(url.split('?')[0]) || [])[1] || ''
      // URL 带畸形 % 序列时 decodeURIComponent 会抛 URIError，不捕获会中断整轮扫描
      let name = ''
      try {
        name = decodeURIComponent(url.split('/').pop().split('?')[0]) || ''
      } catch {
        name = url.split('/').pop().split('?')[0] || ''
      }
      items.push({
        url,
        pageUrl: location.href,
        filename: name || `media_${Date.now()}`,
        mediaType: tag === 'audio' ? 'audio' : ext === 'm3u8' ? 'm3u8' : 'video',
        size: 0
      })
    }
    if (items.length) {
      try {
        chrome.runtime.sendMessage({ type: 'DOM_MEDIA', items }, () => void chrome.runtime.lastError)
      } catch { /* 扩展上下文失效 */ }
    }
  }

  // 初次扫描 + DOM 变化时防抖扫描
  scan()
  let timer = null
  const mo = new MutationObserver(() => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(scan, 800)
  })
  mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] })
})()
