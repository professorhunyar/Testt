import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  downloadContentFromMessage,
  downloadMediaMessage,
  getContentType,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys'
import pino from 'pino'
import QRCode from 'qrcode'
import fs from 'node:fs'
import path from 'node:path'

const PREFIX = process.env.PREFIX || '.'
const AUTH_DIR = process.env.AUTH_DIR || './auth_info'
const DATA_DIR = './data'
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json')
const STICKER_COMMANDS_FILE = path.join(DATA_DIR, 'sticker_commands.json')
const MAX_CACHE = 1000

const messageCache = new Map()
const messageCacheById = new Map() // id-only index (helps LID / JID mismatches)
const savedStatusKeys = new Set()
const activePresenceChats = new Set()
const contactNames = new Map()
fs.mkdirSync(DATA_DIR, { recursive: true })

let settings = {
  autoStatusView: true,
  saveViewedStatusToSelf: true,
  autoStatusLike: true,
  antiDelete: true,
  antiDeleteMode: 'p',
  alwaysOnline: true,
  autoTyping: false,
  autoRecording: false,
  autoViewOnce: false
}

try {
  if (fs.existsSync(SETTINGS_FILE)) {
    settings = {
      ...settings,
      ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
    }
  }
} catch (error) {
  console.error('Settings error:', error.message)
}

const saveSettings = () =>
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2))

// STICKER COMMANDS (persist across bot restarts)
let stickerCommands = {}
try {
  if (fs.existsSync(STICKER_COMMANDS_FILE)) {
    const stored = JSON.parse(fs.readFileSync(STICKER_COMMANDS_FILE, 'utf8'))
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      stickerCommands = stored
    }
  }
} catch (error) {
  console.error('Sticker commands load error:', error.message)
}

function saveStickerCommands() {
  fs.writeFileSync(STICKER_COMMANDS_FILE, JSON.stringify(stickerCommands, null, 2))
}

function getQuotedSticker(message) {
  const outer = unwrapMessage(message.message || {})

  const context =
    outer.extendedTextMessage?.contextInfo ||
    outer.imageMessage?.contextInfo ||
    outer.videoMessage?.contextInfo ||
    outer.audioMessage?.contextInfo ||
    outer.stickerMessage?.contextInfo

  const quoted = unwrapMessage(context?.quotedMessage || {})
  return quoted.stickerMessage || null
}

function getStickerHash(sticker) {
  if (!sticker?.fileSha256) return null
  return Buffer.from(sticker.fileSha256).toString('base64')
}

saveSettings()

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' })

let onlineHeartbeat = null
let presenceHeartbeat = null

function unwrapMessage(message) {
  let current = message

  while (current) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message
    } else {
      break
    }
  }

  return current
}

function getText(message) {
  const m = unwrapMessage(message.message || {})

  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim()
}

function cacheMessage(message) {
  if (!message?.key?.id || !message.message) return

  const id = String(message.key.id)
  const key = `${message.key.remoteJid}:${id}`
  messageCache.set(key, message)
  messageCacheById.set(id, message)

  const isViewOnce = !!(
    findViewOnceMedia(message.message) || hasViewOnceWrapper(message.message)
  )
  console.log('📥 MESSAGE CACHED:', key, isViewOnce ? '[VIEW-ONCE]' : '')

  // Prefer keeping view-once messages: if over limit, drop non-view-once first
  if (messageCache.size > MAX_CACHE) {
    let removed = false
    for (const [k, v] of messageCache) {
      if (k === key) continue
      const vo = !!(findViewOnceMedia(v?.message) || hasViewOnceWrapper(v?.message))
      if (!vo) {
        messageCache.delete(k)
        if (v?.key?.id) messageCacheById.delete(String(v.key.id))
        removed = true
        break
      }
    }
    if (!removed) {
      const oldestKey = messageCache.keys().next().value
      const oldest = messageCache.get(oldestKey)
      messageCache.delete(oldestKey)
      if (oldest?.key?.id) messageCacheById.delete(String(oldest.key.id))
    }
  }
}

function getCachedMessage(key) {
  if (!key?.id) return null

  const id = String(key.id)
  const exactKey = `${key.remoteJid}:${id}`
  const exact = messageCache.get(exactKey)
  if (exact?.message) return exact

  const byId = messageCacheById.get(id)
  if (byId?.message) {
    console.log('✅ CACHE FOUND BY MESSAGE ID:', id)
    return byId
  }

  for (const cached of messageCache.values()) {
    if (cached?.key?.id === id && cached?.message) {
      console.log('✅ CACHE FOUND BY MESSAGE ID (scan):', id)
      return cached
    }
  }

  return null
}

function getSelfJid(sock) {
  const raw = sock.user?.id || ''
  const number = raw.split(':')[0]

  return number ? `${number}@s.whatsapp.net` : null
}

