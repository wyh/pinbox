const $ = id => document.getElementById(id)
const encoder = new TextEncoder()
const decoder = new TextDecoder()

let session = null
let viewMode = 'create'
let contentMode = 'file'
let selectedHours = '24'
let file = null
let currentShare = null
let sender = undefined
let toastTimer = null
let cooldownTimer = null
let cooldownUntil = 0
let lastSentEmail = ''
let dragDepth = 0
let fileThumbUrl = null
let receivePreviewUrl = null

const IMAGE_MIMES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
}
const VIDEO_MIMES = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
}
const AUDIO_MIMES = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  opus: 'audio/ogg',
}
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'json', 'yaml', 'yml', 'toml', 'xml', 'csv', 'tsv',
  'log', 'ini', 'conf', 'cfg', 'env', 'sh', 'bash', 'zsh', 'js', 'mjs', 'cjs',
  'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'rb', 'php', 'java', 'kt', 'swift',
  'c', 'h', 'cpp', 'hpp', 'cs', 'css', 'scss', 'less', 'html', 'htm', 'sql',
  'graphql', 'diff', 'patch', 'tex', 'bib', 'r', 'lua', 'vim', 'properties',
])
const TEXT_NAMES = new Set(['readme', 'license', 'dockerfile', 'makefile', 'caddyfile', 'procfile'])

function detectPreview(name, isTextFlag, mime) {
  if (isTextFlag === true) return { kind: 'text', mime: 'text/plain; charset=utf-8' }
  const cleanName = typeof name === 'string' ? name.trim() : ''
  const base = cleanName.split(/[\\/]/).pop().toLowerCase()
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 ? base.slice(dot + 1) : ''
  const safeMime = typeof mime === 'string' ? mime.split(';')[0].trim().toLowerCase() : ''

  if (IMAGE_MIMES[ext] || /^image\/(png|jpe?g|gif|webp|avif|bmp|x-icon)$/.test(safeMime)) {
    return { kind: 'image', mime: IMAGE_MIMES[ext] || safeMime }
  }
  if (VIDEO_MIMES[ext] || /^video\/(mp4|webm|quicktime|ogg)$/.test(safeMime)) {
    return { kind: 'video', mime: VIDEO_MIMES[ext] || safeMime }
  }
  if (AUDIO_MIMES[ext] || /^audio\/(mpeg|wav|ogg|mp4|aac|flac|webm|opus)$/.test(safeMime)) {
    return { kind: 'audio', mime: AUDIO_MIMES[ext] || safeMime }
  }
  if (TEXT_EXTS.has(ext) || TEXT_NAMES.has(base) ||
      safeMime.startsWith('text/') || safeMime === 'application/json' ||
      safeMime === 'application/xml' || safeMime === 'application/javascript') {
    return { kind: 'text', mime: 'text/plain; charset=utf-8' }
  }
  return { kind: 'none', mime: 'application/octet-stream' }
}

function looksLikeText(buffer) {
  const view = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 8192))
  for (let i = 0; i < view.length; i++) {
    if (view[i] === 0) return false
  }
  return true
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return ''
  const total = Math.round(seconds)
  const hrs = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = n => String(n).padStart(2, '0')
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`
}

// Theme management
function initTheme() {
  try {
    const saved = localStorage.getItem('pinbox-theme')
    if (saved === 'light' || saved === 'dark') {
      document.documentElement.dataset.theme = saved
    }
  } catch {}
  $('theme-toggle').onclick = () => {
    const current = document.documentElement.dataset.theme ||
      (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    const next = current === 'dark' ? 'light' : 'dark'
    document.documentElement.dataset.theme = next
    try { localStorage.setItem('pinbox-theme', next) } catch {}
  }
}

function showToast(message) {
  const el = $('toast')
  el.textContent = message
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.hidden = true }, 2600)
}

function setAlert(id, message) {
  const el = $(id)
  el.textContent = message || ''
  el.hidden = !message
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KiB`
  return `${(bytes / 1048576).toFixed(2).replace(/\.?0+$/, '')} MiB`
}

function fileExtLabel(name) {
  const match = typeof name === 'string' && name.match(/\.([a-zA-Z0-9]{1,4})$/)
  return match ? match[1].toUpperCase() : 'FILE'
}

function formatCodeDisplay(code) {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code
}

async function request(path, options) {
  const response = await fetch(path, options)
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    throw Object.assign(new Error(data.error || '请求失败，请稍后重试'), { status: response.status })
  }
  return response
}

