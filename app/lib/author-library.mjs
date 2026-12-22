import {createHash} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const LIBRARY_FILE = 'author-library.json'
const IMAGE_DIRECTORY = 'author-images'
const MAX_LIBRARY_BYTES = 2 * 1024 * 1024
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MODEL_ID = /^[0-9a-f]{64}$/
const IMAGE_KEY = /^[0-9a-f]{64}$/
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g

const HTML_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
})

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function comparablePath(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function samePath(left, right) {
  return comparablePath(left) === comparablePath(right)
}

function isWithin(parent, child, allowEqual = false) {
  const relative = path.relative(comparablePath(parent), comparablePath(child))
  if (relative === '') return allowEqual
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function cleanRoot(root) {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0')) return null
  try {
    return fs.realpathSync.native(path.resolve(root.trim()))
  } catch {
    return null
  }
}

function decodeHtmlEntities(text) {
  return text.replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z][a-z0-9]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase()
    if (Object.hasOwn(HTML_ENTITIES, lower)) return HTML_ENTITIES[lower]
    if (!lower.startsWith('#')) return match
    const codePoint = lower.startsWith('#x')
      ? Number.parseInt(lower.slice(2), 16)
      : Number.parseInt(lower.slice(1), 10)
    if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return match
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) return match
    return String.fromCodePoint(codePoint)
  })
}

function clipText(value, limit) {
  if (value.length <= limit) return value
  let clipped = value.slice(0, limit)
  if (/[\ud800-\udbff]$/.test(clipped)) clipped = clipped.slice(0, -1)
  return clipped.trimEnd()
}