async function sendToSelf(sock, content, quotedMessage = null) {
  const jid = getSelfJid(sock)

  if (!jid) {
    console.log('❌ Self JID not available')
    return
  }

  await sock.sendMessage(
    jid,
    content,
    quotedMessage ? { quoted: quotedMessage } : {}
  )
}
// ANTI DELETE
async function sendAntiDelete(sock, protocolMessage) {
  const key = protocolMessage?.key

  if (!key?.id || !key.remoteJid || !settings.antiDelete) return

  const isGroup = key.remoteJid.endsWith('@g.us')

  if (settings.antiDeleteMode === 'p' && isGroup) return
  if (settings.antiDeleteMode === 'g' && !isGroup) return

  console.log('🗑️ DELETE EVENT:', key.remoteJid, key.id)

  const cached = getCachedMessage(key)

  if (!cached?.message) {
    console.log('❌ MESSAGE NOT FOUND IN CACHE:', key.id)
    return
  }

  const body = unwrapMessage(cached.message)
  const type = getContentType(body)

  const sender =
    key.participant ||
    cached.key?.participant ||
    cached.key?.remoteJid ||
    key.remoteJid

  const label = `🗑️ Deleted message\nFrom: @${sender.split('@')[0]}`

  try {
    if (type === 'conversation' || type === 'extendedTextMessage') {
      const text =
        body.conversation ||
        body.extendedTextMessage?.text ||
        ''

      await sendToSelf(sock, {
        text: `${label}\n\n${text}`,
        mentions: [sender]
      })
    } else if (type && body[type]) {
      const media = body[type]

      const stream = await downloadContentFromMessage(
        media,
        type.replace('Message', '').toLowerCase()
      )

      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)

      const buffer = Buffer.concat(chunks)
      const caption =
        `${label}${media.caption ? `\n\n${media.caption}` : ''}`

      if (type === 'imageMessage') {
        await sendToSelf(sock, {
          image: buffer,
          caption,
          mentions: [sender]
        })
      } else if (type === 'videoMessage') {
        await sendToSelf(sock, {
          video: buffer,
          caption,
          mentions: [sender]
        })
      } else if (type === 'audioMessage') {
        await sendToSelf(sock, {
          audio: buffer,
          mimetype: media.mimetype || 'audio/mpeg',
          ptt: !!media.ptt
        })
      } else if (type === 'stickerMessage') {
        await sendToSelf(sock, { sticker: buffer })
      } else {
        await sendToSelf(sock, {
          text: `${label}\nMedia type: ${type}`
        })
      }
    }

    console.log('✅ DELETED MESSAGE SENT TO MESSAGE YOURSELF')
  } catch (error) {
    console.error('❌ ANTI DELETE RESTORE ERROR:', error)
  }
}

// ===================== VIEW ONCE (improved) =====================
const MAX_RECOVERED_MEDIA_ENTRIES = 50
const MAX_RECOVERED_MEDIA_BYTES = 64 * 1024 * 1024
const recoveredMediaCache = new Map()
let recoveredMediaBytes = 0

function recoveredMediaKey(key) {
  return key?.remoteJid && key?.id ? `${key.remoteJid}:${key.id}` : ''
}

function getCachedRecoveredMedia(key) {
  const cacheKey = recoveredMediaKey(key)
  const entry = cacheKey && recoveredMediaCache.get(cacheKey)
  if (!entry) return null
  // LRU refresh
  recoveredMediaCache.delete(cacheKey)
  recoveredMediaCache.set(cacheKey, entry)
  return entry.result
}

function rememberRecoveredMedia(key, result) {
  const cacheKey = recoveredMediaKey(key)
  const buffer = result?.buffer
  if (
    !cacheKey ||
    !Buffer.isBuffer(buffer) ||
    !buffer.length ||
    buffer.length > MAX_RECOVERED_MEDIA_BYTES
  ) {
    return
  }

  const previous = recoveredMediaCache.get(cacheKey)
  if (previous) {
    recoveredMediaBytes -= previous.size
    recoveredMediaCache.delete(cacheKey)
  }

  recoveredMediaCache.set(cacheKey, { result, size: buffer.length })
  recoveredMediaBytes += buffer.length

  while (
    recoveredMediaCache.size > MAX_RECOVERED_MEDIA_ENTRIES ||
    recoveredMediaBytes > MAX_RECOVERED_MEDIA_BYTES
  ) {
    const oldestKey = recoveredMediaCache.keys().next().value
    const oldest = recoveredMediaCache.get(oldestKey)
    if (!oldest) break
    recoveredMediaBytes -= oldest.size
    recoveredMediaCache.delete(oldestKey)
  }
}

function hasViewOnceWrapper(message) {
  let current = message
  for (let depth = 0; current && depth < 12; depth += 1) {
    if (
      current.viewOnceMessage ||
      current.viewOnceMessageV2 ||
      current.viewOnceMessageV2Extension ||
      Object.keys(current).some(k => /viewOnceMessage/i.test(k))
    ) {
      return true
    }
    current =
      current.ephemeralMessage?.message ||
      current.documentWithCaptionMessage?.message ||
      current.deviceSentMessage?.message ||
      null
  }
  return false
}

function findViewOnceMedia(content) {
  const visited = new Set()

  function search(node, insideViewOnce = false, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 15) return null
    if (visited.has(node)) return null
    visited.add(node)

    const wrappers = [
      'viewOnceMessage',
      'viewOnceMessageV2',
      'viewOnceMessageV2Extension'
    ]

    for (const wrapper of wrappers) {
      if (node[wrapper]?.message) {
        const result = search(node[wrapper].message, true, depth + 1)
        if (result) return result
      }
    }

    if (node.ephemeralMessage?.message) {
      const result = search(node.ephemeralMessage.message, insideViewOnce, depth + 1)
      if (result) return result
    }

    if (node.documentWithCaptionMessage?.message) {
      const result = search(
        node.documentWithCaptionMessage.message,
        insideViewOnce,
        depth + 1
      )
      if (result) return result
    }

    for (const type of [
      'imageMessage',
      'videoMessage',
      'audioMessage',
      'documentMessage'
    ]) {
      const media = node[type]
      if (
        media &&
        typeof media === 'object' &&
        (insideViewOnce || media.viewOnce === true)
      ) {
        console.log('🔐 VIEW ONCE MEDIA DETECTED:', type)
        return { type, media }
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'message' && value && typeof value === 'object') {
        const result = search(value, insideViewOnce, depth + 1)
        if (result) return result
      }
    }

    return null
  }

  return search(content)
}

function getQuotedContext(message) {
  // Search both wrapped and unwrapped message layers. Baileys can place
  // contextInfo on an outer wrapper depending on the message type/version.
  const queue = [message?.message || {}]
  const seen = new Set()
  const contextTypes = [
    'extendedTextMessage', 'imageMessage', 'videoMessage',
    'audioMessage', 'documentMessage', 'stickerMessage'
  ]

  while (queue.length) {
    const node = queue.shift()
    if (!node || typeof node !== 'object' || seen.has(node)) continue
    seen.add(node)

    for (const type of contextTypes) {
      const context = node[type]?.contextInfo
      if (context?.stanzaId || context?.quotedMessage) return context
    }

    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') {
        if (value.message && typeof value.message === 'object') queue.push(value.message)
        else queue.push(value)
      }
    }
  }
  return null
}