function post(path, data) {
  return request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

async function run(button, action, onError) {
  button.disabled = true
  try {
    await action()
  } catch (error) {
    if (onError) onError(error)
    else showToast(error.message)
  } finally {
    button.disabled = false
    updateComposerValidation()
  }
}

// Crypto helpers (identical wire format)
const hex = bytes => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
const fromHex = value => Uint8Array.from(value.match(/../g), byte => parseInt(byte, 16))
const pairingAlgorithm = { name: 'RSA-OAEP', hash: 'SHA-256' }
const pause = () => new Promise(resolve => setTimeout(resolve, 2000))

async function encrypt(content, name, text, mime) {
  const payload = mime ? { name, text, mime } : { name, text }
  const metadata = encoder.encode(JSON.stringify(payload))
  const plaintext = new Uint8Array(4 + metadata.length + content.byteLength)
  new DataView(plaintext.buffer).setUint32(0, metadata.length)
  plaintext.set(metadata, 4)
  plaintext.set(new Uint8Array(content), 4 + metadata.length)
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext)
  const fragment = hex(new Uint8Array(await crypto.subtle.exportKey('raw', key)))
  return { body: new Blob([iv, ciphertext], { type: 'application/octet-stream' }), fragment }
}

async function decrypt(body, fragment) {
  const bytes = new Uint8Array(body)
  const rawKey = fromHex(fragment)
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt'])
  try {
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, key, bytes.subarray(12))
    const size = new DataView(plaintext).getUint32(0)
    if (size > plaintext.byteLength - 4) throw new Error()
    return { metadata: JSON.parse(decoder.decode(new Uint8Array(plaintext, 4, size))), content: plaintext.slice(4 + size) }
  } catch {
    throw new Error('无法解密，请确认分享链接完整')
  }
}

// Pairing protocol
async function pairingRequest(action, data) {
  return (await request('/api/pairing/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(5000),
  })).json()
}

function closeSender() {
  const active = sender
  sender = undefined
  if (!active?.token) return
  const url = '/api/pairing/cancel'
  const body = new Blob([JSON.stringify({ token: active.token })], { type: 'application/json' })
  if (!navigator.sendBeacon(url, body)) void fetch(url, { method: 'POST', body, keepalive: true }).catch(() => {})
}

function showSenderState(message, { live = false } = {}) {
  $('code-result').hidden = !message
  $('pairing-state').textContent = message
  const hasCode = Boolean(sender?.token)
  $('copy-code-btn').hidden = !hasCode
  $('cancel-pairing').hidden = !sender
  $('pairing-dot').classList.toggle('idle', !live)
  $('create-code').textContent = hasCode ? '重新生成' : '生成分享码'
}

async function createPickup() {
  if (!crypto.subtle) throw new Error('请通过 HTTPS 打开此页面')
  const share = currentShare
  if (!share) return
  closeSender()
  const active = {}
  sender = active
  showSenderState('正在创建分享码…', { live: true })
  try {
    const { code, token } = await pairingRequest('create', { id: share.id })
    active.token = token
    active.code = code
    if (sender !== active) {
      await pairingRequest('cancel', { token }).catch(() => {})
      return
    }
    $('pickup-code').textContent = formatCodeDisplay(code)
    showSenderState('等待接收端输入 · 请保持此页面打开（60 秒有效）', { live: true })
    let ciphertext
    const deadline = performance.now() + 360000
    while (sender === active && performance.now() < deadline) {
      try {
        const { publicKey, delivered } = await pairingRequest('sender', { token })
        if (sender !== active) return
        if (publicKey && !delivered) {
          if (!ciphertext) {
            const key = await crypto.subtle.importKey('spki', fromHex(publicKey), pairingAlgorithm, false, ['encrypt'])
            const link = encoder.encode('/s/' + share.id + '#' + share.fragment)
            ciphertext = hex(new Uint8Array(await crypto.subtle.encrypt(pairingAlgorithm, key, link)))
          }
          if (sender !== active) return
          await pairingRequest('deliver', { token, ciphertext })
        }
        if (publicKey || delivered) {
          if (sender === active) {
            sender = undefined
            showSenderState('配对成功，加密链接已送达对方设备。现在可以关闭窗口。', { live: false })
            showToast('配对成功，链接已发送')
          }
          return
        }
      } catch (error) {
        if (error.status && error.status < 500) throw error
      }
      await pause()
    }
    if (sender === active) throw new Error('分享码已失效，请重新生成')
  } catch (error) {
    if (sender === active) {
      closeSender()
      showSenderState(error.message, { live: false })
    }
  }
}

