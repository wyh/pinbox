const $ = id => document.getElementById(id)
const status = message => { $('status').textContent = message }
const encoder = new TextEncoder()
const decoder = new TextDecoder()
let session
let mode = 'file'
let file
let currentShare
let sender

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
async function run(button, action) {
  button.disabled = true
  status('')
  try { await action() } catch (error) { status(error.message) } finally { button.disabled = false }
}
function setMode(value) {
  mode = value
  $('text').hidden = value !== 'text'
  $('drop').hidden = value !== 'file'
  $('text-tab').setAttribute('aria-pressed', String(value === 'text'))
  $('file-tab').setAttribute('aria-pressed', String(value === 'file'))
}
function setFile(value) {
  file = value
  $('file-label').textContent = value?.name || '选择文件或拖到这里'
}
async function refresh() {
  session = await (await request('/api/session')).json()
  $('logout').hidden = !session.email
  $('login').hidden = true
  $('retention-label').textContent = session.directDownloads ? '保留时长' : '有效期'
  for (const option of $('hours').options) {
    option.textContent = (session.directDownloads ? '约 ' : '') + option.value + ' 小时'
  }
  $('quota').textContent = session.email
    ? `今日已用 ${session.used}/${session.dailyUploads} 次 · 单次上限 ${(session.maxBytes / 1048576).toFixed(1)} MiB`
    : `单次上限 ${(session.maxBytes / 1048576).toFixed(1)} MiB`
}
const hex = bytes => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
async function encrypt(content, name, text) {
  const metadata = encoder.encode(JSON.stringify({ name, text }))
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
  const rawKey = Uint8Array.from(fragment.match(/../g), byte => parseInt(byte, 16))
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
const fromHex = value => Uint8Array.from(value.match(/../g), byte => parseInt(byte, 16))
const pairingAlgorithm = { name: 'RSA-OAEP', hash: 'SHA-256' }
const pause = () => new Promise(resolve => setTimeout(resolve, 2000))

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
function showSenderState(message) {
  $('code-result').hidden = !message
  $('pairing-state').textContent = message
  $('pickup-code').hidden = !sender?.token
  $('cancel-pairing').hidden = !sender
}
async function createPickup() {
  if (!crypto.subtle) throw new Error('请通过 HTTPS 打开此页面')
  const share = currentShare
  const active = {}
  sender = active
  showSenderState('正在创建分享码')
  try {
    const { code, token } = await pairingRequest('create', { id: share.id })
    active.token = token
    if (sender !== active) {
      await pairingRequest('cancel', { token }).catch(() => {})
      return
    }
    $('pickup-code').textContent = code
    showSenderState('请保持此窗口打开。关闭后分享码失效。')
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
            showSenderState('配对成功，链接已发送。现在可以关闭窗口。')
          }
          return
        }
      } catch (error) {
        if (error.status && error.status < 500) throw error
      }
      await pause()
    }
    if (sender === active) throw new Error('分享码已失效，请重新创建')
  } catch (error) {
    if (sender === active) {
      closeSender()
      showSenderState(error.message)
    }
  }
}
async function redeemPickup() {
  const code = $('pickup-input').value.trim()
  if (!/^\d{6}$/.test(code)) throw new Error('请输入 6 位数字分享码')
  if (!crypto.subtle) throw new Error('请通过 HTTPS 打开此页面')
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
    // A lost response can be retried with the same receiver credentials.
    await pairingRequest('join', join)
  }
  status('配对成功，正在接收链接…')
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
  throw new Error('配对已超时，请在发送端重新创建分享码')
}
async function publish() {
  if (!session) await refresh()
  const text = mode === 'text'
  const value = text ? encoder.encode($('text').value) : file
  if (!value || !(text ? value.byteLength : value.size)) throw new Error(text ? '请输入文本' : '请选择非空文件')
  if ((text ? value.byteLength : value.size) > session.maxBytes) throw new Error('内容超过大小上限')
  if (!session.email) {
    $('login').hidden = false
    $('email').focus()
    return
  }
  if (!crypto.subtle) throw new Error('请通过 HTTPS 打开此页面')
  const { body, fragment } = await encrypt(text ? value : await value.arrayBuffer(), text ? 'paste.txt' : value.name, text)
  let response
  try {
    response = await request(`/api/shares?hours=${$('hours').value}`, { method: 'POST', body })
  } catch (error) {
    if (error.message === '请先登录') {
      await refresh()
      $('login').hidden = false
    }
    throw error
  }
  const { id } = await response.json()
  closeSender()
  currentShare = { id, fragment }
  showSenderState('')
  $('link').value = `${location.origin}/s/${id}#${fragment}`
  $('result').hidden = false
  $('link').select()
  status('链接已创建')
  await refresh().catch(() => {})
}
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
  try {
    const fragment = location.hash.slice(1)
    if (!/^[a-f0-9]{64}$/.test(fragment)) throw new Error('链接缺少解密密钥')
    if (!crypto.subtle) throw new Error('请通过 HTTPS 打开此页面')
    const ciphertext = await fetchCiphertext(id)
    const { metadata, content } = await decrypt(ciphertext.content, fragment)
    const name = typeof metadata.name === 'string' ? metadata.name : 'download'
    $('title').textContent = name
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
    if ((metadata.text === true || /\.txt$/i.test(name)) && content.byteLength <= 2 * 1048576) {
      $('preview').textContent = decoder.decode(content)
      $('preview').hidden = false
      $('copy-text').hidden = false
      $('copy-text').onclick = () => run($('copy-text'), async () => {
        await navigator.clipboard.writeText($('preview').textContent)
        status('文本已复制')
      })
    }
  } catch (error) {
    $('title').textContent = '无法打开分享'
    status(error.message)
  }
}
const id = location.pathname.match(/^\/s\/([a-f0-9]{32})$/)?.[1]
if (id) {
  await receive(id)
} else {
  $('home-nav').hidden = false
  const showHome = pickup => {
    $('create').hidden = pickup
    $('pickup').hidden = !pickup
    $('show-create').setAttribute('aria-pressed', String(!pickup))
    $('show-pickup').setAttribute('aria-pressed', String(pickup))
    status('')
    if (pickup) $('pickup-input').focus()
  }
  showHome(new URLSearchParams(location.search).has('pickup'))
  $('show-create').onclick = () => showHome(false)
  $('show-pickup').onclick = () => showHome(true)
  $('pickup-form').onsubmit = event => {
    event.preventDefault()
    void run($('redeem'), redeemPickup)
  }
  $('create-code').onclick = () => run($('create-code'), createPickup)
  $('cancel-pairing').onclick = () => {
    closeSender()
    showSenderState('分享码已取消')
  }
  addEventListener('pagehide', () => {
    if (!sender) return
    closeSender()
    showSenderState('分享码已失效，请重新创建')
  })
  $('file-tab').onclick = () => setMode('file')
  $('text-tab').onclick = () => setMode('text')
  $('file').onchange = () => setFile($('file').files[0])
  $('drop').ondragover = event => { event.preventDefault(); $('drop').classList.add('active') }
  $('drop').ondragleave = () => $('drop').classList.remove('active')
  $('drop').ondrop = event => {
    event.preventDefault()
    $('drop').classList.remove('active')
    $('file').value = ''
    setFile(event.dataTransfer.files[0])
  }
  $('share-form').onsubmit = event => { event.preventDefault(); void run($('publish'), publish) }
  $('send-code').onclick = () => run($('send-code'), async () => {
    if (!$('email').reportValidity()) return
    await post('/api/send-code', { email: $('email').value })
    $('code').focus()
    status('验证码已发送')
  })
  $('login').onsubmit = event => {
    event.preventDefault()
    void run($('verify'), async () => {
      await post('/api/verify-code', { email: $('email').value, code: $('code').value })
      $('code').value = ''
      await refresh()
      status('已登录，可以创建链接')
    })
  }
  // Keep login forms from sending values in the URL if implicit submission fires.
  $('login').method = 'post'
  $('logout').onclick = () => run($('logout'), async () => { await post('/api/logout'); await refresh() })
  $('copy-link').onclick = () => run($('copy-link'), async () => {
    $('link').select()
    await navigator.clipboard.writeText($('link').value)
    status('链接已复制')
  })
  await refresh().catch(error => status(error.message))
}