function buildVvDebugReport(sock, message) {
  const context = getQuotedContext(message)
  const quoted = context?.quotedMessage || null
  const quotedKey = getQuotedKey(sock, message, context)
  const cached = quotedKey ? getCachedMessage(quotedKey) : null
  const found = quoted ? findViewOnceMedia(quoted) : null
  const lines = [
    '🔎 VV DEBUG REPORT',
    `Reply context: ${context ? 'FOUND' : 'NOT FOUND'}`,
    `Quoted stanza ID: ${context?.stanzaId || 'missing'}`,
    `Quoted payload: ${quoted ? 'present' : 'missing'}`,
    `Message cache: ${cached ? 'FOUND' : 'NOT FOUND'}`,
    `Quoted wrapper detected: ${quoted ? (hasViewOnceWrapper(quoted) ? 'yes' : 'no') : 'n/a'}`,
    `Quoted media structure: ${found?.type || 'not identified'}`,
    '',
    'This report checks message structure only; it does not extract restricted View Once media.'
  ]
  return lines.join('\n')
}

function normalizeJidLocal(jid) {
  if (!jid) return ''
  return String(jid).replace(/:\d+@/, '@').split('@')[0] + '@' + String(jid).split('@')[1]
}

function getQuotedKey(sock, message, context) {
  if (!context?.stanzaId || !context?.quotedMessage) return null

  const participant = context.participant || ''
  const selfIds = [sock?.user?.id, sock?.user?.lid]
    .filter(Boolean)
    .map(id => normalizeJidLocal(id))

  const participantNorm = participant ? normalizeJidLocal(participant) : ''

  const key = {
    remoteJid: String(message.key?.remoteJid || ''),
    id: String(context.stanzaId),
    fromMe: Boolean(participantNorm && selfIds.includes(participantNorm))
  }
  if (participant) key.participant = participant
  return key
}

async function downloadViewOnceBuffer(sock, key, quoted, media, type) {
  // Try to refresh media keys via updateMediaMessage when possible
  let messageForDownload = quoted
  if (key && typeof sock.updateMediaMessage === 'function') {
    try {
      const refreshed = await sock.updateMediaMessage({
        key,
        message: quoted,
        messageTimestamp: Date.now()
      })
      if (refreshed?.message) {
        messageForDownload = refreshed.message
        console.log('🔄 Media message refreshed via updateMediaMessage')
      }
    } catch (err) {
      console.log('⚠️ updateMediaMessage skipped:', err?.message || err)
    }
  }

  // Prefer full downloadMediaMessage when key is available
  if (key && typeof downloadMediaMessage === 'function') {
    try {
      const buffer = await downloadMediaMessage(
        {
          key,
          message: messageForDownload,
          messageTimestamp: Date.now()
        },
        'buffer',
        {},
        { reuploadRequest: sock.updateMediaMessage }
      )
      if (Buffer.isBuffer(buffer) && buffer.length) return buffer
    } catch (err) {
      console.log('⚠️ downloadMediaMessage failed, falling back:', err?.message || err)
    }
  }

  // Resolve media object again from (possibly refreshed) message
  const foundAgain = findViewOnceMedia(messageForDownload)
  const mediaToUse = foundAgain?.media || media
  const typeToUse = foundAgain?.type || type

  if (!mediaHasDownloadKeys(mediaToUse)) {
    throw new Error('No valid media URL or directPath present in message')
  }

  // Fallback: stream download from media object
  const mediaType = typeToUse.replace('Message', '').toLowerCase()
  const stream = await downloadContentFromMessage(mediaToUse, mediaType)
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function mediaHasDownloadKeys(media) {
  if (!media || typeof media !== 'object') return false
  return Boolean(
    media.url ||
    media.directPath ||
    media.mediaKey ||
    media.fileEncSha256 ||
    media.fileSha256
  )
}

async function recoverQuotedViewOnce(sock, message) {
  const context = getQuotedContext(message)
  const quotedStub = context?.quotedMessage

  if (!quotedStub) {
    return {
      error: `View Once photo/video/audio/document par reply karke ${PREFIX}vv ya ${PREFIX}vv2 bhejein.`
    }
  }

  // Build key from reply context
  const key = getQuotedKey(sock, message, context)

  // Already recovered recently?
  const recoveredCached = key && getCachedRecoveredMedia(key)
  if (recoveredCached) return recoveredCached

  // CRITICAL FIX:
  // WhatsApp's quotedMessage for view-once is often a stub without url/directPath.
  // Prefer the FULL original message from our in-memory cache (saved on first arrival).
  let fullQuoted = quotedStub
  let sourceLabel = 'quoted-stub'

  if (key) {
    const cachedMsg = getCachedMessage(key)
    if (cachedMsg?.message) {
      fullQuoted = cachedMsg.message
      sourceLabel = 'message-cache'
      console.log('📦 Using FULL message from cache for view-once:', key.id)
    } else {
      // Also try lookup by stanzaId alone (LID / JID mismatch)
      const byId = [...messageCache.values()].find(
        m => m?.key?.id === key.id && m?.message
      )
      if (byId?.message) {
        fullQuoted = byId.message
        sourceLabel = 'message-cache-by-id'
        console.log('📦 Using FULL message from cache (id fallback):', key.id)
      }
    }
  }

  if (!hasViewOnceWrapper(fullQuoted) && !findViewOnceMedia(fullQuoted)) {
    // Last chance: maybe only the stub has the wrapper flag
    if (!hasViewOnceWrapper(quotedStub) && !findViewOnceMedia(quotedStub)) {
      return { error: '❌ Quoted message View Once media nahi hai.' }
    }
  }

  let found = findViewOnceMedia(fullQuoted)
  if (!found) found = findViewOnceMedia(quotedStub)

  if (!found) {
    return {
      error:
        '❌ Is View Once message mein supported media nahi mila (stickers/text support nahi).'
    }
  }

  let { type, media } = found

  // If cache media also lacks download keys, try the stub media (unlikely to help)
  if (!mediaHasDownloadKeys(media)) {
    const stubFound = findViewOnceMedia(quotedStub)
    if (stubFound && mediaHasDownloadKeys(stubFound.media)) {
      type = stubFound.type
      media = stubFound.media
      fullQuoted = quotedStub
      sourceLabel = 'quoted-stub-with-keys'
    }
  }

  if (!mediaHasDownloadKeys(media)) {
    console.error('❌ No media download keys. Source:', sourceLabel, {
      hasUrl: !!media?.url,
      hasDirectPath: !!media?.directPath,
      hasMediaKey: !!media?.mediaKey,
      keys: media ? Object.keys(media) : []
    })
    return {
      error:
        '❌ View Once media keys missing hain. Bot ko message aate hi pehle receive hona chahiye (phone pe open karne se pehle). Dobara fresh View Once bhejwa kar turant .vv try karein.'
    }
  }

  try {
    console.log('🔐 MANUAL VIEW ONCE DOWNLOAD:', type, '| source:', sourceLabel)
    const buffer = await downloadViewOnceBuffer(
      sock,
      key,
      fullQuoted,
      media,
      type
    )

    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      return { error: '❌ WhatsApp ne View Once media data return nahi kiya.' }
    }

    const result = { type, media, buffer }
    if (key) rememberRecoveredMedia(key, result)
    return result
  } catch (error) {
    const detail = String(error?.message || error || 'unknown').slice(0, 160)
    console.error('❌ MANUAL VIEW ONCE FAILED:', detail)
    return {
      error: `❌ View Once media download nahi ho saka. (${detail}) Sender online hone par dobara try karein.`
    }
  }
}