// OTP 6-cell helpers
const otpCells = () => Array.from(document.querySelectorAll('#otp-grid .otp-cell'))

function getOtpValue() {
  return otpCells().map(cell => cell.value.trim()).join('')
}

function clearOtp() {
  for (const cell of otpCells()) cell.value = ''
}

function initOtpGrid() {
  const cells = otpCells()
  cells.forEach((cell, index) => {
    cell.addEventListener('input', () => {
      setAlert('pickup-error', '')
      const digits = cell.value.replace(/\D/g, '')
      if (!digits) {
        cell.value = ''
        return
      }
      if (digits.length > 1) {
        fillOtpFrom(index, digits)
        return
      }
      cell.value = digits
      if (index < cells.length - 1) cells[index + 1].focus()
    })

    cell.addEventListener('keydown', event => {
      if (event.key === 'Backspace') {
        if (cell.value) {
          cell.value = ''
          return
        }
        if (index > 0) {
          event.preventDefault()
          cells[index - 1].value = ''
          cells[index - 1].focus()
        }
      } else if (event.key === 'ArrowLeft' && index > 0) {
        event.preventDefault()
        cells[index - 1].focus()
      } else if (event.key === 'ArrowRight' && index < cells.length - 1) {
        event.preventDefault()
        cells[index + 1].focus()
      }
    })

    cell.addEventListener('paste', event => {
      const text = event.clipboardData?.getData('text') || ''
      const digits = text.replace(/\D/g, '')
      if (!digits) return
      event.preventDefault()
      fillOtpFrom(digits.length >= 6 ? 0 : index, digits)
    })

    cell.addEventListener('focus', () => cell.select())
  })
}

function fillOtpFrom(startIndex, digits) {
  const cells = otpCells()
  let idx = startIndex
  for (const ch of digits) {
    if (idx >= cells.length) break
    cells[idx].value = ch
    idx++
  }
  const nextFocus = Math.min(idx, cells.length - 1)
  cells[nextFocus].focus()
}

async function redeemPickup() {
  setAlert('pickup-error', '')
  setAlert('pickup-progress', '')
  const code = getOtpValue()
  if (!/^\d{6}$/.test(code)) throw new Error('请输入完整的 6 位数字分享码')
  if (!crypto.subtle) throw new Error('请通过 HTTPS 打开此页面')
  setAlert('pickup-progress', '正在生成临时密钥并建立配对…')
  const keys = await crypto.subtle.generateKey({
    ...pairingAlgorithm, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]),
  }, false, ['encrypt', 'decrypt'])
  const publicKey = hex(new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey)))
  const token = hex(crypto.getRandomValues(new Uint8Array(32)))
  const join = { code, publicKey, token }
  try {
    await pairingRequest('join', join)
  } catch (error) {
    if (error.status && error.status < 500) throw error
    await pairingRequest('join', join)
  }
  setAlert('pickup-progress', '配对成功，正在等待发送端加密传输链接…')
  const deadline = performance.now() + 300000
  while (performance.now() < deadline) {
    let ciphertext
    try {
      ({ ciphertext } = await pairingRequest('receiver', { token }))
    } catch (error) {
      if (error.status && error.status < 500) throw error
    }
    if (ciphertext) {
      const plaintext = await crypto.subtle.decrypt(pairingAlgorithm, keys.privateKey, fromHex(ciphertext))
      const link = decoder.decode(plaintext)
      if (!/^\/s\/[a-f0-9]{32}#[a-f0-9]{64}$/.test(link)) throw new Error('收到的分享链接无效')
      await pairingRequest('ack', { token }).catch(() => {})
      location.assign(link)
      return
    }
    await pause()
  }
  throw new Error('配对已超时，请在发送端重新生成分享码')
}

// Home View & Auth Flow
function isComposerActive() {
  return !shareId && viewMode === 'create' && Boolean(session?.email) && !currentShare
}

function updateHeroCopy() {
  if (viewMode === 'pickup') {
    $('hero-eyebrow').textContent = '跨设备配对 · 接收端免登录'
    $('hero-title').innerHTML = '输入 6 位分享码，<br>跨设备安全取件。'
    $('hero-desc').textContent = '无需登录账号。浏览器生成一次性 RSA 密钥对与发送端完成配对，加密链接直达当前设备。'
  } else {
    $('hero-eyebrow').textContent = '端到端加密 · 零知识临时存储'
    $('hero-title').innerHTML = '端到端加密分享，<br>到期自动清除。'
    $('hero-desc').textContent = '文件与文本均在浏览器本地 AES-256-GCM 加密，解密密钥仅保存在链接锚点中，服务器无法读取任何明文。'
  }
}

