/** 扩展弹窗逻辑 */
const $enabled = document.getElementById('enabled')
const $status = document.getElementById('status')
const $list = document.getElementById('list')
const $clear = document.getElementById('clear')
const $token = document.getElementById('token')

// 访问令牌：与应用"设置 → 浏览器接管"中生成的令牌一致才能通过校验（应用未配置令牌时可留空）
chrome.storage.local.get(['token']).then(({ token }) => {
  $token.value = token || ''
})
$token.addEventListener('change', () => {
  chrome.storage.local.set({ token: $token.value.trim() })
})

function render(state) {
  $enabled.checked = state.enabled
  $status.innerHTML = state.connected
    ? `已连接 FlyDown <span class="on">●</span> · 接管模式: ${state.config?.mode === 'auto' ? '自动' : '确认'}`
    : `未连接 FlyDown 应用 <span class="off">●</span>（请先启动 FlyDown）`
  $list.innerHTML = ''
  const items = state.mediaList || []
  if (!items.length) {
    $list.innerHTML = '<div class="empty">暂无嗅探到的媒体资源<br/>播放网页视频后这里会出现可下载项</div>'
    return
  }
  for (const m of items) {
    const row = document.createElement('div')
    row.className = 'item'
    const tag = document.createElement('span')
    tag.className = 'tag'
    tag.textContent = m.mediaType.toUpperCase()
    const info = document.createElement('div')
    info.className = 'info'
    const name = document.createElement('div')
    name.className = 'name'
    name.textContent = m.filename || m.url
    name.title = m.filename || m.url
    const url = document.createElement('div')
    url.className = 'url'
    url.textContent = m.pageUrl || m.url
    url.title = m.url
    info.append(name, url)
    const btn = document.createElement('button')
    btn.className = 'dl'
    btn.textContent = '下载'
    btn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'SEND_MEDIA', url: m.url }, () => void chrome.runtime.lastError)
      btn.textContent = '已发送'
      setTimeout(() => (btn.textContent = '下载'), 1500)
    })
    row.append(tag, info, btn)
    $list.appendChild(row)
  }
}

function refresh() {
  chrome.runtime.sendMessage({ type: 'GET_STATE' }, (state) => {
    if (chrome.runtime.lastError) return
    if (state) render(state)
  })
}

$enabled.addEventListener('change', () => {
  chrome.runtime.sendMessage({ type: 'TOGGLE_ENABLED', value: $enabled.checked }, () => void chrome.runtime.lastError)
})

$clear.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'CLEAR_MEDIA' }, () => {
    void chrome.runtime.lastError
    refresh()
  })
})

refresh()