function buildViewOnceCaption(media) {
  const original = String(media?.caption || '').trim().slice(0, 750)
  const lines = ['*Media extracted from View Once ✅*', '*FROM PROFESSOR 🚩*']
  if (original) lines.splice(1, 0, original)
  return lines.join('\n\n')
}

async function sendRecoveredViewOnce(sock, targetJid, result, quotedMessage = null) {
  const { type, media, buffer } = result
  const caption = buildViewOnceCaption(media)
  const opts = quotedMessage ? { quoted: quotedMessage } : {}

  if (type === 'imageMessage') {
    await sock.sendMessage(targetJid, { image: buffer, caption, mimetype: media.mimetype || 'image/jpeg' }, opts)
  } else if (type === 'videoMessage') {
    await sock.sendMessage(targetJid, { video: buffer, caption, mimetype: media.mimetype || 'video/mp4' }, opts)
  } else if (type === 'audioMessage') {
    await sock.sendMessage(
      targetJid,
      {
        audio: buffer,
        mimetype: media.mimetype || 'audio/ogg; codecs=opus',
        ptt: !!media.ptt
      },
      opts
    )
    await sock.sendMessage(targetJid, { text: caption }, opts)
  } else if (type === 'documentMessage') {
    await sock.sendMessage(
      targetJid,
      {
        document: buffer,
        mimetype: media.mimetype || 'application/octet-stream',
        fileName: String(media.fileName || 'view-once').slice(0, 180),
        caption
      },
      opts
    )
  } else {
    throw new Error('Unsupported media type: ' + type)
  }
}

// .vv → same chat
async function handleQuotedViewOnce(sock, message) {
  const result = await recoverQuotedViewOnce(sock, message)
  if (result.error) {
    await sock.sendMessage(
      message.key.remoteJid,
      { text: result.error },
      { quoted: message }
    )
    return
  }

  try {
    await sendRecoveredViewOnce(sock, message.key.remoteJid, result, message)
    console.log('✅ VIEW ONCE MEDIA SENT TO ORIGINAL CHAT')
  } catch (error) {
    console.error('❌ SEND VIEW ONCE FAILED:', error)
    await sock.sendMessage(
      message.key.remoteJid,
      { text: '❌ Media recover ho gaya lekin send nahi ho saka.' },
      { quoted: message }
    )
  }
}