function renderHome() {
  $('show-create').setAttribute('aria-pressed', String(viewMode === 'create'))
  $('show-pickup').setAttribute('aria-pressed', String(viewMode === 'pickup'))
  updateHeroCopy()

  const loggedIn = Boolean(session?.email)
  $('user-pill').hidden = !loggedIn
  if (loggedIn) $('user-email').textContent = session.email

  if (session) {
    const limitLabel = formatBytes(session.maxBytes)
    $('retention-label').textContent = session.directDownloads ? '保留时长' : '有效期'
    for (const pill of document.querySelectorAll('.ret-pill')) {
      pill.textContent = `${session.directDownloads ? '约 ' : ''}${pill.dataset.hours} 小时`
    }
    $('drop-hint').textContent = `支持任意格式 · 可直接粘贴文件或截图 · 单次上限 ${limitLabel}`
    $('foot-limit').textContent = `单次上限 ${limitLabel} · 每日 ${session.dailyUploads} 次`
    if (loggedIn) {
      const remaining = Math.max(0, session.dailyUploads - session.used)
      $('quota-badge').textContent = `今日剩余 ${remaining}/${session.dailyUploads} 次`
    }
  }

  const showPickup = viewMode === 'pickup'
  $('pickup-card').hidden = !showPickup
  $('session-loading').hidden = showPickup || Boolean(session)
  $('auth-card').hidden = showPickup || !session || loggedIn
  $('create-card').hidden = showPickup || !loggedIn || Boolean(currentShare)
  $('result-card').hidden = showPickup || !loggedIn || !currentShare

  updateComposerValidation()
}

function setContentMode(value) {
  contentMode = value
  $('drop-wrap').hidden = value !== 'file'
  $('text-wrap').hidden = value !== 'text'
  $('file-tab').setAttribute('aria-pressed', String(value === 'file'))
  $('file-tab').setAttribute('aria-selected', String(value === 'file'))
  $('text-tab').setAttribute('aria-pressed', String(value === 'text'))
  $('text-tab').setAttribute('aria-selected', String(value === 'text'))
  setAlert('create-error', '')
  updateComposerValidation()
  if (value === 'text') $('text').focus()
}

function setHours(hours) {
  selectedHours = hours
  for (const pill of document.querySelectorAll('.ret-pill')) {
    pill.setAttribute('aria-checked', String(pill.dataset.hours === hours))
  }
}

function setFile(value) {
  file = value || null
  if (fileThumbUrl) {
    URL.revokeObjectURL(fileThumbUrl)
    fileThumbUrl = null
  }
  const thumb = $('file-thumb')
  const extBadge = $('file-ext')
  thumb.hidden = true
  thumb.removeAttribute('src')
  extBadge.hidden = false

  const drop = $('drop')
  const hasFile = Boolean(file)
  $('drop-empty').hidden = hasFile
  $('drop-selected').hidden = !hasFile
  drop.classList.toggle('has-file', hasFile)
  drop.classList.remove('is-invalid')
  setAlert('create-error', '')

  if (file) {
    extBadge.textContent = fileExtLabel(file.name)
    $('file-name').textContent = file.name
    const sizeEl = $('file-size')
    const overLimit = session && file.size > session.maxBytes
    const isEmpty = file.size === 0
    sizeEl.classList.toggle('over-limit', Boolean(overLimit || isEmpty))
    if (isEmpty) {
      sizeEl.textContent = '0 B · 不能上传空文件'
      drop.classList.add('is-invalid')
    } else if (overLimit) {
      sizeEl.textContent = `${formatBytes(file.size)} · 超过上限 ${formatBytes(session.maxBytes)}`
      drop.classList.add('is-invalid')
    } else {
      sizeEl.textContent = `${formatBytes(file.size)} · 将在本地加密`
    }

    if (!isEmpty && detectPreview(file.name, false, file.type).kind === 'image') {
      const url = URL.createObjectURL(file)
      fileThumbUrl = url
      thumb.alt = file.name
      thumb.onload = () => {
        if (fileThumbUrl !== url) return
        extBadge.hidden = true
        thumb.hidden = false
      }
      thumb.onerror = () => {
        if (fileThumbUrl !== url) return
        thumb.hidden = true
        extBadge.hidden = false
      }
      thumb.src = url
    }
  }
  updateComposerValidation()
}

