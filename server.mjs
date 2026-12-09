import { createServer } from 'node:http'
import { createHmac, randomBytes, randomInt, timingSafeEqual, createHash, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { pipeline } from 'node:stream/promises'
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3'

const env = process.env
for (const name of ['APP_ORIGIN', 'R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'RESEND_API_KEY', 'RESEND_FROM']) {
  if (!env[name]) throw new Error(`Missing ${name}`)
}
const origin = new URL(env.APP_ORIGIN)
if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && origin.hostname === 'localhost')) {
  throw new Error('APP_ORIGIN must use HTTPS or localhost')
}
const publicR2 = env.R2_PUBLIC_ORIGIN ? new URL(env.R2_PUBLIC_ORIGIN) : null
if (publicR2 && (publicR2.protocol !== 'https:' || !/^[a-z0-9.-]+$/.test(publicR2.hostname) ||
    publicR2.username || publicR2.password || publicR2.pathname !== '/' || publicR2.search || publicR2.hash)) {
  throw new Error('R2_PUBLIC_ORIGIN must be an HTTPS origin, without a path')
}
const contentSecurityPolicy = "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" +
  (publicR2 ? `; connect-src 'self' ${publicR2.origin}` : '')
function positiveInteger(value, fallback, max) {
  const number = Number(value ?? fallback)
  if (!Number.isSafeInteger(number) || number < 1 || number > max) throw new Error('Invalid numeric configuration')
  return number
}
const maxBytes = positiveInteger(env.MAX_UPLOAD_BYTES, 10 * 1024 * 1024, 50 * 1024 * 1024)
const dailyUploads = positiveInteger(env.DAILY_UPLOADS, 10, 1000)
const dailyEmails = positiveInteger(env.DAILY_EMAILS, 75, 10000)
const db = new DatabaseSync(env.DB_PATH || '/data/share.sqlite')
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS codes (email TEXT PRIMARY KEY, digest TEXT, expires INTEGER, attempts INTEGER);
  CREATE TABLE IF NOT EXISTS sends (email TEXT, ip TEXT, created INTEGER);
  CREATE INDEX IF NOT EXISTS sends_created ON sends(created);
  CREATE TABLE IF NOT EXISTS sessions (digest TEXT PRIMARY KEY, email TEXT, expires INTEGER);
  CREATE TABLE IF NOT EXISTS shares (id TEXT PRIMARY KEY, email TEXT, created INTEGER, expires INTEGER, hours INTEGER, ready INTEGER DEFAULT 0);
  CREATE INDEX IF NOT EXISTS shares_email_created ON shares(email, created);
  CREATE TABLE IF NOT EXISTS pairings (
    code_digest TEXT UNIQUE,
    sender_digest TEXT PRIMARY KEY,
    share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
    receiver_digest TEXT UNIQUE,
    receiver_key TEXT,
    ciphertext TEXT,
    delivered INTEGER NOT NULL DEFAULT 0,
    expires INTEGER NOT NULL,
    sender_until INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS pairing_pending_share ON pairings(share_id) WHERE delivered = 0;
`)
db.prepare("INSERT OR IGNORE INTO settings VALUES ('otp-key', ?)").run(randomBytes(32).toString('hex'))
const otpKey = db.prepare("SELECT value FROM settings WHERE name = 'otp-key'").get().value
const s3 = new S3Client({
  endpoint: env.R2_ENDPOINT,
  region: 'auto',
  forcePathStyle: true,
  credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  maxAttempts: 2,
})
const hour = 3600000
const day = 24 * hour
const hash = token => createHash('sha256').update(token).digest('hex')
const otpHash = (email, code) => createHmac('sha256', otpKey).update(email + ':' + code).digest('hex')
const assets = new Map([
  ['/', ['text/html; charset=utf-8', readFileSync(new URL('./public/index.html', import.meta.url))]],
  ['/style.css', ['text/css; charset=utf-8', readFileSync(new URL('./public/style.css', import.meta.url))]],
  ['/app.js', ['text/javascript; charset=utf-8', readFileSync(new URL('./public/app.js', import.meta.url))]],
])
const fail = (status, message) => Object.assign(new Error(message), { status })
function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}
async function body(req, limit) {
  if (Number(req.headers['content-length']) > limit) throw fail(413, '内容超过大小上限')
  const chunks = []
  let total = 0
  // Keep the socket open long enough to return 413.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    total += chunk.length
    if (total > limit) throw fail(413, '内容超过大小上限')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total)
}
async function loginInput(req) {
  try {
    const data = JSON.parse(await body(req, 2048))
    const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : ''
    if (email.length > 254 || !/^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(email)) throw new Error()
    return { email, code: data.code }
  } catch (error) {
    if (error.status) throw error
    throw fail(400, '请输入有效的邮箱地址')
  }
}
const cookieFlags = `Path=/; HttpOnly; SameSite=Lax${origin.protocol === 'https:' ? '; Secure' : ''}`
function sessionDigest(req) {
  const token = req.headers.cookie?.match(/(?:^|;\s*)session=([a-f0-9]{64})(?:;|$)/)?.[1]
  return token && hash(token)
}
function user(req) {
  const digest = sessionDigest(req)
  return digest ? db.prepare('SELECT email FROM sessions WHERE digest = ? AND expires > ?').get(digest, Date.now())?.email : undefined
}
function ipAddress(req) {
  if (env.TRUST_PROXY === '1' && typeof req.headers['x-forwarded-for'] === 'string') {
    return req.headers['x-forwarded-for'].split(',').at(-1).trim().slice(0, 64)
  }
  return req.socket.remoteAddress || ''
}
async function sendCode(req, res) {
  const { email } = await loginInput(req)
  const now = Date.now()
  const ip = ipAddress(req)
  const count = db.prepare('SELECT count(*) AS n FROM sends WHERE created > ?')
  const recentEmail = db.prepare('SELECT count(*) AS n FROM sends WHERE email = ? AND created > ?')
  const recentIP = db.prepare('SELECT count(*) AS n FROM sends WHERE ip = ? AND created > ?')
  if (count.get(now - day).n >= dailyEmails || recentEmail.get(email, now - hour).n >= 3 ||
      recentEmail.get(email, now - 60000).n || recentIP.get(ip, now - hour).n >= 20) {
    throw fail(429, '发送过于频繁，请稍后重试')
  }
  const code = String(randomInt(1000000)).padStart(6, '0')
  const digest = otpHash(email, code)
  db.prepare('INSERT INTO sends VALUES (?, ?, ?)').run(email, ip, now)
  db.prepare('INSERT OR REPLACE INTO codes VALUES (?, ?, ?, 0)').run(email, digest, now + 10 * 60000)
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.RESEND_FROM, to: [email], subject: 'Pinbox 登录验证码', text: `验证码：${code}\n10 分钟内有效。` }),
      signal: AbortSignal.timeout(10000),
    })
    await response.body?.cancel()
    if (!response.ok) throw new Error()
  } catch {
    db.prepare('DELETE FROM codes WHERE email = ? AND digest = ?').run(email, digest)
    throw fail(502, '验证码发送失败，请稍后重试')
  }
  json(res, 200, { ok: true })
}
async function verifyCode(req, res) {
  const { email, code } = await loginInput(req)
  const now = Date.now()
  const record = db.prepare('SELECT * FROM codes WHERE email = ? AND expires > ? AND attempts < 5').get(email, now)
  if (!record) throw fail(400, '验证码错误或已失效')
  db.prepare('UPDATE codes SET attempts = attempts + 1 WHERE email = ?').run(email)
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) ||
      !timingSafeEqual(Buffer.from(record.digest), Buffer.from(otpHash(email, code)))) {
    throw fail(400, '验证码错误或已失效')
  }
  db.prepare('DELETE FROM codes WHERE email = ?').run(email)
  const token = randomBytes(32).toString('hex')
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(hash(token), email, now + 14 * day)
  res.setHeader('Set-Cookie', `session=${token}; Max-Age=${14 * 86400}; ${cookieFlags}`)
  json(res, 200, { email })
}
const usage = (email, now) => db.prepare('SELECT count(*) AS n FROM shares WHERE email = ? AND created >= ?').get(email, Math.floor(now / day) * day).n
async function upload(req, res, url) {
  const email = user(req)
  if (!email) throw fail(401, '请先登录')
  const hours = url.searchParams.get('hours') || '24'
  if (hours !== '24' && hours !== '48') throw fail(400, '请选择 24 或 48 小时')
  if (usage(email, Date.now()) >= dailyUploads) throw fail(429, '今日分享次数已用完')
  const ciphertext = await body(req, maxBytes + 8192)
  if (ciphertext.length < 33) throw fail(400, '分享内容为空或格式无效')
  const now = Date.now()
  if (usage(email, now) >= dailyUploads) throw fail(429, '今日分享次数已用完')
  const id = randomBytes(16).toString('hex')
  const expires = now + Number(hours) * hour
  db.prepare('INSERT INTO shares (id, email, created, expires, hours) VALUES (?, ?, ?, ?, ?)').run(id, email, now, expires, Number(hours))
  try {
    await s3.send(new PutObjectCommand({
      Bucket: env.R2_BUCKET, Key: `${hours}h/${id}`, Body: ciphertext, ContentType: 'application/octet-stream',
      CacheControl: 'no-store',
    }), { abortSignal: AbortSignal.timeout(30000) })
    db.prepare('UPDATE shares SET ready = 1 WHERE id = ?').run(id)
  } catch {
    db.prepare('DELETE FROM shares WHERE id = ? AND ready = 0').run(id)
    throw fail(502, '存储暂不可用，请稍后重试')
  }
  json(res, 201, { id, expires })
}
const pairingCodeLifetime = 60000
const pairingDeliveryLifetime = 5 * 60000
const pairingHeartbeat = 10000
const digestPattern = /^[a-f0-9]{64}$/
const pairingCodeDigest = code => createHmac('sha256', otpKey).update('pairing:' + code).digest('hex')
const pairingToken = () => randomBytes(32).toString('hex')
const expiredPairing = () => fail(410, '分享码已失效，请在发送端重新创建')
const deleteExpiredPairings = db.prepare('DELETE FROM pairings WHERE expires <= ? OR (delivered = 0 AND sender_until <= ?)')
function cleanPairings() {
  const now = Date.now()
  deleteExpiredPairings.run(now, now)
}

async function pairingInput(req) {
  try {
    return JSON.parse(await body(req, 2048)) ?? {}
  } catch (error) {
    if (error.status) throw error
    throw fail(400, '配对请求无效')
  }
}
function tokenDigest(token) {
  if (typeof token !== 'string' || !digestPattern.test(token)) throw fail(400, '配对凭据无效')
  return hash(token)
}
async function createPairing(req, res) {
  const email = user(req)
  if (!email) throw fail(401, '请先登录')
  const { id } = await pairingInput(req)
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw fail(400, '分享编号无效')
  const now = Date.now()
  const share = db.prepare('SELECT expires FROM shares WHERE id = ? AND email = ? AND ready = 1').get(id, email)
  if (!share) throw fail(404, '找不到此分享')
  if (share.expires <= now) throw fail(410, '此分享已过期')
  cleanPairings()
  db.prepare('DELETE FROM pairings WHERE share_id = ? AND delivered = 0').run(id)
  const token = pairingToken()
  const insert = db.prepare('INSERT OR IGNORE INTO pairings (code_digest, sender_digest, share_id, expires, sender_until) VALUES (?, ?, ?, ?, ?)')
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = String(randomInt(1000000)).padStart(6, '0')
    if (insert.run(pairingCodeDigest(code), hash(token), id, now + pairingCodeLifetime, now + pairingHeartbeat).changes) {
      return json(res, 201, { code, token })
    }
  }
  throw fail(503, '暂时无法创建分享码，请重试')
}

const joinCounts = new Map()
let joinMinute = -1
let totalJoins = 0
function limitPairingJoin(req) {
  const minute = Math.floor(Date.now() / 60000)
  if (minute !== joinMinute) {
    joinMinute = minute
    joinCounts.clear()
    totalJoins = 0
  }
  const ip = ipAddress(req)
  const count = joinCounts.get(ip) ?? 0
  if (totalJoins >= 100 || count >= 10) throw fail(429, '尝试过于频繁，请稍后重试')
  totalJoins++
  joinCounts.set(ip, count + 1)
}
function validReceiverKey(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{588}$/.test(value)) return false
  try {
    const key = createPublicKey({ key: Buffer.from(value, 'hex'), type: 'spki', format: 'der' })
    return key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength === 2048 &&
      key.asymmetricKeyDetails.publicExponent === 65537n
  } catch {
    return false
  }
}
async function joinPairing(req, res) {
  limitPairingJoin(req)
  const { code, publicKey, token } = await pairingInput(req)
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || !validReceiverKey(publicKey)) {
    throw fail(400, '配对请求无效')
  }
  const digest = tokenDigest(token)
  const now = Date.now()
  const codeDigest = pairingCodeDigest(code)
  const result = db.prepare(`
    UPDATE OR IGNORE pairings SET receiver_digest = ?, receiver_key = ?, expires = ?, code_digest = NULL
    WHERE code_digest = ? AND expires > ? AND sender_until > ?
  `).run(digest, publicKey, now + pairingDeliveryLifetime, codeDigest, now, now)
  if (!result.changes) {
    const retry = db.prepare(`
      SELECT 1 FROM pairings WHERE receiver_digest = ? AND receiver_key = ? AND expires > ?
      AND (sender_until > ? OR delivered = 1)
    `).get(digest, publicKey, now, now)
    if (!retry) throw expiredPairing()
  }
  json(res, 200, { ok: true })
}
async function pollSender(req, res) {
  const { token } = await pairingInput(req)
  const now = Date.now()
  const row = db.prepare(`
    UPDATE pairings SET sender_until = ? WHERE sender_digest = ? AND expires > ?
    AND (sender_until > ? OR delivered = 1) RETURNING receiver_key, delivered
  `).get(now + pairingHeartbeat, tokenDigest(token), now, now)
  if (!row) throw expiredPairing()
  json(res, 200, { publicKey: row.receiver_key, delivered: row.delivered === 1 })
}
async function deliverPairing(req, res) {
  const { token, ciphertext } = await pairingInput(req)
  if (typeof ciphertext !== 'string' || !/^[a-f0-9]{512}$/.test(ciphertext)) throw fail(400, '投递内容无效')
  const now = Date.now()
  const result = db.prepare(`
    UPDATE pairings SET ciphertext = ?, delivered = 1
    WHERE sender_digest = ? AND receiver_digest IS NOT NULL AND expires > ?
    AND sender_until > ? AND delivered = 0
  `).run(ciphertext, tokenDigest(token), now, now)
  if (!result.changes) {
    const delivered = db.prepare('SELECT 1 FROM pairings WHERE sender_digest = ? AND expires > ? AND delivered = 1')
    if (!delivered.get(tokenDigest(token), now)) throw expiredPairing()
  }
  json(res, 200, { ok: true })
}
async function pollReceiver(req, res) {
  const { token } = await pairingInput(req)
  const now = Date.now()
  const row = db.prepare(`
    SELECT ciphertext FROM pairings WHERE receiver_digest = ? AND expires > ?
    AND (sender_until > ? OR delivered = 1)
  `).get(tokenDigest(token), now, now)
  if (!row) throw expiredPairing()
  json(res, 200, row)
}
async function cancelPairing(req, res) {
  const { token } = await pairingInput(req)
  db.prepare('DELETE FROM pairings WHERE sender_digest = ? AND delivered = 0').run(tokenDigest(token))
  json(res, 200, { ok: true })
}
async function acknowledgePairing(req, res) {
  const { token } = await pairingInput(req)
  // Leave the delivered state available for a sender retry, but clear the ciphertext.
  db.prepare('UPDATE pairings SET ciphertext = NULL WHERE receiver_digest = ? AND delivered = 1').run(tokenDigest(token))
  json(res, 200, { ok: true })
}
const pairingRoutes = new Map([
  ['/api/pairing/create', createPairing],
  ['/api/pairing/join', joinPairing],
  ['/api/pairing/sender', pollSender],
  ['/api/pairing/deliver', deliverPairing],
  ['/api/pairing/receiver', pollReceiver],
  ['/api/pairing/cancel', cancelPairing],
  ['/api/pairing/ack', acknowledgePairing],
])
async function download(res, id) {
  const share = db.prepare('SELECT * FROM shares WHERE id = ? AND ready = 1').get(id)
  if (!share) throw fail(404, '找不到此分享')
  const key = `${share.hours}h/${id}`
  if (publicR2) return json(res, 200, { ciphertextUrl: new URL(key, publicR2).href, hours: share.hours })
  if (share.expires <= Date.now()) throw fail(410, '此分享已过期')
  let object
  try {
    object = await s3.send(new GetObjectCommand({
      Bucket: env.R2_BUCKET, Key: key,
    }), { abortSignal: AbortSignal.timeout(30000) })
  } catch (error) {
    if (error.name === 'NoSuchKey') throw fail(404, '找不到此分享')
    throw fail(502, '存储暂不可用，请稍后重试')
  }
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': object.ContentLength,
    'X-Share-Expires': String(share.expires),
  })
  await pipeline(object.Body, res)
}
function cleanup() {
  const now = Date.now()
  db.prepare('DELETE FROM codes WHERE expires <= ?').run(now)
  db.prepare('DELETE FROM sends WHERE created <= ?').run(now - day)
  db.prepare('DELETE FROM sessions WHERE expires <= ?').run(now)
  db.prepare('DELETE FROM shares WHERE expires <= ? OR (ready = 0 AND created < ?)').run(now - day, now - hour)
}
cleanup()
setInterval(cleanup, hour).unref()
cleanPairings()
setInterval(cleanPairings, 60000).unref()

createServer({ requestTimeout: 45000 }, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', contentSecurityPolicy)
  try {
    const url = new URL(req.url, origin)
    const path = url.pathname
    if (req.method === 'POST' && req.headers.origin !== origin.origin) throw fail(403, '请求来源无效')
    if (req.method === 'GET') {
      const asset = assets.get(/^\/s\/[a-f0-9]{32}$/.test(path) ? '/' : path)
      if (asset) {
        res.writeHead(200, { 'Content-Type': asset[0] })
        return res.end(asset[1])
      }
      if (path === '/healthz') return json(res, 200, { ok: true })
      if (path === '/api/session') {
        const email = user(req)
        return json(res, 200, { email: email || null, maxBytes, dailyUploads, directDownloads: Boolean(publicR2), used: email ? usage(email, Date.now()) : 0 })
      }
      const share = path.match(/^\/api\/shares\/([a-f0-9]{32})$/)
      if (share) return await download(res, share[1])
    }
    if (req.method === 'POST') {
      if (path === '/api/send-code') return await sendCode(req, res)
      if (path === '/api/verify-code') return await verifyCode(req, res)
      if (path === '/api/shares') return await upload(req, res, url)
      const pairing = pairingRoutes.get(path)
      if (pairing) return await pairing(req, res)
      if (path === '/api/logout') {
        const digest = sessionDigest(req)
        if (digest) db.prepare('DELETE FROM sessions WHERE digest = ?').run(digest)
        res.setHeader('Set-Cookie', `session=; Max-Age=0; ${cookieFlags}`)
        return json(res, 200, { ok: true })
      }
    }
    throw fail(404, '页面不存在')
  } catch (error) {
    if (res.destroyed) return
    if (res.headersSent) return res.destroy()
    json(res, error.status || 500, { error: error.status ? error.message : '服务暂不可用' })
  }
}).listen(8080, '0.0.0.0')