// .vv2 → Message Yourself / self DM
async function handleQuotedViewOnceToSelf(sock, message) {
  const result = await recoverQuotedViewOnce(sock, message)
  if (result.error) {
    await sock.sendMessage(
      message.key.remoteJid,
      { text: result.error },
      { quoted: message }
    )
    return
  }

  const selfJid = getSelfJid(sock)
  if (!selfJid) {
    await sock.sendMessage(
      message.key.remoteJid,
      { text: '❌ Self JID resolve nahi ho saka.' },
      { quoted: message }
    )
    return
  }

  try {
    await sendRecoveredViewOnce(sock, selfJid, result)
    await sock.sendMessage(
      message.key.remoteJid,
      { text: '✅ View Once media aapke Message Yourself mein bhej di gayi hai.' },
      { quoted: message }
    )
    console.log('✅ VIEW ONCE MEDIA SENT TO SELF')
  } catch (error) {
    console.error('❌ VV2 SEND FAILED:', error)
    await sock.sendMessage(
      message.key.remoteJid,
      { text: '❌ Media recover hui lekin self chat mein send nahi ho saki.' },
      { quoted: message }
    )
  }
}
// CREATE A STATIC IMAGE STICKER FROM A REPLIED IMAGE
async function handleSticker(sock, message) {
  const body = unwrapMessage(message.message || {})

  const context =
    body.extendedTextMessage?.contextInfo ||
    body.imageMessage?.contextInfo ||
    body.videoMessage?.contextInfo ||
    body.stickerMessage?.contextInfo

  const quoted = unwrapMessage(context?.quotedMessage || {})

  const source = quoted.imageMessage
    ? { type: 'imageMessage', media: quoted.imageMessage }
    : body.imageMessage
      ? { type: 'imageMessage', media: body.imageMessage }
      : null

  if (!source) {
    await sock.sendMessage(message.key.remoteJid, {
      text: 'Photo par reply karke .sticker likhein. Filhal static image sticker supported hai.'
    }, { quoted: message })
    return
  }

  try {
    let sharpModule

    try {
      sharpModule = await import('sharp')
    } catch {
      await sock.sendMessage(message.key.remoteJid, {
        text: 'Sticker feature ke liye sharp package install karein: npm install sharp'
      }, { quoted: message })
      return
    }

    const stream = await downloadContentFromMessage(source.media, 'image')
    const chunks = []

    for await (const chunk of stream) chunks.push(chunk)

    const buffer = Buffer.concat(chunks)
    if (!buffer.length) throw new Error('Image download empty hai')

    const sharp = sharpModule.default || sharpModule

    const stickerBuffer = await sharp(buffer)
      .rotate()
      .resize(512, 512, {
        fit: 'contain',
        background: { r: 0, g: 0, b: 0, alpha: 0 }
      })
      .webp({ quality: 82 })
      .toBuffer()

    await sock.sendMessage(message.key.remoteJid, {
      sticker: stickerBuffer
    }, { quoted: message })

  } catch (error) {
    console.error('STICKER CREATE FAILED:', error)

    await sock.sendMessage(message.key.remoteJid, {
      text: '❌ Sticker nahi ban saka. Image dobara try karein.'
    }, { quoted: message })
  }
}


// AUTO SAVE INCOMING VIEW ONCE
async function saveIncomingViewOnceToSelf(sock, message) {
  if (!settings.autoViewOnce || message.key?.fromMe) return false

  const found = findViewOnceMedia(message.message || {})
  if (!found) return false

  const { type, media } = found

  try {
    console.log('🔐 VIEW ONCE DETECTED; downloading:', type)

    const buffer = await downloadViewOnceBuffer(
      sock,
      message.key,
      message.message,
      media,
      type
    )

    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw new Error('Downloaded media is empty')
    }

    const senderJid =
      message.key?.participant ||
      message.key?.remoteJid ||
      ''

    const senderName =
      message.pushName ||
      senderJid.split('@')[0] ||
      'Unknown contact'

    const originalCaption = String(media?.caption || '').trim()
    const caption = originalCaption
      ? `🔐 View Once from ${senderName}\n\n${originalCaption}`
      : `🔐 View Once received from ${senderName}`

    if (type === 'imageMessage') {
      await sendToSelf(sock, {
        image: buffer,
        caption,
        mimetype: media.mimetype || 'image/jpeg'
      })
    } else if (type === 'videoMessage') {
      await sendToSelf(sock, {
        video: buffer,
        caption,
        mimetype: media.mimetype || 'video/mp4'
      })
    } else if (type === 'audioMessage') {
      await sendToSelf(sock, {
        audio: buffer,
        mimetype: media.mimetype || 'audio/ogg; codecs=opus',
        ptt: !!media.ptt
      })
      await sendToSelf(sock, { text: caption })
    } else if (type === 'documentMessage') {
      await sendToSelf(sock, {
        document: buffer,
        mimetype: media.mimetype || 'application/octet-stream',
        fileName: String(media.fileName || 'view-once').slice(0, 180),
        caption
      })
    } else {
      return false
    }

    // Keep recovered buffer so later .vv / .vv2 can reuse it even after quote stub loses keys
    if (message.key?.id) {
      rememberRecoveredMedia(message.key, { type, media, buffer })
    }

    console.log('✅ VIEW ONCE SAVED TO MESSAGE YOURSELF')
    return true
  } catch (error) {
    console.error('❌ VIEW ONCE AUTO-SAVE FAILED:', error.message)
    return false
  }
}
// SAVE STATUS TO SELF
// SAVE STATUS TO SELF
async function saveStatusToSelf(sock, message) {
  try {
    const body = unwrapMessage(message.message || {})
    const type = getContentType(body)

    const senderJid =
  message.key?.participantAlt ||
  message.key?.participant ||
  ''

let senderNumber = ''

if (senderJid.endsWith('@s.whatsapp.net')) {
  senderNumber = senderJid.split('@')[0].split(':')[0]
} else if (senderJid.endsWith('@lid')) {
  try {
    const pnJid = await sock.signalRepository?.lidMapping?.getPNForLID(senderJid)

    if (pnJid?.endsWith('@s.whatsapp.net')) {
      senderNumber = pnJid.split('@')[0].split(':')[0]
    }
  } catch (error) {
    console.log('LID LOOKUP FAILED:', error.message)
  }
}

const phoneJid = senderNumber
  ? `${senderNumber}@s.whatsapp.net`
  : ''

const senderName =
  contactNames.get(senderJid) ||
  (phoneJid ? contactNames.get(phoneJid) : '') ||
  message.pushName ||
  'Unknown Contact'

const caption = senderNumber
  ? `📲 Status from ${senderName} (+${senderNumber})`
  : `📲 Status from ${senderName} (Number unavailable)`
    if (type === 'imageMessage') {
      const stream = await downloadContentFromMessage(body.imageMessage, 'image')
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)

      await sendToSelf(sock, {
        image: Buffer.concat(chunks),
        caption
      }, message)

    } else if (type === 'videoMessage') {
      const stream = await downloadContentFromMessage(body.videoMessage, 'video')
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)

      await sendToSelf(sock, {
        video: Buffer.concat(chunks),
        caption
      }, message)

    } else if (type === 'extendedTextMessage' || type === 'conversation') {
      const text = body.conversation || body.extendedTextMessage?.text || ''

      await sendToSelf(sock, {
        text: `${caption}\n${text}`
      }, message)
    }

    console.log('✅ STATUS COPIED TO SELF WITH ORIGINAL REFERENCE')
  } catch (error) {
    console.error('STATUS SAVE FAILED:', error)
  }
}