function updateComposerValidation() {
  if (!session?.email || !$('publish')) return
  const publishBtn = $('publish')
  if (publishBtn.dataset.busy === '1') return

  const quotaFull = session.used >= session.dailyUploads
  if (quotaFull) {
    setAlert('create-error', `今日分享额度已用完（${session.used}/${session.dailyUploads}），请明日再试。`)
    publishBtn.disabled = true
    return
  }

  if (contentMode === 'file') {
    if (!file) {
      publishBtn.disabled = false
      return
    }
    const invalid = file.size === 0 || file.size > session.maxBytes
    publishBtn.disabled = invalid
    if (file.size === 0) setAlert('create-error', '所选文件为空，请选择包含内容的文件。')
    else if (file.size > session.maxBytes) setAlert('create-error', `文件大小超出单次上限（${formatBytes(session.maxBytes)}）。`)
    else setAlert('create-error', '')
  } else {
    const bytes = encoder.encode($('text').value).byteLength
    const meter = $('text-count').parentElement
    const over = bytes > session.maxBytes
    $('text-count').textContent = `${formatBytes(bytes)} / ${formatBytes(session.maxBytes)}`
    meter.classList.toggle('over-limit', over)
    publishBtn.disabled = over
    if (over) setAlert('create-error', `文本内容超出单次上限（${formatBytes(session.maxBytes)}）。`)
    else setAlert('create-error', '')
  }
}

async function refresh() {
  session = await (await request('/api/session')).json()
  renderHome()
}

// Send-code 60s cooldown
function startCooldown(seconds) {
  cooldownUntil = Date.now() + seconds * 1000
  clearInterval(cooldownTimer)
  const tick = () => {
    const left = Math.ceil((cooldownUntil - Date.now()) / 1000)
    const btn = $('send-code')
    if (left <= 0) {
      clearInterval(cooldownTimer)
      cooldownTimer = null
      btn.disabled = false
      btn.textContent = '重新发送'
    } else {
      btn.disabled = true
      btn.textContent = `${left}s 后重发`
    }
  }
  tick()
  cooldownTimer = setInterval(tick, 500)
}

function resetCooldown() {
  clearInterval(cooldownTimer)
  cooldownTimer = null
  cooldownUntil = 0
  $('send-code').disabled = false
  $('send-code').textContent = '发送验证码'
}

async function publish() {
  setAlert('create-error', '')
  if (!session) await refresh()
  if (!session.email) {
    renderHome()
    setAlert('auth-error', '请先登录邮箱账号后再创建分享')
    return
  }
  if (session.used >= session.dailyUploads) {
    throw new Error('今日分享次数已用完')
  }

  const isText = contentMode === 'text'
  const value = isText ? encoder.encode($('text').value) : file
  if (!value || !(isText ? value.byteLength : value.size)) {
    throw new Error(isText ? '请先输入要分享的文本内容' : '请先拖放或选择一个非空文件')
  }
  if ((isText ? value.byteLength : value.size) > session.maxBytes) {
    throw new Error(`内容超过单次上限（${formatBytes(session.maxBytes)}）`)
  }
  if (!crypto.subtle) throw new Error('请通过 HTTPS 打开此页面')

  const publishBtn = $('publish')
  const label = $('publish-label')
  publishBtn.dataset.busy = '1'
  try {
    label.textContent = '正在本地加密…'
    const displayName = isText ? 'paste.txt' : value.name
    const mimeType = isText ? 'text/plain' : (value.type || '')
    const { body, fragment } = await encrypt(isText ? value : await value.arrayBuffer(), displayName, isText, mimeType)

    label.textContent = '正在安全上传…'
    let response
    try {
      response = await request(`/api/shares?hours=${selectedHours}`, { method: 'POST', body })
    } catch (error) {
      if (error.status === 401 || error.message === '请先登录') {
        await refresh()
        setAlert('auth-error', '登录状态已失效，请重新登录')
        return
      }
      throw error
    }

    const { id } = await response.json()
    closeSender()
    currentShare = { id, fragment, name: displayName, hours: selectedHours }
    showSenderState('')
    $('link').value = `${location.origin}/s/${id}#${fragment}`
    const retentionText = `${session.directDownloads ? '约保留' : '有效'} ${selectedHours} 小时`
    $('result-meta').textContent = `${displayName} · ${retentionText}`
    renderHome()
    $('link').select()
    showToast('加密分享链接已创建')
    await refresh().catch(() => {})
  } finally {
    delete publishBtn.dataset.busy
    label.textContent = '加密并创建链接'
  }
}