function plainText(value, limit) {
  if (typeof value !== 'string') return ''
  let text = value.normalize('NFC').replace(/\0/g, '')
  for (let pass = 0; pass < 2; pass++) {
    text = text
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|iframe|object|embed|svg|math|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
      .replace(/<\/?[a-z][^>]*>/gi, ' ')
      .replace(/!\[[^\]\r\n]*\]\([^)\r\n]*\)/g, ' ')
      .replace(/\[([^\]\r\n]+)\]\([^)\r\n]*\)/g, '$1')
      .replace(/^\s*\[[^\]\r\n]+\]:\s*\S+.*$/gm, ' ')
      .replace(/\b(?:https?|ftp|file|data|javascript|vbscript):[^\s<>"']+/gi, ' ')
      .replace(/\bwww\.[^\s<>"']+/gi, ' ')
    text = decodeHtmlEntities(text)
  }
  text = text
    .replace(INVISIBLE, '')
    .replace(CONTROL, ' ')
    .replace(/\b[a-z]:[\\/][^\s<>"',，。；;]+/gi, ' ')
    .replace(/\\\\[^\s<>"',，。；;]+/g, ' ')
    .replace(/(^|[\s(（])\/(?:[^\s/()（）]+\/)+[^\s/()（）]*/g, '$1 ')
    .replace(/(^|\s)(?:\.\.[\\/])+[^\s<>"',，。；;]*/g, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return clipText(text, limit)
}

function ipv4Octets(host) {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const octets = parts.map(part => /^\d{1,3}$/.test(part) ? Number(part) : NaN)
  return octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255) ? octets : null
}

function privateIpv4(octets) {
  const [a, b, c] = octets
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 192 && b === 0 && c === 0)
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
}

function privateIpv6(host) {
  if (host === '::' || host === '::1' || host.startsWith('::ffff:')) return true
  const first = host.split(':')[0]
  if (!first) return false
  const group = Number.parseInt(first, 16)
  if (!Number.isInteger(group)) return true
  return (group & 0xfe00) === 0xfc00
    || (group & 0xffc0) === 0xfe80
    || (group & 0xff00) === 0xff00
}

export function publicHttpsSource(value) {
  if (typeof value !== 'string') return ''
  const raw = value.trim().normalize('NFC')
  if (!raw || raw.length > 2048 || CONTROL.test(raw) || /\s|[\\]/.test(raw)) return ''
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return ''
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
    if (!host) return ''
    if (host === 'localhost' || host.endsWith('.localhost')
      || host.endsWith('.local') || host.endsWith('.internal')
      || host.endsWith('.lan') || host.endsWith('.home')) return ''
    const v4 = ipv4Octets(host)
    if (v4) {
      if (privateIpv4(v4)) return ''
    } else if (host.includes(':')) {
      if (privateIpv6(host)) return ''
    } else if (!host.includes('.')) {
      return ''
    }
    return parsed.href
  } catch {
    return ''
  }
}

function cleanList(value, limit, itemLimit) {
  if (!Array.isArray(value)) return []
  const output = []
  const seen = new Set()
  for (const item of value) {
    if (output.length >= limit) break
    if (typeof item !== 'string') continue
    const text = plainText(item, itemLimit)
    if (!text || seen.has(text)) continue
    seen.add(text)
    output.push(text)
  }
  return output
}

function cleanEvidence(value) {
  if (typeof value === 'string') return plainText(value, 800)
  if (!Array.isArray(value)) return ''
  const parts = []
  let length = 0
  for (const item of value) {
    if (parts.length >= 8) break
    const text = plainText(item, 300)
    if (!text || parts.includes(text)) continue
    const nextLength = length + text.length + (parts.length ? 1 : 0)
    if (nextLength > 800) break
    parts.push(text)
    length = nextLength
  }
  return parts.join('；')
}

function cleanWeight(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Object.is(value, -0) ? 0 : value
}

function cleanImages(value) {
  if (!Array.isArray(value)) return []
  const output = []
  const seen = new Set()
  for (const item of value) {
    if (output.length >= 8) break
    if (!isRecord(item) || typeof item.key !== 'string' || !IMAGE_KEY.test(item.key) || seen.has(item.key)) continue
    seen.add(item.key)
    output.push({key: item.key, caption: plainText(item.caption, 160)})
  }
  return output
}

export function projectAuthorCard(value) {
  if (!isRecord(value)) return null
  const match = value.match === 'exact' || value.match === 'upstream' ? value.match : ''
  if (!match) return null
  const title = plainText(value.title, 160)
  const author = plainText(value.author, 160)
  const version = plainText(value.version, 120)
  const source = publicHttpsSource(value.source)
  const evidence = cleanEvidence(value.evidence)
  const summary = plainText(value.summary, 1000)
  const triggers = cleanList(value.triggers, 16, 64)
  let min = cleanWeight(value.min)
  let max = cleanWeight(value.max)
  if (min !== null && max !== null && min > max) {
    min = null
    max = null
  }
  const images = cleanImages(value.images)
  if (!(title || author || version || source || evidence || summary || triggers.length || min !== null || max !== null || images.length)) {
    return null
  }
  return {match, title, author, version, source, evidence, summary, triggers, min, max, images}
}

function readJsonFile(root, name, maxBytes) {
  const realRoot = cleanRoot(root)
  if (!realRoot) return null
  const candidate = path.join(realRoot, name)
  let descriptor
  try {
    const entry = fs.lstatSync(candidate)
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size <= 0 || entry.size > maxBytes) return null
    if (!samePath(path.dirname(candidate), realRoot)) return null
    descriptor = fs.openSync(candidate, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    const before = fs.fstatSync(descriptor)
    if (!before.isFile() || before.size <= 0 || before.size > maxBytes) return null
    const bytes = Buffer.allocUnsafe(before.size)
    let offset = 0
    while (offset < before.size) {
      const read = fs.readSync(descriptor, bytes, offset, before.size - offset, null)
      if (read <= 0) return null
      offset += read
    }
    const after = fs.fstatSync(descriptor)
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) return null
    const actual = fs.realpathSync.native(candidate)
    if (path.basename(actual) !== name || !samePath(actual, candidate) || !isWithin(realRoot, actual)) return null
    return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  } finally {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor)
      } catch {}
    }
  }
}

function loadLibrary(root) {
  const raw = readJsonFile(root, LIBRARY_FILE, MAX_LIBRARY_BYTES)
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.entries)) return new Map()
  const cards = new Map()
  for (const [id, value] of Object.entries(raw.entries)) {
    if (!MODEL_ID.test(id)) continue
    const card = projectAuthorCard(value)
    if (card) cards.set(id, card)
  }
  return cards
}