// STATUS LIKE
async function likeStatus(sock, message) {
  try {
    // WhatsApp may provide the status owner's JID in either field.
    const participant =
      message.key?.participantAlt ||
      message.key?.participant

    if (!participant) {
      console.log('⚠️ Status participant missing (participant/participantAlt), like skipped')
      return
    }

    const result = await sock.sendMessage(
      'status@broadcast',
      {
        react: {
          text: '🤍',
          key: message.key
        }
      },
      {
        statusJidList: [participant]
      }
    )

    console.log('🤍 STATUS REACTION SUBMITTED:', participant)
    console.log('Reaction result:', result?.key?.id || 'Submitted')
  } catch (error) {
    console.error('❌ STATUS LIKE FAILED:', error)
  }
}
// CONNECT BOT
async function connect() {
  const { state, saveCreds } =
    await useMultiFileAuthState(AUTH_DIR)

  // Use the current WhatsApp Web version supported by Baileys.
  const { version, isLatest } = await fetchLatestBaileysVersion()
  console.log('🌐 WhatsApp Web version:', version.join('.'), '| Latest:', isLatest)

  const sock = makeWASocket({
    auth: state,
    version,
    logger,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    // Required so Baileys can re-fetch media keys for view-once / quoted media
    getMessage: async key => {
      const cached = getCachedMessage(key)
      return cached?.message || undefined
    }
  })


  sock.ev.on('creds.update', saveCreds)
sock.ev.on('contacts.upsert', contacts => {
  for (const contact of contacts) {
    if (contact.id && (contact.name || contact.notify)) {
      contactNames.set(contact.id, contact.name || contact.notify)
    }
  }
})

sock.ev.on('contacts.update', contacts => {
  for (const contact of contacts) {
    if (contact.id && (contact.name || contact.notify)) {
      contactNames.set(contact.id, contact.name || contact.notify)
    }
  }
})
  sock.ev.on('connection.update', async ({
    connection,
    lastDisconnect,
    qr
  }) => {
    if (qr && !state.creds.registered) {
      try {
        // Compact terminal QR: two QR modules per terminal cell.
        // Dark navy on white, with a quiet zone and a single frame.
        const qrCode = QRCode.create(qr, { errorCorrectionLevel: 'M' })
        const size = qrCode.modules.size
        const quiet = 4
        const total = size + quiet * 2
        const navy = [24, 39, 77]
        const white = [255, 255, 255]
        const fg = color => `\x1b[38;2;${color.join(';')}m`
        const bg = color => `\x1b[48;2;${color.join(';')}m`
        const reset = '\x1b[0m'
        const moduleAt = (x, y) =>
          x >= quiet && y >= quiet && x < quiet + size && y < quiet + size &&
          qrCode.modules.data[(y - quiet) * size + (x - quiet)] === 1

        const borderTop = `╭${'─'.repeat(total)}╮`
        const borderBottom = `╰${'─'.repeat(total)}╯`
        const rows = []

        for (let y = 0; y < total; y += 2) {
          let row = '│'
          for (let x = 0; x < total; x++) {
            const top = moduleAt(x, y) ? navy : white
            const bottom = y + 1 < total && moduleAt(x, y + 1) ? navy : white
            row += `${fg(top)}${bg(bottom)}▀${reset}`
          }
          row += '│'
          rows.push(row)
        }

        const footerText = ' SCAN ME '
        const footerLeft = Math.max(0, Math.floor((total - footerText.length) / 2))
        const footer = `${bg(navy)}${fg(white)}${' '.repeat(footerLeft)}${footerText}${' '.repeat(total - footerLeft - footerText.length)}${reset}`

        console.log('\n📱 PROFESSOR BOT - SCAN QR CODE\n')
        console.log(borderTop)
        console.log(rows.join('\n'))
        console.log(borderBottom)
        console.log(footer)
        console.log('\nWhatsApp → Linked Devices → Link a Device\n')
      } catch (error) {
        console.error('QR GENERATION FAILED:', error.message)
      }
    }

    if (connection === 'open') {
      console.log('✅ PROFESSOR BOT CONNECTED')

      if (onlineHeartbeat) clearInterval(onlineHeartbeat)

      onlineHeartbeat = setInterval(() => {
        if (settings.alwaysOnline) {
          sock.sendPresenceUpdate('available').catch(() => {})
        }
      }, 25000)

      if (settings.alwaysOnline) {
        sock.sendPresenceUpdate('available').catch(() => {})
      }

      if (presenceHeartbeat) clearInterval(presenceHeartbeat)

      presenceHeartbeat = setInterval(() => {
        const presence = settings.autoTyping
          ? 'composing'
          : settings.autoRecording
            ? 'recording'
            : null

        if (!presence) return

        for (const jid of activePresenceChats) {
          sock.sendPresenceUpdate(presence, jid).catch(() => {})
        }
      }, 20000)
    }
if (connection === 'close') {
  const error = lastDisconnect?.error
  const code = error?.output?.statusCode

  console.log('❌ WHATSAPP CONNECTION CLOSED')
  console.log('Disconnect Code:', code)
  console.log('Disconnect Error:', error?.message || error)

  if (code === DisconnectReason.loggedOut) {
    console.log('❌ WhatsApp logged out. Please pair again.')
    return
  }

  console.log('🔄 Reconnecting in 5 seconds...')

  setTimeout(() => {
    connect().catch(error => {
      console.error('Reconnect failed:', error)
    })
  }, 5000)
}
      })

  // INCOMING MESSAGE EVENTS
  sock.ev.on('messages.upsert', async ({ messages = [], type }) => {
    console.log('📩 MESSAGES UPSERT:', type, messages.length)

    for (const message of messages) {
      if (!message) continue

      const chat = message.key?.remoteJid
      console.log('🔎 INCOMING CHAT:', {
        jid: chat,
        fromMe: message.key?.fromMe,
        id: message.key?.id,
        participant: message.key?.participant,
        participantAlt: message.key?.participantAlt,
        type
      })

      // STATUS AUTO VIEW + LIKE + SAVE
      // Keep the exact broadcast JID check and log all incoming JIDs above,
      // so hosting logs show whether WhatsApp is delivering status events.
      if (chat === 'status@broadcast') {
        const participant =
          message.key?.participantAlt || message.key?.participant || ''
        const statusId = `${participant}:${message.key?.id || ''}`

        console.log('📲 STATUS EVENT RECEIVED:', {
          id: message.key?.id,
          participant,
          hasMessage: !!message.message,
          autoStatusView: settings.autoStatusView,
          autoStatusLike: settings.autoStatusLike,
          saveViewedStatusToSelf: settings.saveViewedStatusToSelf
        })

        if (!message.message || message.key?.fromMe || !message.key?.id) continue
        if (savedStatusKeys.has(statusId)) continue

        // Mark only valid status messages as handled.
        savedStatusKeys.add(statusId)
        if (savedStatusKeys.size > 500) {
          savedStatusKeys.delete(savedStatusKeys.values().next().value)
        }

        if (settings.autoStatusView) {
          if (settings.autoStatusLike) {
            await likeStatus(sock, message)
          }

          try {
            await sock.readMessages([message.key])
            console.log('👁️ STATUS READ RECEIPT SUBMITTED:', message.key.id)
          } catch (error) {
            console.error('❌ STATUS READ FAILED:', error?.message || error)
          }
        }

        if (settings.saveViewedStatusToSelf) {
          await saveStatusToSelf(sock, message)
        }

        continue
      }

      if (!message.message) {
        // View-once / media sometimes arrives as a notification without body on linked devices.
        // Request read receipt — occasionally triggers full payload on a later upsert.
        console.log('⚠️ MESSAGE HAS NO BODY (skipped cache):', {
          id: message.key?.id,
          jid: chat,
          fromMe: message.key?.fromMe,
          stubType: message.messageStubType,
          stubParams: message.messageStubParameters
        })
        if (!message.key?.fromMe && message.key) {
          try {
            await sock.readMessages([message.key])
            console.log('📨 readMessages requested for empty body:', message.key.id)
          } catch (err) {
            console.log('⚠️ readMessages failed:', err?.message || err)
          }
        }
        continue
      }

      // Debug: show structure of every incoming (non-self) message
      if (!message.key?.fromMe) {
        const topKeys = Object.keys(message.message || {})
        const unwrappedKeys = Object.keys(unwrapMessage(message.message) || {})
        console.log('🧾 INCOMING MSG KEYS:', {
          id: message.key?.id,
          topKeys,
          unwrappedKeys
        })
      }

      // REVOKE / DELETE EVENT
      const unwrapped = unwrapMessage(message.message)
      const protocol = unwrapped?.protocolMessage

      if (protocol?.type === 0) {
        console.log('🗑️ REVOKE EVENT FOUND')
        await sendAntiDelete(sock, protocol)
        continue
      }

      // CACHE ORIGINAL MESSAGE (must happen before any download attempt)
      cacheMessage(message)

      // AUTO SAVE INCOMING VIEW ONCE MEDIA
      const incomingVO = findViewOnceMedia(message.message)
      console.log('🔎 AUTO VIEW ONCE CHECK:', {
        enabled: settings.autoViewOnce,
        fromMe: message.key?.fromMe,
        chat: message.key?.remoteJid,
        hasMessage: !!message.message,
        viewOnceDetected: !!incomingVO,
        hasMediaKeys: incomingVO ? mediaHasDownloadKeys(incomingVO.media) : false
      })

      // Always try to download+cache view-once buffers when keys are present,
      // even if autovv is off — so later .vv can still work from recoveredMediaCache.
      if (!message.key?.fromMe && incomingVO && mediaHasDownloadKeys(incomingVO.media)) {
        if (settings.autoViewOnce) {
          await saveIncomingViewOnceToSelf(sock, message)
        } else {
          // Silent pre-cache of buffer for manual .vv later
          try {
            const buffer = await downloadViewOnceBuffer(
              sock,
              message.key,
              message.message,
              incomingVO.media,
              incomingVO.type
            )
            if (Buffer.isBuffer(buffer) && buffer.length) {
              rememberRecoveredMedia(message.key, {
                type: incomingVO.type,
                media: incomingVO.media,
                buffer
              })
              console.log('📦 VIEW ONCE BUFFER PRE-CACHED for later .vv')
            }
          } catch (err) {
            console.log('⚠️ VIEW ONCE PRE-CACHE FAILED:', err?.message || err)
          }
        }
      }

      // AUTO PRESENCE
      if (
        type === 'notify' &&
        !message.key.fromMe &&
        chat &&
        chat !== 'status@broadcast'
      ) {
        activePresenceChats.add(chat)

        const presence = settings.autoTyping
          ? 'composing'
          : settings.autoRecording
            ? 'recording'
            : null

        if (presence) {
          sock.sendPresenceUpdate(presence, chat).catch(() => {})
        }
      }

      // COMMANDS FROM OWN MESSAGES + SAVED STICKER SHORTCUTS
       if (!['notify', 'append'].includes(type) || !message.key.fromMe) continue

      let text = getText(message)
      if (!text.startsWith(PREFIX)) {
        const outgoingBody = unwrapMessage(message.message || {})
        const stickerHash = getStickerHash(outgoingBody.stickerMessage)
        const savedCommand = stickerHash ? stickerCommands[stickerHash] : null
        if (!savedCommand) continue
        text = `${PREFIX}${savedCommand}`
        console.log('🎯 STICKER COMMAND TRIGGERED:', savedCommand)
      }

      const [command, ...args] = text
        .slice(PREFIX.length)
        .trim()
        .split(/\s+/)

      const cmd = (command || '').toLowerCase()
      const value = (args[0] || '').toLowerCase()

      if (cmd === 'vvdebug') {
        await sock.sendMessage(chat, {
          text: buildVvDebugReport(sock, message)
        }, { quoted: message })

      } else if (cmd === 'vv') {
        await handleQuotedViewOnce(sock, message)

      } else if (cmd === 'vv2') {
        await handleQuotedViewOnceToSelf(sock, message)

      } else if (cmd === 'autovv') {
        if (value === 'on') {
          settings.autoViewOnce = true
        } else if (value === 'off') {
          settings.autoViewOnce = false
        } else {
          await sock.sendMessage(chat, {
            text: `Auto View Once: ${settings.autoViewOnce ? 'ON' : 'OFF'}\nUse: ${PREFIX}autovv on/off`
          }, { quoted: message })
          continue
        }
        saveSettings()
        await sock.sendMessage(chat, {
          text: `✅ Auto View Once: ${settings.autoViewOnce ? 'ON' : 'OFF'}`
        }, { quoted: message })

      } else if (cmd === 'sticker') {
        await handleSticker(sock, message)

      } else if (cmd === 'setcmd') {
        const sticker = getQuotedSticker(message)
        const hash = getStickerHash(sticker)
        let savedCommand = args.join(' ').trim()
        if (savedCommand.startsWith(PREFIX)) savedCommand = savedCommand.slice(PREFIX.length).trim()

        if (!hash || !savedCommand) {
          await sock.sendMessage(chat, {
            text: 'Sticker par reply karke .setcmd status likhein. Example: .setcmd status'
          }, { quoted: message })
          continue
        }

        stickerCommands[hash] = savedCommand
        saveStickerCommands()
        await sock.sendMessage(chat, {
          text: `✅ Sticker command save ho gayi: ${PREFIX}${savedCommand}`
        }, { quoted: message })

      } else if (cmd === 'delcmd') {
        const sticker = getQuotedSticker(message)
        const hash = getStickerHash(sticker)
        if (!hash || !stickerCommands[hash]) {
          await sock.sendMessage(chat, {
            text: 'Jis sticker ki command delete karni hai, us par reply karke .delcmd likhein.'
          }, { quoted: message })
          continue
        }

        delete stickerCommands[hash]
        saveStickerCommands()
        await sock.sendMessage(chat, { text: '✅ Sticker command delete ho gayi.' }, { quoted: message })

      } else if (cmd === 'status') {
        if (value === 'on') {
          settings.autoStatusView = true
          settings.saveViewedStatusToSelf = true
          settings.autoStatusLike = true
        } else if (value === 'off') {
          settings.autoStatusView = false
          settings.saveViewedStatusToSelf = false
          settings.autoStatusLike = false
        } else {
          await sock.sendMessage(chat, {
            text: `Status Auto View: ${settings.autoStatusView ? 'ON' : 'OFF'}\nStatus Auto Like: ${settings.autoStatusLike ? 'ON' : 'OFF'}\nSave Status to Self: ${settings.saveViewedStatusToSelf ? 'ON' : 'OFF'}\nUse .status on/off`
          }, { quoted: message })
          continue
        }

        saveSettings()

        await sock.sendMessage(chat, {
          text: `✅ Status Auto View: ${settings.autoStatusView ? 'ON' : 'OFF'}\n✅ Status Auto Like: ${settings.autoStatusLike ? 'ON' : 'OFF'}\n✅ Save Status to Self: ${settings.saveViewedStatusToSelf ? 'ON' : 'OFF'}`
        }, { quoted: message })

      } else if (cmd === 'dlt' || cmd === 'delete') {
        if (value === 'p' || value === 'g') {
          settings.antiDelete = true
          settings.antiDeleteMode = value
        } else if (value === 'off') {
          settings.antiDelete = false
        } else {
          await sock.sendMessage(chat, {
            text: 'Use:\n.dlt p\n.dlt g\n.dlt off'
          }, { quoted: message })
          continue
        }

        saveSettings()

        await sock.sendMessage(chat, {
          text: `✅ Anti Delete ${settings.antiDelete ? 'ON (' + settings.antiDeleteMode + ')' : 'OFF'}`
        }, { quoted: message })
              } else if (cmd === 'online') {
        settings.alwaysOnline = value !== 'off'
        saveSettings()

        await sock.sendPresenceUpdate(
          settings.alwaysOnline ? 'available' : 'unavailable'
        ).catch(() => {})

        await sock.sendMessage(chat, {
          text: `Always Online ${settings.alwaysOnline ? 'ON' : 'OFF'}`
        }, { quoted: message })

      } else if (cmd === 'typing') {
        settings.autoTyping = value !== 'off'
        saveSettings()

        await sock.sendMessage(chat, {
          text: `Auto Typing ${settings.autoTyping ? 'ON' : 'OFF'}`
        }, { quoted: message })

      } else if (cmd === 'recording') {
        settings.autoRecording = value !== 'off'
        saveSettings()

        await sock.sendMessage(chat, {
          text: `Auto Recording ${settings.autoRecording ? 'ON' : 'OFF'}`
        }, { quoted: message })
      }
    }
  })

  // ADDITIONAL DELETE UPDATE EVENT
  sock.ev.on('messages.update', async updates => {
    if (!settings.antiDelete) return

    for (const item of updates) {
      const updateMessage = unwrapMessage(item.update?.message || {})
      const protocol = updateMessage?.protocolMessage

      if (protocol?.type === 0) {
        console.log('🗑️ DELETE EVENT FROM UPDATE')
        await sendAntiDelete(sock, protocol)
      }
    }
  })
}

connect().catch(error => {
  console.error('Fatal startup error:', error)
  process.exitCode = 1
})