function resetToNewShare() {
  closeSender()
  currentShare = null
  showSenderState('')
  setFile(null)
  $('file').value = ''
  $('text').value = ''
  setAlert('create-error', '')
  renderHome()
}

// Receive-by-Link page (/s/<id>#<fragment>)
async function fetchCiphertext(id) {
  const response = await request('/api/shares/' + id)
  if (response.headers.get('content-type')?.startsWith('application/json')) {
    const { ciphertextUrl, hours } = await response.json()
    let object
    try {
      object = await fetch(ciphertextUrl, { credentials: 'omit', cache: 'no-store', redirect: 'error' })
    } catch {
      throw new Error('无法连接文件存储，请稍后重试')
    }
    if (object.status === 404) throw new Error('此分享已移除或已过期')
    if (!object.ok) throw new Error('文件存储暂不可用，请稍后重试')
    return { content: await object.arrayBuffer(), retention: `约保留 ${hours} 小时` }
  }
  const expiry = new Date(Number(response.headers.get('x-share-expires'))).toLocaleString()
  return { content: await response.arrayBuffer(), retention: '有效至 ' + expiry }
}

async function receive(id) {
  $('receive').hidden = false
  $('receive-home-link').hidden = false
  $('receive-loading').hidden = false
  $('receive-ready').hidden = true
  $('receive-error').hidden = true
  try {
    const fragment = location.hash.slice(1)
    if (!/^[a-f0-9]{64}$/.test(fragment)) throw new Error('链接缺少解密密钥，请确认是否复制了完整链接')
    if (!crypto.subtle) throw new Error('请通过 HTTPS 打开此页面')
    const ciphertext = await fetchCiphertext(id)
    const { metadata, content } = await decrypt(ciphertext.content, fragment)
    const name = typeof metadata.name === 'string' && metadata.name ? metadata.name : 'download'

    $('receive-ext').textContent = fileExtLabel(name)
    $('title').textContent = name
    $('receive-size').textContent = formatBytes(content.byteLength)
    $('expiry').textContent = ciphertext.retention
    $('download').hidden = false
    $('download').onclick = () => {
      const url = URL.createObjectURL(new Blob([content], { type: 'application/octet-stream' }))
      const link = document.createElement('a')
      link.href = url
      link.download = name
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 30000)
    }

    const preview = detectPreview(name, metadata.text, metadata.mime)
    if (preview.kind === 'image' || preview.kind === 'video' || preview.kind === 'audio') {
      const url = URL.createObjectURL(new Blob([content], { type: preview.mime }))
      receivePreviewUrl = url
      const mediaWrap = $('media-wrap')
      const mediaStage = $('media-stage')
      const mediaStats = $('media-stats')
      mediaStage.classList.remove('media-stage-video', 'media-stage-audio')
      mediaStats.textContent = ''
      $('open-lightbox').hidden = true

      if (preview.kind === 'image') {
        $('media-label').textContent = '图片预览'
        const img = $('preview-image')
        img.alt = name
        const openLightbox = () => {
          $('lightbox-image').src = url
          $('lightbox-image').alt = name
          $('lightbox').hidden = false
        }
        const closeLightbox = () => { $('lightbox').hidden = true }
        img.onload = () => {
          mediaStats.textContent = `${img.naturalWidth} × ${img.naturalHeight}`
          $('open-lightbox').hidden = false
        }
        img.onerror = () => { mediaWrap.hidden = true }
        img.onclick = openLightbox
        $('open-lightbox').onclick = openLightbox
        $('lightbox-close').onclick = closeLightbox
        $('lightbox').onclick = event => { if (event.target === $('lightbox')) closeLightbox() }
        document.addEventListener('keydown', event => { if (event.key === 'Escape') closeLightbox() })
        img.src = url
        img.hidden = false
        mediaWrap.hidden = false
      } else if (preview.kind === 'video') {
        $('media-label').textContent = '视频预览'
        mediaStage.classList.add('media-stage-video')
        const video = $('preview-video')
        video.onloadedmetadata = () => {
          const parts = []
          if (video.videoWidth && video.videoHeight) parts.push(`${video.videoWidth} × ${video.videoHeight}`)
          const dur = formatDuration(video.duration)
          if (dur) parts.push(dur)
          mediaStats.textContent = parts.join(' · ')
        }
        video.onerror = () => { mediaWrap.hidden = true }
        video.src = url
        video.hidden = false
        mediaWrap.hidden = false
      } else if (preview.kind === 'audio') {
        $('media-label').textContent = '音频预览'
        mediaStage.classList.add('media-stage-audio')
        const audio = $('preview-audio')
        audio.onloadedmetadata = () => {
          mediaStats.textContent = formatDuration(audio.duration)
        }
        audio.onerror = () => { mediaWrap.hidden = true }
        audio.src = url
        audio.hidden = false
        mediaWrap.hidden = false
      }
      addEventListener('pagehide', () => {
        if (receivePreviewUrl) {
          URL.revokeObjectURL(receivePreviewUrl)
          receivePreviewUrl = null
        }
      })
    } else if (preview.kind === 'text' && content.byteLength <= 2 * 1048576 && looksLikeText(content)) {
      const textContent = decoder.decode(content)
      const lines = textContent ? textContent.split('\n').length : 0
      $('preview').textContent = textContent
      $('preview-stats').textContent = `${lines} 行 · ${textContent.length} 字符`
      $('preview-wrap').hidden = false
      $('copy-text').hidden = false
      $('copy-text').onclick = () => run($('copy-text'), async () => {
        await navigator.clipboard.writeText(textContent)
        showToast('文本已复制到剪贴板')
      })
    }

    $('receive-loading').hidden = true
    $('receive-ready').hidden = false
  } catch (error) {
    $('receive-loading').hidden = true
    $('receive-error-msg').textContent = error.message
    $('receive-error').hidden = false
  }
}

