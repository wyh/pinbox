const $ = id => document.getElementById(id)
const status = message => { $('status').textContent = message }
const encoder = new TextEncoder()
const decoder = new TextDecoder()
let session
let mode = 'file'
let file

async function request(path, options) {
  const response = await fetch(path, options)
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    throw new Error(data.error || '请求失败，请稍后重试')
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
  $('link').value = `${location.origin}/s/${id}#${fragment}`
  $('result').hidden = false
  $('link').select()
  status('链接已创建')
  await refresh().catch(() => {})
}
async function receive(id) {
  $('receive').hidden = false
  try {
    const fragment = location.hash.slice(1)
    if (!/^[a-f0-9]{64}$/.test(fragment)) throw new Error('链接缺少解密密钥')
    if (!crypto.subtle) throw new Error('请通过 HTTPS 打开此页面')
    const response = await request('/api/shares/' + id)
    const { metadata, content } = await decrypt(await response.arrayBuffer(), fragment)
    const name = typeof metadata.name === 'string' ? metadata.name : 'download'
    $('title').textContent = name
    $('expiry').textContent = '有效至 ' + new Date(Number(response.headers.get('x-share-expires'))).toLocaleString()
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
  $('create').hidden = false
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