function cloneCard(card) {
  return {
    ...card,
    triggers: [...card.triggers],
    images: card.images.map(image => ({...image})),
  }
}

export function enrichAuthorModels(root, models) {
  if (!Array.isArray(models)) return []
  const cards = loadLibrary(root)
  return models.map(model => {
    if (!isRecord(model)) return model
    let rest = model
    if (Object.hasOwn(model, 'authorCard')) {
      const {authorCard: _ignored, ...copy} = model
      rest = copy
    }
    if (model.available !== true || typeof model.id !== 'string' || !MODEL_ID.test(model.id)) return rest
    const card = cards.get(model.id)
    return card ? {...rest, authorCard: cloneCard(card)} : rest
  })
}

function registeredImageKeys(root, models) {
  if (!Array.isArray(models) || !models.length) return null
  const cards = loadLibrary(root)
  if (!cards.size) return null
  const allowed = new Set()
  for (const model of models) {
    if (!isRecord(model) || model.available !== true
      || typeof model.id !== 'string' || !MODEL_ID.test(model.id)) continue
    const card = cards.get(model.id)
    if (!card) continue
    for (const image of card.images) allowed.add(image.key)
  }
  return allowed.size ? allowed : null
}

function readImage(root, key) {
  const realRoot = cleanRoot(root)
  if (!realRoot) return null
  const directory = path.join(realRoot, IMAGE_DIRECTORY)
  let descriptor
  try {
    const directoryEntry = fs.lstatSync(directory)
    if (!directoryEntry.isDirectory() || directoryEntry.isSymbolicLink()) return null
    const realDirectory = fs.realpathSync.native(directory)
    if (path.basename(realDirectory) !== IMAGE_DIRECTORY
      || !isWithin(realRoot, realDirectory) || samePath(realRoot, realDirectory)) return null
    const candidate = path.join(realDirectory, `${key}.jpg`)
    if (!samePath(path.dirname(candidate), realDirectory) || !isWithin(realDirectory, candidate)) return null
    const entry = fs.lstatSync(candidate)
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size <= 0 || entry.size > MAX_IMAGE_BYTES) return null
    const actual = fs.realpathSync.native(candidate)
    if (path.basename(actual) !== `${key}.jpg`
      || !samePath(actual, candidate) || !samePath(path.dirname(actual), realDirectory)
      || !isWithin(realDirectory, actual)) return null
    descriptor = fs.openSync(actual, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    const before = fs.fstatSync(descriptor)
    if (!before.isFile() || before.size <= 0 || before.size > MAX_IMAGE_BYTES) return null
    const bytes = Buffer.allocUnsafe(before.size)
    let offset = 0
    while (offset < before.size) {
      const read = fs.readSync(descriptor, bytes, offset, before.size - offset, null)
      if (read <= 0) return null
      offset += read
    }
    const after = fs.fstatSync(descriptor)
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) return null
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff
      || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return null
    if (createHash('sha256').update(bytes).digest('hex') !== key) return null
    return {bytes, mime: 'image/jpeg'}
  } catch {
    return null
  } finally {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor)
      } catch {}
    }
  }
}

export function authorImage(root, key, models) {
  if (typeof key !== 'string' || !IMAGE_KEY.test(key)) return null
  try {
    const allowed = registeredImageKeys(root, models)
    if (!allowed?.has(key)) return null
    return readImage(root, key)
  } catch {
    return null
  }
}