// Drag & Drop (zone + full-window) & Paste
function hasDraggedFiles(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files')
}

function initDragAndPaste() {
  const drop = $('drop')
  const fileInput = $('file')
  const overlay = $('drag-overlay')

  drop.addEventListener('click', () => fileInput.click())
  drop.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      fileInput.click()
    }
  })
  $('replace-file').addEventListener('click', event => {
    event.stopPropagation()
    fileInput.click()
  })
  $('clear-file').addEventListener('click', event => {
    event.stopPropagation()
    fileInput.value = ''
    setFile(null)
  })

  fileInput.addEventListener('change', () => {
    if (fileInput.files[0]) setFile(fileInput.files[0])
  })

  drop.addEventListener('dragover', event => {
    event.preventDefault()
    drop.classList.add('active')
  })
  drop.addEventListener('dragleave', () => drop.classList.remove('active'))
  drop.addEventListener('drop', event => {
    event.preventDefault()
    drop.classList.remove('active')
    fileInput.value = ''
    if (event.dataTransfer.files[0]) setFile(event.dataTransfer.files[0])
  })

  // Full-window drag overlay when logged in & composing
  window.addEventListener('dragenter', event => {
    if (!isComposerActive() || !hasDraggedFiles(event)) return
    event.preventDefault()
    dragDepth++
    overlay.hidden = false
  })
  window.addEventListener('dragover', event => {
    if (!isComposerActive() || !hasDraggedFiles(event)) return
    event.preventDefault()
  })
  window.addEventListener('dragleave', event => {
    if (!dragDepth) return
    dragDepth = Math.max(0, dragDepth - 1)
    if (dragDepth === 0) overlay.hidden = true
  })
  window.addEventListener('drop', event => {
    if (!dragDepth && overlay.hidden) return
    event.preventDefault()
    dragDepth = 0
    overlay.hidden = true
    drop.classList.remove('active')
    if (!isComposerActive()) return
    const dropped = event.dataTransfer?.files?.[0]
    if (dropped) {
      setContentMode('file')
      fileInput.value = ''
      setFile(dropped)
    }
  })

  // Paste files/screenshots directly into composer
  window.addEventListener('paste', event => {
    if (!isComposerActive()) return
    const pastedFile = event.clipboardData?.files?.[0]
    if (!pastedFile) return
    event.preventDefault()
    setContentMode('file')
    fileInput.value = ''
    setFile(pastedFile)
    showToast(`已从剪贴板添加：${pastedFile.name}`)
  })
}

// Bootstrap
initTheme()
const shareId = location.pathname.match(/^\/s\/([a-f0-9]{32})$/)?.[1]

if (shareId) {
  await receive(shareId)
} else {
  $('home-nav').hidden = false
  $('home-view').hidden = false
  initOtpGrid()
  initDragAndPaste()

  const switchView = nextMode => {
    viewMode = nextMode
    setAlert('auth-error', '')
    setAlert('create-error', '')
    setAlert('pickup-error', '')
    setAlert('pickup-progress', '')
    renderHome()
    if (nextMode === 'pickup') $('otp-0').focus()
    else if (session && !session.email) $('email').focus()
  }

  viewMode = new URLSearchParams(location.search).has('pickup') ? 'pickup' : 'create'
  renderHome()
  if (viewMode === 'pickup') $('otp-0').focus()

  $('show-create').onclick = () => switchView('create')
  $('show-pickup').onclick = () => switchView('pickup')
  $('goto-pickup').onclick = () => switchView('pickup')

  // Content tabs & retention pills
  $('file-tab').onclick = () => setContentMode('file')
  $('text-tab').onclick = () => setContentMode('text')
  $('text').addEventListener('input', updateComposerValidation)
  for (const pill of document.querySelectorAll('.ret-pill')) {
    pill.onclick = () => setHours(pill.dataset.hours)
  }

  // Auth form
  $('email').addEventListener('input', () => {
    setAlert('auth-error', '')
    if (lastSentEmail && $('email').value.trim().toLowerCase() !== lastSentEmail) {
      resetCooldown()
    }
  })
  $('code').addEventListener('input', () => {
    setAlert('auth-error', '')
    $('code').value = $('code').value.replace(/\D/g, '').slice(0, 6)
  })

  $('send-code').onclick = async () => {
    setAlert('auth-error', '')
    const emailInput = $('email')
    const email = emailInput.value.trim()
    if (!email || !emailInput.checkValidity()) {
      setAlert('auth-error', '请输入有效的邮箱地址')
      emailInput.focus()
      return
    }
    const btn = $('send-code')
    btn.disabled = true
    btn.textContent = '发送中…'
    try {
      await post('/api/send-code', { email })
      lastSentEmail = email.toLowerCase()
      startCooldown(60)
      $('code').focus()
      showToast('验证码已发送，请查收邮件')
    } catch (error) {
      btn.disabled = false
      btn.textContent = '发送验证码'
      setAlert('auth-error', error.message)
    }
  }

  $('login').onsubmit = event => {
    event.preventDefault()
    setAlert('auth-error', '')
    const email = $('email').value.trim()
    const code = $('code').value.trim()
    if (!email || !$('email').checkValidity()) {
      setAlert('auth-error', '请输入有效的邮箱地址')
      $('email').focus()
      return
    }
    if (!/^\d{6}$/.test(code)) {
      setAlert('auth-error', '请输入 6 位数字验证码')
      $('code').focus()
      return
    }
    void run($('verify'), async () => {
      await post('/api/verify-code', { email, code })
      $('code').value = ''
      resetCooldown()
      await refresh()
      showToast('登录成功，可以开始创建分享')
    }, error => setAlert('auth-error', error.message))
  }

  $('logout').onclick = () => run($('logout'), async () => {
    closeSender()
    currentShare = null
    setFile(null)
    $('file').value = ''
    $('text').value = ''
    await post('/api/logout')
    await refresh()
    showToast('已退出登录')
  })

  // Create form
  $('share-form').onsubmit = event => {
    event.preventDefault()
    void run($('publish'), publish, error => setAlert('create-error', error.message))
  }

  // Result actions
  $('new-share').onclick = resetToNewShare
  $('copy-link').onclick = () => run($('copy-link'), async () => {
    $('link').select()
    await navigator.clipboard.writeText($('link').value)
    const btn = $('copy-link')
    btn.textContent = '已复制'
    showToast('分享链接已复制')
    setTimeout(() => { btn.textContent = '复制链接' }, 1800)
  })

  $('copy-code-btn').onclick = async () => {
    if (!sender?.code) return
    try {
      await navigator.clipboard.writeText(sender.code)
      showToast('6 位分享码已复制')
    } catch {}
  }

  $('create-code').onclick = () => run($('create-code'), createPickup)
  $('cancel-pairing').onclick = () => {
    closeSender()
    showSenderState('分享码已取消', { live: false })
  }

  // Pickup form
  $('pickup-form').onsubmit = event => {
    event.preventDefault()
    void run($('redeem'), redeemPickup, error => {
      setAlert('pickup-progress', '')
      setAlert('pickup-error', error.message)
    })
  }

  addEventListener('pagehide', () => {
    if (!sender) return
    closeSender()
    showSenderState('分享码已失效，请重新生成', { live: false })
  })

  await refresh().catch(error => {
    session = { email: null, maxBytes: 10 * 1024 * 1024, dailyUploads: 10, directDownloads: false, used: 0 }
    renderHome()
    setAlert('auth-error', error.message)
  })
}
