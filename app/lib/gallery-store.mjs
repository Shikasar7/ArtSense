import {pixelKey} from './gallery-pixels.mjs'
import {readProjectPrefs, resolveProjectName} from './gallery-projects.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA_VERSION = 2
const SHA256 = /^[0-9a-f]{64}$/
const MAX_PAGE = 60
const DEFAULT_BATCH_SIZE = 24
const SOURCE_RANK = Object.freeze({ legacy: 0, comfy: 1, studio: 2, experiment: 3 })
const SOURCE_VALUES = new Set(Object.keys(SOURCE_RANK))
const SOURCE_ALIASES = Object.freeze({ community: 'legacy', sop: 'legacy' })
const SECTIONS = new Set(['daily', 'experiment'])
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const META_KEYS = new Set([
  'prompt', 'negative', 'seed', 'base', 'loras', 'steps', 'cfg', 'sampler',
  'scheduler', 'denoise', 'width', 'height', 'workflow', 'workflowHash',
  'source', 'parentImageId',
])
const MIN_LORA_STRENGTH = -20
const MAX_LORA_STRENGTH = 20
const MAX_IMAGE_DIMENSION = 1_000_000
const MAX_JOBS_BYTES = 64 * 1024 * 1024
const IS_WINDOWS = process.platform === 'win32'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS gallery_images(
 id TEXT PRIMARY KEY,
 section TEXT NOT NULL,
 source TEXT NOT NULL,
 sources TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 job_id TEXT,
 image_id TEXT,
 feedback TEXT,
 meta TEXT NOT NULL,
 meta_ranks TEXT NOT NULL DEFAULT '{}',
 embedded_meta TEXT NOT NULL DEFAULT '{}',
 mime TEXT NOT NULL,
 size INTEGER NOT NULL,
 source_rank INTEGER NOT NULL DEFAULT 0,
 job_rank INTEGER NOT NULL DEFAULT -1,
 image_rank INTEGER NOT NULL DEFAULT -1,
 feedback_rank INTEGER NOT NULL DEFAULT -1,
 updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS gallery_images_section_time
 ON gallery_images(section, created_at DESC, id);
CREATE TABLE IF NOT EXISTS gallery_aliases(
 path_key TEXT PRIMARY KEY,
 path TEXT NOT NULL,
 image_id TEXT NOT NULL REFERENCES gallery_images(id) ON DELETE RESTRICT,
 source TEXT NOT NULL,
 sources TEXT NOT NULL DEFAULT '[]',
 section TEXT NOT NULL,
 source_rank INTEGER NOT NULL DEFAULT 0,
 active INTEGER NOT NULL DEFAULT 1,
 mtime INTEGER NOT NULL,
 mtime_ns TEXT NOT NULL DEFAULT '',
 ctime_ns TEXT NOT NULL DEFAULT '',
 size INTEGER NOT NULL,
 stat_size TEXT NOT NULL DEFAULT '',
 meta_fingerprint TEXT NOT NULL DEFAULT '',
 job_id TEXT,
 source_image_id TEXT,
 feedback TEXT,
 explicit_meta TEXT NOT NULL DEFAULT '{}',
 explicit_meta_ranks TEXT NOT NULL DEFAULT '{}',
 job_rank INTEGER NOT NULL DEFAULT -1,
 image_rank INTEGER NOT NULL DEFAULT -1,
 feedback_rank INTEGER NOT NULL DEFAULT -1,
 updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS gallery_aliases_image
 ON gallery_aliases(image_id, active, source_rank DESC);
`

async function optionalModule(relative) {
  const url = new URL(relative, import.meta.url)
  if (!fs.existsSync(fileURLToPath(url))) return null
  return import(url.href)
}

const metaModule = await optionalModule('./gallery-meta.mjs')
const sourcesModule = await optionalModule('./gallery-sources.mjs')
const defaultReadGalleryMeta = typeof metaModule?.readGalleryMeta === 'function'
  ? metaModule.readGalleryMeta
  : null
const defaultReadImageDimensions = typeof metaModule?.readImageDimensions === 'function'
  ? metaModule.readImageDimensions
  : null
const defaultClassifyGalleryFile = typeof sourcesModule?.classifyGalleryFile === 'function'
  ? sourcesModule.classifyGalleryFile
  : null

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function pathKey(value) {
  const resolved = path.resolve(value)
  return IS_WINDOWS ? resolved.toLowerCase() : resolved
}

function normalizeAbsolute(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return null
  if (!path.isAbsolute(value)) return null
  const resolved = path.resolve(value)
  if (resolved.includes('\0')) return null
  if (IS_WINDOWS) {
    const root = path.parse(resolved).root
    if (resolved.slice(root.length).includes(':')) return null
  }
  return resolved
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

const QA_CROP_SEGMENTS = new Set([
  'qa', 'qa-crops', 'qa-crops-final', 'qa-metrics', 'qa-metrics-final',
  'qa_crops', 'crops', 'inspect', 'backup_old', '_pick', '_tmp',
])
const QA_CROP_SEGMENT_RE = /^(?:qa[-_]|crops[-_]|check[-_])/i
const QA_CROP_FILE_RE = /(?:^|[_-])tmp\.(?:png|jpe?g|webp)$|(?:^|[-_])(?:紧裁|并排放大)(?:[-_.]|$)|^crop[-_]/i
const OVERVIEW_FILE_RE = /(?:contact[-_ ]?sheet|拼图|总览|合集|对比|overview|collage)|^(?:cc)?grid[-_]|^sheet[-_]|^(?:grid|sheet|对比)$/i
const GENERIC_PROJECT_ROOTS = new Set(['renders', 'output', 'comfyui-output', 'images'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TEST_PROJECT_RE = /(?:^|[-_])(?:test|acceptance|pilot|smoke|probe|switch-test|ui-test)(?:$|[-_])/i

function cleanJobProjectName(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text || text.toLowerCase() === 'studio') return ''
  if (/[\\/]/.test(text) || /^[a-z]:/i.test(text) || UUID_RE.test(text)) return ''
  return text.slice(0, 120)
}

function formatStudioDateBucket(ms) {
  const value = cleanMs(ms)
  if (!value) return 'Studio 日常创作'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return 'Studio 日常创作'
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `Studio 创作 · ${y}-${m}-${day}`
}

function classifyProjectKind(project, source) {
  if (!project) return source === 'comfy' ? 'comfy' : 'theme'
  if (TEST_PROJECT_RE.test(project)) return 'test'
  if (source === 'comfy') return 'comfy'
  return 'theme'
}

function isForbiddenSegment(segment) {
  if (typeof segment !== 'string') return true
  const value = segment.trim().toLowerCase()
  if (!value || value === '.' || value === '..') return true
  if (value.startsWith('.')) return true
  if (value === '$recycle.bin' || value === 'recycle bin' || value === 'recycle'
    || value === 'recycler' || value === 'recycled' || value === '回收站'
    || value === 'system volume information'
    || value === 'reference' || value === 'references') return true
  if (QA_CROP_SEGMENTS.has(value) || QA_CROP_SEGMENT_RE.test(value)) return true
  if (/^trash(?:can)?(?:$|[-_. ])/.test(value)) return true
  if (/^(thumbs?|thumbnails?)$/.test(value)) return true
  if (/^(inputs?|input[-_. ]?(?:data|images?|files?|assets?)|inputdata|uploads?)$/.test(value)) return true
  return false
}

function isForbiddenPath(value) {
  const resolved = path.resolve(value)
  const root = path.parse(resolved).root
  const segments = resolved.slice(root.length).split(/[\\/]+/).filter(Boolean)
  if (segments.some(isForbiddenSegment)) return true
  const last = segments.at(-1)
  return Boolean(last && IMAGE_EXTENSIONS.has(path.extname(last).toLowerCase()) && QA_CROP_FILE_RE.test(last))
}

function isOverviewFileName(fileName) {
  if (typeof fileName !== 'string' || !fileName) return false
  const stem = path.basename(fileName, path.extname(fileName)).trim()
  if (!stem) return false
  return OVERVIEW_FILE_RE.test(stem)
}

function deriveProjectFromPath(filePath, rootDirs) {
  if (typeof filePath !== 'string' || !filePath) return ''
  const resolved = path.resolve(filePath)
  for (const rootDir of rootDirs) {
    if (!rootDir || !isWithin(rootDir, resolved)) continue
    const rel = path.relative(rootDir, resolved)
    const segs = rel.split(/[\\/]+/).filter(Boolean)
    if (segs.length >= 2) return segs[0]
    return ''
  }
  const parsedRoot = path.parse(resolved).root
  const segs = resolved.slice(parsedRoot.length).split(/[\\/]+/).filter(Boolean)
  for (let i = segs.length - 3; i >= 0; i -= 1) {
    if (GENERIC_PROJECT_ROOTS.has(segs[i].toLowerCase())) {
      return segs[i + 1] || ''
    }
  }
  return ''
}

function isImagePath(value) {
  return IMAGE_EXTENSIONS.has(path.extname(value).toLowerCase())
}

function normalizeSource(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim().toLowerCase()
  const normalized = SOURCE_ALIASES[raw] ?? raw
  return SOURCE_VALUES.has(normalized) ? normalized : null
}

function normalizeSection(value) {
  if (value === undefined || value === null || value === '') return 'daily'
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return SECTIONS.has(normalized) ? normalized : null
}

function detectMime(bytes) {
  if (!Buffer.isBuffer(bytes)) return null
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp'
  }
  return null
}

function cleanMs(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return 0
  return Math.min(Math.trunc(number), Number.MAX_SAFE_INTEGER)
}

function bigintToMs(value) {
  if (typeof value !== 'bigint' || value <= 0n) return 0
  const ms = value / 1_000_000n
  if (ms > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER
  return Number(ms)
}

function cleanId(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > 512 || text.includes('\0')) return null
  return text
}

function cleanFeedback(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  return value
}

function cloneJson(value, depth = 0) {
  if (depth > 8) return undefined
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    if (value.length > 1000) return undefined
    const result = []
    for (const item of value) {
      const cloned = cloneJson(item, depth + 1)
      if (cloned !== undefined) result.push(cloned)
    }
    return result
  }
  if (!isRecord(value)) return undefined
  const result = {}
  for (const [key, item] of Object.entries(value)) {
    if (!key || key.length > 256) continue
    const cloned = cloneJson(item, depth + 1)
    if (cloned !== undefined) result[key] = cloned
  }
  return result
}

function isSwitchOff(value) {
  if (value === false || value === 0) return true
  if (typeof value !== 'string') return false
  return /^(?:false|0|off|none|disabled)$/i.test(value.trim())
}

function isDisabledItem(item) {
  return isSwitchOff(item.enabled) || isSwitchOff(item.active)
    || item.disabled === true || item.disabled === 1
    || (typeof item.disabled === 'string' && /^(?:true|1|yes|on|disabled)$/i.test(item.disabled.trim()))
}

function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const text = value.trim().replace(/^(['"])(.*)\1$/, '$2')
  if (!text || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return undefined
  const number = Number(text)
  return Number.isFinite(number) ? number : undefined
}

function cleanDimension(value) {
  const number = toFiniteNumber(value)
  return Number.isInteger(number) && number >= 1 && number <= MAX_IMAGE_DIMENSION ? number : undefined
}

function cleanSeed(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : undefined
  }
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!/^-?\d+$/.test(text) || text.length > 128) return undefined
  const number = Number(text)
  return Number.isSafeInteger(number) ? number : text
}

function safeModelName(value) {
  if (typeof value !== 'string') return null
  const normalized = value.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalized || /[\u0000-\u001f\u007f]/.test(normalized)) return null
  const parts = normalized.split('/')
  const base = parts[parts.length - 1]
  if (!base || /^(?:none|null|undefined)$/i.test(base)) return null
  return base.slice(0, 256)
}

function cleanMetaToken(value, maxLength = 256) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) return null
  if (/^(?:none|null|undefined)$/i.test(text) || /[\\/]/.test(text) || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    return null
  }
  return text
}

function sanitizeLoras(value) {
  if (!Array.isArray(value)) return null
  const result = []
  for (const item of value) {
    if (!isRecord(item)) continue
    if (isDisabledItem(item)) continue
    const name = safeModelName(item.name)
    if (!name) continue
    let strength = null
    if (item.strength !== undefined && item.strength !== null && item.strength !== '') {
      strength = toFiniteNumber(item.strength)
      if (strength === undefined || strength < MIN_LORA_STRENGTH || strength > MAX_LORA_STRENGTH) continue
    }
    result.push({ name, strength })
    if (result.length >= 64) break
  }
  return result
}

function sanitizeMeta(value) {
  if (!isRecord(value)) return {}
  const result = {}
  for (const key of META_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue
    const item = value[key]
    if (item === undefined) continue
    if (key === 'loras') {
      const loras = sanitizeLoras(item)
      if (loras) result.loras = loras
      continue
    }
    if (key === 'base') {
      if (item === null) result.base = null
      else {
        const base = safeModelName(item)
        if (base) result.base = base
      }
      continue
    }
    if (key === 'prompt' || key === 'negative' || key === 'sampler' || key === 'scheduler') {
      if (typeof item === 'string' || item === null) result[key] = item
      continue
    }
    if (key === 'seed') {
      if (item === null) result.seed = null
      else {
        const seed = cleanSeed(item)
        if (seed !== undefined) result.seed = seed
      }
      continue
    }
    if (key === 'steps' || key === 'cfg' || key === 'denoise') {
      if ((typeof item === 'number' && Number.isFinite(item)) || typeof item === 'string' || item === null) {
        result[key] = item
      }
      continue
    }
    if (key === 'width' || key === 'height') {
      if (item === null) result[key] = null
      else {
        const dimension = cleanDimension(item)
        if (dimension !== undefined) result[key] = dimension
      }
      continue
    }
    if (key === 'workflowHash' || key === 'source' || key === 'parentImageId') {
      if (item === null) result[key] = null
      else {
        const token = cleanMetaToken(item, key === 'parentImageId' ? 512 : 256)
        if (token) result[key] = token
      }
      continue
    }
    if (key === 'workflow') {
      if (typeof item === 'string' || item === null) {
        result.workflow = item
      } else {
        const cloned = cloneJson(item)
        if (cloned !== undefined) result.workflow = cloned
      }
    }
  }
  return result
}

function mergeMissingMeta(existing, supplement) {
  if (!isRecord(existing) || !isRecord(supplement)) return existing
  let merged = null
  for (const key of META_KEYS) {
    if (Object.prototype.hasOwnProperty.call(existing, key)
      || !Object.prototype.hasOwnProperty.call(supplement, key)
      || supplement[key] === undefined || supplement[key] === null) continue
    const value = supplement[key]
    if ((Array.isArray(value) && value.length === 0)
      || (isRecord(value) && Object.keys(value).length === 0)) continue
    if (!merged) merged = { ...existing }
    merged[key] = value
  }
  return merged || existing
}

function parseObject(text) {
  try {
    const value = JSON.parse(text)
    return isRecord(value) ? value : {}
  } catch {
    return {}
  }
}

function parseArray(text) {
  try {
    const value = JSON.parse(text)
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

function mergeSources(...groups) {
  const found = new Set()
  for (const group of groups) {
    if (!Array.isArray(group)) continue
    for (const item of group) {
      const source = normalizeSource(item)
      if (source) found.add(source)
    }
  }
  return [...found].sort((left, right) => {
    const delta = SOURCE_RANK[right] - SOURCE_RANK[left]
    if (delta) return delta
    return left < right ? -1 : left > right ? 1 : 0
  })
}

function canonicalValue(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(',')}]`
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalValue(value[key])}`).join(',')}}`
}

function digestValue(value) {
  return createHash('sha256').update(canonicalValue(value)).digest('hex')
}

function normalizeSearch(value) {
  return String(value ?? '').normalize('NFC').toLowerCase()
}

function appendSearchParts(value, parts, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    parts.push(String(value))
    return
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 256)) appendSearchParts(item, parts, depth + 1)
    return
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) appendSearchParts(item, parts, depth + 1)
  }
}

function searchableText(item) {
  const parts = [item.id, item.section, item.source, ...item.sources, String(item.createdAt)]
  if (item.project) parts.push(item.project)
  if (item.jobId) parts.push(item.jobId)
  if (item.imageId) parts.push(item.imageId)
  if (item.feedback) parts.push(item.feedback)
  appendSearchParts(item.meta, parts)
  return normalizeSearch(parts.join('\n'))
}

function pageLimit(value) {
  if (value === undefined || value === null || value === '') return MAX_PAGE
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return MAX_PAGE
  return Math.min(MAX_PAGE, Math.max(1, Math.trunc(number)))
}

function pageOffset(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(number))
}

function stampNow(now) {
  try {
    const value = Number(now())
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now()
  } catch {
    return Date.now()
  }
}

function rootSpecKey(spec) {
  return `${pathKey(spec.dir)}|${spec.source}|${spec.section}`
}

function addCandidate(candidates, filePath, addition) {
  const key = pathKey(filePath)
  let candidate = candidates.get(key)
  if (!candidate) {
    candidate = { path: filePath, key, rootSpecs: [], descriptors: [] }
    candidates.set(key, candidate)
  }
  if (addition.rootSpec) {
    const incoming = rootSpecKey(addition.rootSpec)
    if (!candidate.rootSpecs.some(spec => rootSpecKey(spec) === incoming)) {
      candidate.rootSpecs.push(addition.rootSpec)
    }
  }
  if (addition.descriptor) candidate.descriptors.push(addition.descriptor)
  return candidate
}

async function hasSymlinkComponent(dir, stopDir, cache) {
  const stopKey = stopDir ? pathKey(stopDir) : null
  let current = path.resolve(dir)
  const chain = []
  while (true) {
    const currentKey = pathKey(current)
    if (stopKey && currentKey === stopKey) break
    const cacheKey = `${stopKey ?? ''}|${currentKey}`
    if (cache.has(cacheKey)) {
      const result = cache.get(cacheKey)
      for (const item of chain) cache.set(item, result)
      return result
    }
    chain.push(cacheKey)
    let stat
    try {
      stat = await fs.promises.lstat(current)
    } catch {
      break
    }
    if (stat.isSymbolicLink()) {
      for (const item of chain) cache.set(item, true)
      return true
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  for (const item of chain) cache.set(item, false)
  return false
}

function tableColumns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name)))
}

function ensureColumn(db, table, name, definition) {
  const columns = tableColumns(db, table)
  if (!columns.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
}

function migrate(db) {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0)
  if (version > SCHEMA_VERSION) throw Error('作品库存储版本过新')
  if (version === SCHEMA_VERSION) {
    db.exec(SCHEMA)
    return
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const current = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0)
    if (current > SCHEMA_VERSION) throw Error('作品库存储版本过新')
    if (current !== SCHEMA_VERSION) {
      db.exec(SCHEMA)
      if (current < 2) {
        ensureColumn(db, 'gallery_images', 'embedded_meta', "TEXT NOT NULL DEFAULT '{}'")
        ensureColumn(db, 'gallery_aliases', 'sources', "TEXT NOT NULL DEFAULT '[]'")
        ensureColumn(db, 'gallery_aliases', 'mtime_ns', "TEXT NOT NULL DEFAULT ''")
        ensureColumn(db, 'gallery_aliases', 'ctime_ns', "TEXT NOT NULL DEFAULT ''")
        ensureColumn(db, 'gallery_aliases', 'stat_size', "TEXT NOT NULL DEFAULT ''")
        ensureColumn(db, 'gallery_aliases', 'meta_fingerprint', "TEXT NOT NULL DEFAULT ''")
        ensureColumn(db, 'gallery_aliases', 'job_id', 'TEXT')
        ensureColumn(db, 'gallery_aliases', 'source_image_id', 'TEXT')
        ensureColumn(db, 'gallery_aliases', 'feedback', 'TEXT')
        ensureColumn(db, 'gallery_aliases', 'explicit_meta', "TEXT NOT NULL DEFAULT '{}'")
        ensureColumn(db, 'gallery_aliases', 'explicit_meta_ranks', "TEXT NOT NULL DEFAULT '{}'")
        ensureColumn(db, 'gallery_aliases', 'job_rank', 'INTEGER NOT NULL DEFAULT -1')
        ensureColumn(db, 'gallery_aliases', 'image_rank', 'INTEGER NOT NULL DEFAULT -1')
        ensureColumn(db, 'gallery_aliases', 'feedback_rank', 'INTEGER NOT NULL DEFAULT -1')
      }
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
    }
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    throw error
  }
}

export function createGalleryStore(root, options = {}) {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0')) {
    throw Error('作品库存储目录无效')
  }
  const trusted = isRecord(options) ? options : {}
  const readGalleryMeta = typeof trusted.readGalleryMeta === 'function'
    ? trusted.readGalleryMeta
    : defaultReadGalleryMeta
  const readImageDimensions = typeof trusted.readImageDimensions === 'function'
    ? trusted.readImageDimensions
    : defaultReadImageDimensions
  const classifyGalleryFile = typeof trusted.classifyGalleryFile === 'function'
    ? trusted.classifyGalleryFile
    : defaultClassifyGalleryFile
  const now = typeof trusted.now === 'function' ? trusted.now : Date.now
  const readFile = typeof trusted.readFile === 'function'
    ? trusted.readFile
    : filePath => fs.promises.readFile(filePath)
  const yieldFn = typeof trusted.yield === 'function'
    ? trusted.yield
    : () => new Promise(resolve => setImmediate(resolve))
  const requestedBatch = Number(trusted.batchSize)
  const batchSize = Number.isFinite(requestedBatch) && requestedBatch >= 1
    ? Math.min(200, Math.max(1, Math.trunc(requestedBatch)))
    : DEFAULT_BATCH_SIZE

  const directory = path.resolve(root)
  try {
    fs.mkdirSync(directory, { recursive: true })
  } catch {
    throw Error('作品库存储目录不可用')
  }

  const file = path.join(directory, 'gallery.sqlite')
  let db
  try {
    db = new DatabaseSync(file)
    db.exec('PRAGMA busy_timeout=8000')
    db.exec('PRAGMA foreign_keys=ON')
    let journalMode = null
    try {
      journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode
    } catch {}
    if (String(journalMode || '').toLowerCase() !== 'wal') db.exec('PRAGMA journal_mode=WAL')
    db.exec('PRAGMA synchronous=FULL')
    migrate(db)
  } catch {
    try { db?.close() } catch {}
    throw Error('作品库存储不可用')
  }

  const getImage = db.prepare('SELECT * FROM gallery_images WHERE id=?')
  // Keep byte IDs stable for historical links, favourites and provenance.
  db.exec('CREATE TABLE IF NOT EXISTS gallery_pixels (id TEXT PRIMARY KEY, pixel TEXT NOT NULL) STRICT')
  const savePixel=db.prepare('INSERT OR REPLACE INTO gallery_pixels(id,pixel) VALUES(?,?)')
  const hasPixel=db.prepare('SELECT 1 FROM gallery_pixels WHERE id=?')
  const getAlias = db.prepare('SELECT * FROM gallery_aliases WHERE path_key=?')
  const insertImage = db.prepare(`
   INSERT INTO gallery_images(
    id, section, source, sources, created_at, job_id, image_id, feedback,
    meta, meta_ranks, embedded_meta, mime, size,
    source_rank, job_rank, image_rank, feedback_rank, updated_at
   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const updateImageEmbedded = db.prepare(`
   UPDATE gallery_images SET embedded_meta=?, mime=?, size=? WHERE id=?
  `)
  const updateImageAggregate = db.prepare(`
   UPDATE gallery_images SET
    section=?, source=?, sources=?, created_at=?, job_id=?, image_id=?, feedback=?,
    meta=?, meta_ranks=?, source_rank=?, job_rank=?, image_rank=?, feedback_rank=?, updated_at=?
   WHERE id=?
  `)
  const upsertAlias = db.prepare(`
   INSERT INTO gallery_aliases(
    path_key, path, image_id, source, sources, section, source_rank, active,
    mtime, mtime_ns, ctime_ns, size, stat_size, meta_fingerprint,
    job_id, source_image_id, feedback, explicit_meta, explicit_meta_ranks,
    job_rank, image_rank, feedback_rank, updated_at
   ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(path_key) DO UPDATE SET
    path=excluded.path,
    image_id=excluded.image_id,
    source=excluded.source,
    sources=excluded.sources,
    section=excluded.section,
    source_rank=excluded.source_rank,
    active=1,
    mtime=excluded.mtime,
    mtime_ns=excluded.mtime_ns,
    ctime_ns=excluded.ctime_ns,
    size=excluded.size,
    stat_size=excluded.stat_size,
    meta_fingerprint=excluded.meta_fingerprint,
    job_id=excluded.job_id,
    source_image_id=excluded.source_image_id,
    feedback=excluded.feedback,
    explicit_meta=excluded.explicit_meta,
    explicit_meta_ranks=excluded.explicit_meta_ranks,
    job_rank=excluded.job_rank,
    image_rank=excluded.image_rank,
    feedback_rank=excluded.feedback_rank,
    updated_at=excluded.updated_at
  `)
  const setAliasActive = db.prepare('UPDATE gallery_aliases SET active=?, updated_at=? WHERE path_key=?')
  const allAliases = db.prepare('SELECT path_key, path, image_id, active FROM gallery_aliases')
  const activeAliasesForImage = db.prepare(`
   SELECT * FROM gallery_aliases
   WHERE image_id=? AND active=1
   ORDER BY source_rank ASC, path_key ASC
  `)
  // Collapse before section counts and pagination. Prefer the managed record,
  // including its project, selection state and recoverable generation metadata.
  db.exec(`
    CREATE TEMP VIEW gallery_visible AS
    WITH ranked AS (
      SELECT i.id, row_number() OVER (
        PARTITION BY coalesce(p.pixel,i.id)
        ORDER BY (i.image_id IS NOT NULL) DESC, (i.source='studio') DESC,
           (i.section='experiment') DESC, (i.feedback IS NOT NULL) DESC,
           i.source_rank DESC, i.created_at DESC, i.id ASC
      ) AS priority
      FROM gallery_images i LEFT JOIN gallery_pixels p ON p.id=i.id
      WHERE EXISTS (SELECT 1 FROM gallery_aliases a WHERE a.image_id=i.id AND a.active=1)
    )
    SELECT i.* FROM gallery_images i JOIN ranked r ON i.id=r.id WHERE r.priority=1
  `)
  const countBySection = db.prepare('SELECT section,count(*) AS n FROM gallery_visible GROUP BY section')
  const activeRowsBySection = db.prepare('SELECT * FROM gallery_visible WHERE section=? ORDER BY created_at DESC,id ASC')
  const activeAliasesById = db.prepare(`
   SELECT path
   FROM gallery_aliases
   WHERE image_id=? AND active=1
   ORDER BY source_rank DESC, path ASC
  `)
  const allActiveAliasPaths = db.prepare(`
   SELECT image_id, path
   FROM gallery_aliases
   WHERE active=1
   ORDER BY source_rank DESC, path ASC
  `)

  function readConfiguredRootDirs() {
    try {
      const cfgPath = path.join(directory, 'gallery-roots.json')
      if (!fs.existsSync(cfgPath)) return []
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
      const list = Array.isArray(parsed?.roots) ? parsed.roots : []
      return list
        .map(entry => (isRecord(entry) ? normalizeAbsolute(entry.dir) : null))
        .filter(Boolean)
        .sort((a, b) => b.length - a.length)
    } catch {
      return []
    }
  }

  const emptyJobIndex = { pairs: new Map(), unique: new Map(), jobProjects: new Map() }
  let jobIndexCache = null
  const imageRecords = new WeakMap()

  function putUniqueJobMeta(map, key, value) {
    if (!map.has(key)) {
      map.set(key, value)
      return
    }
    if (map.get(key) !== null) map.set(key, null)
  }

  function readJobRenderIndex() {
    const jobsFile = path.join(directory, 'jobs.json')
    let rootStat
    let stat
    try {
      rootStat = fs.lstatSync(directory)
      stat = fs.lstatSync(jobsFile, { bigint: true })
    } catch {
      jobIndexCache = null
      return emptyJobIndex
    }
    if (rootStat.isSymbolicLink() || stat.isSymbolicLink() || !stat.isFile()
      || stat.size > BigInt(MAX_JOBS_BYTES)) {
      jobIndexCache = null
      return emptyJobIndex
    }
    const signature = [
      stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs,
    ].join(':')
    if (jobIndexCache?.signature === signature) return jobIndexCache.index

    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(jobsFile, 'utf8'))
    } catch {
      jobIndexCache = null
      return emptyJobIndex
    }
    const jobs = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.jobs) ? parsed.jobs : []
    const index = { pairs: new Map(), unique: new Map(), jobProjects: new Map() }
    for (const job of jobs) {
      if (!isRecord(job)) continue
      const jobId = cleanId(job.id) || ''
      const jobProj = cleanJobProjectName(job.project)
      if (jobId && jobProj) index.jobProjects.set(jobId.toLowerCase(), jobProj)
      if (!Array.isArray(job.images)) continue
      const render = sanitizeMeta(job.renderRecord)
      delete render.seed
      for (const image of job.images) {
        if (!isRecord(image)) continue
        const imageId = cleanId(image.image_id)
        if (!imageId) continue
        const actual = sanitizeMeta(image.renderRecord)
        const meta = { ...render, ...actual }
        if (actual.workflowHash) imageRecords.set(meta, actual)
        const seed = cleanSeed(image.seed)
        if (seed !== undefined) meta.seed = seed
        if (!Object.keys(meta).length) continue
        if (jobId) putUniqueJobMeta(index.pairs, `${jobId}\0${imageId}`, meta)
        putUniqueJobMeta(index.unique, imageId, meta)
      }
    }
    jobIndexCache = { signature, index }
    return index
  }

  let closed = false
  let scanTail = Promise.resolve()

  function assertOpen() {
    if (closed) throw Error('作品库已关闭')
  }

  function transact(work) {
    assertOpen()
    db.exec('BEGIN IMMEDIATE')
    let active = true
    try {
      const value = work()
      db.exec('COMMIT')
      active = false
      return value
    } catch (error) {
      if (active) try { db.exec('ROLLBACK') } catch {}
      throw error
    }
  }

  function chooseAliasValue(aliases, valueField, rankField) {
    let bestValue = null
    let bestRank = -1
    let bestPath = ''
    for (const alias of aliases) {
      const value = alias[valueField]
      if (!value) continue
      const rank = Number(alias[rankField] ?? -1)
      if (rank > bestRank || (rank === bestRank && (bestPath === '' || alias.path_key < bestPath))) {
        bestValue = value
        bestRank = rank
        bestPath = alias.path_key
      }
    }
    return { value: bestValue, rank: bestRank }
  }

  function recomputeImage(imageId, at) {
    const image = getImage.get(imageId)
    if (!image) return
    const aliases = activeAliasesForImage.all(imageId)
    if (!aliases.length) return

    let section = 'daily'
    let source = 'legacy'
    let sourceRank = -1
    let sourcePath = ''
    let sources = []
    let createdAt = cleanMs(image.created_at)
    for (const alias of aliases) {
      if (alias.section === 'experiment' || alias.source === 'experiment') section = 'experiment'
      const rank = Number(alias.source_rank) || 0
      const candidateSource = SOURCE_VALUES.has(alias.source) ? alias.source : 'legacy'
      if (rank > sourceRank || (rank === sourceRank && (sourcePath === '' || alias.path_key < sourcePath))) {
        source = candidateSource
        sourceRank = rank
        sourcePath = alias.path_key
      }
      sources = mergeSources(sources, parseArray(alias.sources), [candidateSource])
      const aliasTime = cleanMs(alias.mtime)
      if (aliasTime > 0) createdAt = createdAt > 0 ? Math.min(createdAt, aliasTime) : aliasTime
    }
    if (!sources.includes(source)) sources.unshift(source)

    const embedded = sanitizeMeta(parseObject(image.embedded_meta))
    const previousMeta = sanitizeMeta(parseObject(image.meta))
    const previousRanks = parseObject(image.meta_ranks)
    const meta = { ...embedded }
    const metaRanks = {}
    for (const key of Object.keys(embedded)) {
      metaRanks[key] = 0
    }
    const currentMeta = {}
    const currentRanks = {}
    const currentOwners = {}
    for (const alias of aliases) {
      const explicitMeta = sanitizeMeta(parseObject(alias.explicit_meta))
      const explicitRanks = parseObject(alias.explicit_meta_ranks)
      for (const [key, value] of Object.entries(explicitMeta)) {
        const rank = Number(explicitRanks[key] ?? alias.source_rank ?? 0)
        const previousRank = Number(currentRanks[key] ?? -1)
        const previousOwner = currentOwners[key] ?? '\uffff'
        if (!Object.prototype.hasOwnProperty.call(currentMeta, key)
          || rank > previousRank
          || (rank === previousRank && alias.path_key < previousOwner)) {
          currentMeta[key] = value
          currentRanks[key] = rank
          currentOwners[key] = alias.path_key
        }
      }
    }
    for (const [key, value] of Object.entries(currentMeta)) {
      meta[key] = value
      metaRanks[key] = currentRanks[key]
    }
    for (const [key, value] of Object.entries(previousMeta)) {
      const previousRank = Number(previousRanks[key] ?? 0)
      if (!Object.prototype.hasOwnProperty.call(currentMeta, key) && previousRank > 0) {
        meta[key] = value
        metaRanks[key] = previousRank
      } else if (!Object.prototype.hasOwnProperty.call(meta, key)) {
        meta[key] = value
        metaRanks[key] = previousRank
      }
    }

    const job = chooseAliasValue(aliases, 'job_id', 'job_rank')
    const sourceImage = chooseAliasValue(aliases, 'source_image_id', 'image_rank')
    const feedback = chooseAliasValue(aliases, 'feedback', 'feedback_rank')
    if (!job.value && image.job_id) {
      job.value = image.job_id
      job.rank = Number(image.job_rank ?? -1)
    }
    if (!sourceImage.value && image.image_id) {
      sourceImage.value = image.image_id
      sourceImage.rank = Number(image.image_rank ?? -1)
    }
    if (!feedback.value && image.feedback) {
      feedback.value = image.feedback
      feedback.rank = Number(image.feedback_rank ?? -1)
    }
    updateImageAggregate.run(
      section,
      source,
      JSON.stringify(sources),
      createdAt,
      job.value,
      sourceImage.value,
      feedback.value,
      JSON.stringify(meta),
      JSON.stringify(metaRanks),
      sourceRank,
      job.rank,
      sourceImage.rank,
      feedback.rank,
      at,
      imageId,
    )
  }

  function applyRecord(record, at, affected) {
    if(record.readContent)savePixel.run(record.id,record.pixel||record.id)
    const existingAlias = getAlias.get(record.pathKey)
    const oldImageId = existingAlias?.image_id ?? null
    const sameContent = Boolean(existingAlias && oldImageId === record.id)
    if (!existingAlias && !record.readContent) throw Error('作品库别名状态已变化')

    let image = getImage.get(record.id)
    if (!image) {
      const embedded = record.readContent ? record.embeddedMeta : {}
      const embeddedJson = JSON.stringify(embedded)
      insertImage.run(
        record.id,
        record.section,
        record.source,
        JSON.stringify(record.sources),
        record.createdAt,
        null,
        null,
        null,
        embeddedJson,
        '{}',
        embeddedJson,
        record.mime,
        record.size,
        0,
        -1,
        -1,
        -1,
        at,
      )
      image = getImage.get(record.id)
    } else if (record.readContent) {
      const nextEmbedded = Object.keys(record.embeddedMeta).length
        ? record.embeddedMeta
        : sanitizeMeta(parseObject(image.embedded_meta))
      const embeddedJson = JSON.stringify(nextEmbedded)
      if (embeddedJson !== image.embedded_meta
        || record.mime !== image.mime
        || record.size !== Number(image.size)) {
        updateImageEmbedded.run(embeddedJson, record.mime, record.size, record.id)
      }
    }

    let jobId = record.jobId
    let jobRank = record.jobRank
    let sourceImageId = record.sourceImageId
    let imageRank = record.imageRank
    let feedback = record.feedback
    let feedbackRank = record.feedbackRank
    let explicitMeta = { ...record.explicitMeta }
    let explicitMetaRanks = { ...record.explicitMetaRanks }

    if (sameContent) {
      if (!jobId && existingAlias.job_id) {
        jobId = existingAlias.job_id
        jobRank = Number(existingAlias.job_rank ?? -1)
      }
      if (!sourceImageId && existingAlias.source_image_id) {
        sourceImageId = existingAlias.source_image_id
        imageRank = Number(existingAlias.image_rank ?? -1)
      }
      if (!feedback && existingAlias.feedback) {
        feedback = existingAlias.feedback
        feedbackRank = Number(existingAlias.feedback_rank ?? -1)
      }
      const previousMeta = sanitizeMeta(parseObject(existingAlias.explicit_meta))
      const previousRanks = parseObject(existingAlias.explicit_meta_ranks)
      for (const [key, value] of Object.entries(explicitMeta)) {
        previousMeta[key] = value
        previousRanks[key] = explicitMetaRanks[key]
      }
      explicitMeta = previousMeta
      explicitMetaRanks = previousRanks
    }

    upsertAlias.run(
      record.pathKey,
      record.path,
      record.id,
      record.source,
      JSON.stringify(record.sources),
      record.section,
      record.sourcePriority,
      record.createdAt,
      record.mtimeNs,
      record.ctimeNs,
      record.size,
      record.statSize,
      record.fingerprint,
      jobId,
      sourceImageId,
      feedback,
      JSON.stringify(explicitMeta),
      JSON.stringify(explicitMetaRanks),
      jobRank,
      imageRank,
      feedbackRank,
      at,
    )
    affected.add(record.id)
    if (oldImageId && oldImageId !== record.id) affected.add(oldImageId)
  }

  function applyBatch(records, at) {
    transact(() => {
      const affected = new Set()
      for (const record of records) applyRecord(record, at, affected)
      for (const imageId of affected) recomputeImage(imageId, at)
    })
  }

  async function collectRoot(spec, candidates, traversedDirKeys, unreadableDirs) {
    let rootStat
    try {
      rootStat = await fs.promises.lstat(spec.dir)
    } catch {
      return
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return
    spec.validated = true
    const stack = [spec.dir]
    let discovered = 0
    while (stack.length) {
      assertOpen()
      const current = stack.pop()
      let entries
      try {
        entries = await fs.promises.readdir(current, { withFileTypes: true })
      } catch {
        unreadableDirs.add(current)
        continue
      }
      assertOpen()
      traversedDirKeys.add(pathKey(current))
      entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
      for (const entry of entries) {
        if (isForbiddenSegment(entry.name) || entry.isSymbolicLink()) continue
        const full = path.join(current, entry.name)
        if (entry.isDirectory()) {
          let stat
          try {
            stat = await fs.promises.lstat(full)
          } catch {
            continue
          }
          if (!stat.isSymbolicLink() && stat.isDirectory()) stack.push(full)
          continue
        }
        if (!entry.isFile() || !isImagePath(full)) continue
        addCandidate(candidates, full, { rootSpec: spec })
        discovered += 1
        if (discovered % 128 === 0) {
          assertOpen()
          await yieldFn()
        }
      }
    }
  }

  function buildRawContext(candidate, nearestRoot, stat) {
    const specs = []
    const seenSpecs = new Set()
    const addSpec = spec => {
      const key = `${pathKey(spec.dir)}|${spec.source}|${spec.section}`
      if (seenSpecs.has(key)) return
      seenSpecs.add(key)
      specs.push(spec)
    }
    for (const spec of candidate.rootSpecs) {
      if (spec.validated) addSpec({ dir: spec.dir, source: spec.source, section: spec.section })
    }
    for (const descriptor of candidate.descriptors) {
      addSpec({
        dir: nearestRoot?.validated ? nearestRoot.dir : path.dirname(candidate.path),
        source: descriptor.source,
        section: descriptor.section,
      })
    }
    if (!specs.length) addSpec({ dir: path.dirname(candidate.path), source: 'legacy', section: 'daily' })

    const sourceSet = new Set()
    for (const spec of candidate.rootSpecs) {
      if (spec.validated) sourceSet.add(spec.source)
    }
    for (const descriptor of candidate.descriptors) sourceSet.add(descriptor.source)
    const sources = mergeSources([...sourceSet])
    if (!sources.length) sources.push('legacy')
    const source = sources[0]
    let sourcePriority = SOURCE_RANK[source] * 10
    for (const spec of candidate.rootSpecs) {
      if (spec.validated) sourcePriority = Math.max(sourcePriority, SOURCE_RANK[spec.source] * 10)
    }
    for (const descriptor of candidate.descriptors) {
      sourcePriority = Math.max(sourcePriority, descriptor.priority)
    }

    const rawSection = specs.some(spec => spec.section === 'experiment' || spec.source === 'experiment')
      ? 'experiment'
      : 'daily'
    const descriptors = candidate.descriptors.slice().sort((left, right) => {
      if (left.priority !== right.priority) return left.priority - right.priority
      return left.order - right.order
    })
    const explicitMeta = {}
    const explicitMetaRanks = {}
    let jobId = null
    let jobRank = -1
    let sourceImageId = null
    let imageRank = -1
    let feedback = null
    let feedbackRank = -1

    for (const descriptor of descriptors) {
      const nextMeta = sanitizeMeta(descriptor.meta)
      for (const [key, value] of Object.entries(nextMeta)) {
        explicitMeta[key] = value
        explicitMetaRanks[key] = descriptor.priority
      }
      if (descriptor.jobId && descriptor.priority >= jobRank) {
        jobId = descriptor.jobId
        jobRank = descriptor.priority
      }
      if (descriptor.imageId && descriptor.priority >= imageRank) {
        sourceImageId = descriptor.imageId
        imageRank = descriptor.priority
      }
      if (descriptor.feedback && descriptor.priority >= feedbackRank) {
        feedback = descriptor.feedback
        feedbackRank = descriptor.priority
      }
    }

    const fingerprintPayload = {
      version: 'gallery-alias-v2',
      rawSection,
      sources,
      sourcePriority,
      jobId,
      jobRank,
      sourceImageId,
      imageRank,
      feedback,
      feedbackRank,
      explicitMeta,
      explicitMetaRanks,
      specs: specs
        .map(spec => ({ dir: pathKey(spec.dir), source: spec.source, section: spec.section }))
        .sort((left, right) => {
          const a = `${left.dir}|${left.source}|${left.section}`
          const b = `${right.dir}|${right.source}|${right.section}`
          return a < b ? -1 : a > b ? 1 : 0
        }),
    }

    return {
      specs,
      rawSection,
      source,
      sources,
      sourcePriority,
      jobId,
      jobRank,
      sourceImageId,
      imageRank,
      feedback,
      feedbackRank,
      explicitMeta,
      explicitMetaRanks,
      fingerprint: digestValue(fingerprintPayload),
      mtimeNs: stat.mtimeNs.toString(),
      ctimeNs: stat.ctimeNs.toString(),
      statSize: stat.size.toString(),
      createdAt: bigintToMs(stat.mtimeNs) || bigintToMs(stat.birthtimeNs) || stampNow(now),
    }
  }

  function resolveSection(context, filePath) {
    let section = context.rawSection
    if (!classifyGalleryFile) return section
    for (const spec of context.specs) {
      try {
        const result = classifyGalleryFile(filePath, {
          dir: spec.dir,
          source: spec.source,
          section: spec.section,
        })
        if (result && typeof result.then === 'function') {
          Promise.resolve(result).catch(() => {})
          continue
        }
        const classified = typeof result === 'string'
          ? result.trim().toLowerCase()
          : isRecord(result) && typeof result.section === 'string'
            ? result.section.trim().toLowerCase()
            : null
        if (classified === 'experiment') section = 'experiment'
      } catch {}
    }
    return section
  }

  async function processCandidate(candidate, symlinkCache) {
    const nearestRoot = candidate.rootSpecs
      .slice()
      .sort((left, right) => right.dir.length - left.dir.length)[0] || null
    if (candidate.descriptors.length) {
      const stopDir = nearestRoot?.validated ? nearestRoot.dir : null
      if (await hasSymlinkComponent(path.dirname(candidate.path), stopDir, symlinkCache)) {
        return { blocked: true }
      }
    }

    let stat
    try {
      stat = await fs.promises.lstat(candidate.path, { bigint: true })
    } catch {
      return { blocked: true }
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return { blocked: true }

    const context = buildRawContext(candidate, nearestRoot, stat)
    const alias = getAlias.get(candidate.key)
    const image = alias ? getImage.get(alias.image_id) : null
    const statsSame = Boolean(alias
      && alias.mtime_ns === context.mtimeNs
      && alias.ctime_ns === context.ctimeNs
      && alias.stat_size === context.statSize)
    const metadataSame = Boolean(alias && alias.meta_fingerprint === context.fingerprint)

    const indexed=image && hasPixel.get(alias.image_id)
    if (alias && alias.active === 1 && indexed && statsSame && metadataSame
      && SECTIONS.has(alias.section) && SOURCE_VALUES.has(alias.source)) {
      return { unchanged: true }
    }

    const section = resolveSection(context, candidate.path)
    const needsRead = !alias || alias.active !== 1 || !indexed || !statsSame
    if (!needsRead) {
      return {
        record: {
          readContent: false,
          id: alias.image_id,
          path: candidate.path,
          pathKey: candidate.key,
          section,
          source: context.source,
          sources: context.sources,
          sourcePriority: context.sourcePriority,
          createdAt: context.createdAt || cleanMs(alias.mtime),
          mtimeNs: context.mtimeNs,
          ctimeNs: context.ctimeNs,
          statSize: context.statSize,
          fingerprint: context.fingerprint,
          mime: image.mime,
          size: Number(image.size),
          embeddedMeta: {},
          jobId: context.jobId,
          jobRank: context.jobRank,
          sourceImageId: context.sourceImageId,
          imageRank: context.imageRank,
          feedback: context.feedback,
          feedbackRank: context.feedbackRank,
          explicitMeta: context.explicitMeta,
          explicitMetaRanks: context.explicitMetaRanks,
        },
      }
    }

    let bytes
    try {
      bytes = await readFile(candidate.path)
    } catch {
      return { blocked: true }
    }
    const mime = detectMime(bytes)
    if (!mime) return { blocked: true }
    const id = createHash('sha256').update(bytes).digest('hex')
    let embeddedMeta = {}
    if (readGalleryMeta) {
      try {
        const result = readGalleryMeta(bytes)
        if (result && typeof result.then === 'function') {
          Promise.resolve(result).catch(() => {})
        } else {
          embeddedMeta = sanitizeMeta(result)
        }
      } catch {}
    }
    if (readImageDimensions) {
      try {
        const dimensions = readImageDimensions(bytes)
        if (dimensions && typeof dimensions.then !== 'function') {
          const width = cleanDimension(dimensions.width)
          const height = cleanDimension(dimensions.height)
          if (width !== undefined && height !== undefined) {
            embeddedMeta = { ...embeddedMeta, width, height }
          }
        } else if (dimensions && typeof dimensions.then === 'function') {
          Promise.resolve(dimensions).catch(() => {})
        }
      } catch {}
    }

    return {
      record: {
        readContent: true,
        pixel: mime==='image/png'?pixelKey(bytes):null,
        id,
        path: candidate.path,
        pathKey: candidate.key,
        section,
        source: context.source,
        sources: context.sources,
        sourcePriority: context.sourcePriority,
        createdAt: context.createdAt,
        mtimeNs: context.mtimeNs,
        ctimeNs: context.ctimeNs,
        statSize: context.statSize,
        fingerprint: context.fingerprint,
        mime,
        size: bytes.length,
        embeddedMeta,
        jobId: context.jobId,
        jobRank: context.jobRank,
        sourceImageId: context.sourceImageId,
        imageRank: context.imageRank,
        feedback: context.feedback,
        feedbackRank: context.feedbackRank,
        explicitMeta: context.explicitMeta,
        explicitMetaRanks: context.explicitMetaRanks,
      },
    }
  }

  function finishScan(traversedDirKeys, unreadableDirs, scannedRoots, seenPathKeys, inactivePathKeys) {
    const toDeactivate = []
    for (const row of allAliases.all()) {
      if (row.active !== 1) continue
      const forbidden = isForbiddenPath(row.path)
      const parentDir = path.dirname(row.path)
      const underScannedRoot = scannedRoots.some(root => isWithin(root, row.path))
      const unreadable = [...unreadableDirs].some(dir => isWithin(dir, parentDir))
      const directoryKnown = traversedDirKeys.has(pathKey(parentDir))
        || (underScannedRoot && !unreadable)
      const stale = directoryKnown && !seenPathKeys.has(row.path_key)
      if (forbidden || stale || inactivePathKeys.has(row.path_key)) toDeactivate.push(row)
    }
    if (!toDeactivate.length) return 0
    transact(() => {
      const at = stampNow(now)
      const affected = new Set()
      for (const row of toDeactivate) {
        setAliasActive.run(0, at, row.path_key)
        affected.add(row.image_id)
      }
      for (const imageId of affected) recomputeImage(imageId, at)
    })
    return toDeactivate.length
  }

  function publicItem(row) {
    const source = SOURCE_VALUES.has(row.source) ? row.source : 'legacy'
    const sources = mergeSources(parseArray(row.sources), [source])
    if (!sources.includes(source)) sources.unshift(source)
    else if (sources[0] !== source) {
      const index = sources.indexOf(source)
      sources.splice(index, 1)
      sources.unshift(source)
    }
    const item = {
      id: row.id,
      section: row.section === 'experiment' ? 'experiment' : 'daily',
      source,
      sources,
      createdAt: cleanMs(row.created_at),
    }
    if (row.job_id) item.jobId = row.job_id
    if (row.image_id) item.imageId = row.image_id
    if (row.feedback) item.feedback = row.feedback
    item.meta = sanitizeMeta(parseObject(row.meta))
    return item
  }

  async function runScan(input) {
    assertOpen()
    if (!isRecord(input)) throw Error('作品库扫描输入无效')
    const rootsInput = input.roots ?? []
    const filesInput = input.files ?? []
    if (!Array.isArray(rootsInput) || !Array.isArray(filesInput)) {
      throw Error('作品库扫描输入无效')
    }

    const rootSpecs = []
    const seenRoots = new Set()
    for (const raw of rootsInput) {
      if (!isRecord(raw)) continue
      const dir = normalizeAbsolute(raw.dir)
      const source = normalizeSource(raw.source)
      const section = normalizeSection(raw.section)
      if (!dir || !source || !section || isForbiddenPath(dir)) continue
      const spec = {
        dir,
        source,
        section,
        validated: false,
      }
      const key = rootSpecKey(spec)
      if (seenRoots.has(key)) continue
      seenRoots.add(key)
      rootSpecs.push(spec)
    }

    const candidates = new Map()
    const traversedDirKeys = new Set()
    const unreadableDirs = new Set()
    const inactivePathKeys = new Set()
    const symlinkCache = new Map()

    for (const spec of rootSpecs) {
      await collectRoot(spec, candidates, traversedDirKeys, unreadableDirs)
    }
    const scannedRoots = rootSpecs.filter(spec => spec.validated).map(spec => spec.dir)

    for (let index = 0; index < filesInput.length; index += 1) {
      assertOpen()
      const raw = filesInput[index]
      if (!isRecord(raw)) continue
      const filePath = normalizeAbsolute(raw.path)
      if (!filePath) continue
      const key = pathKey(filePath)
      if (!isImagePath(filePath) || isForbiddenPath(filePath)) {
        inactivePathKeys.add(key)
        continue
      }
      const source = normalizeSource(raw.source) ?? 'legacy'
      const section = normalizeSection(raw.section)
      if (!section) continue
      const descriptor = {
        source,
        section,
        priority: SOURCE_RANK[source] * 10 + 1,
        order: index,
        jobId: cleanId(raw.jobId),
        imageId: cleanId(raw.imageId),
        feedback: cleanFeedback(raw.feedback),
        meta: isRecord(raw.meta) ? raw.meta : {},
      }
      const matchingRoots = rootSpecs.filter(spec => spec.validated && isWithin(spec.dir, filePath))
      const candidate = addCandidate(candidates, filePath, { descriptor })
      for (const spec of matchingRoots) {
        const incoming = rootSpecKey(spec)
        if (!candidate.rootSpecs.some(item => rootSpecKey(item) === incoming)) {
          candidate.rootSpecs.push(spec)
        }
      }
    }

    const list = [...candidates.values()].sort((left, right) => {
      return left.key < right.key ? -1 : left.key > right.key ? 1 : 0
    })
    const seenPathKeys = new Set(list.map(candidate => candidate.key))
    let indexed = 0
    let unchanged = 0
    let skipped = 0
    let failed = 0

    for (let start = 0; start < list.length; start += batchSize) {
      assertOpen()
      const batch = list.slice(start, start + batchSize)
      const records = []
      for (const candidate of batch) {
        assertOpen()
        let result = null
        try {
          result = await processCandidate(candidate, symlinkCache)
        } catch {
          inactivePathKeys.add(candidate.key)
          failed += 1
          continue
        }
        if (!result || result.blocked) {
          inactivePathKeys.add(candidate.key)
          skipped += 1
          continue
        }
        if (result.unchanged) {
          unchanged += 1
          continue
        }
        records.push(result.record)
      }
      assertOpen()
      if (records.length) {
        const at = stampNow(now)
        try {
          applyBatch(records, at)
          indexed += records.length
        } catch {
          for (const record of records) {
            assertOpen()
            try {
              const fallbackAt = stampNow(now)
              transact(() => {
                const affected = new Set()
                applyRecord(record, fallbackAt, affected)
                for (const imageId of affected) recomputeImage(imageId, fallbackAt)
              })
              indexed += 1
            } catch {
              failed += 1
            }
          }
        }
      }
      if (start + batchSize < list.length) {
        assertOpen()
        await yieldFn()
      }
    }

    assertOpen()
    finishScan(traversedDirKeys, unreadableDirs, scannedRoots, seenPathKeys, inactivePathKeys)
    return {
      scanned: list.length,
      indexed,
      unchanged,
      skipped,
      failed,
    }
  }

  function scan(input = {}) {
    if (closed) return Promise.reject(Error('作品库已关闭'))
    const run = scanTail.catch(() => {}).then(() => runScan(input))
    scanTail = run.catch(() => {})
    return run
  }

  function list(query = {}) {
    assertOpen()
    const input = isRecord(query) ? query : {}
    const section = normalizeSection(input.section) || 'daily'
    const counts = { daily: 0, experiment: 0 }
    for (const row of countBySection.all()) {
      if (row.section === 'daily' || row.section === 'experiment') {
        counts[row.section] = Number(row.n) || 0
      }
    }
    const needle = typeof input.q === 'string' ? normalizeSearch(input.q.trim()) : ''
    const jobIndex = readJobRenderIndex()
    const rootDirs = readConfiguredRootDirs()
    const projectPrefs = readProjectPrefs(directory)
    const primaryPathById = new Map()
    for (const aliasRow of allActiveAliasPaths.all()) {
      if (!primaryPathById.has(aliasRow.image_id) && typeof aliasRow.path === 'string') {
        primaryPathById.set(aliasRow.image_id, aliasRow.path)
      }
    }
    let items = activeRowsBySection.all(section).map(row => {
      const item = publicItem(row)
      let render = null
      if (item.jobId && item.imageId) {
        render = jobIndex.pairs.get(`${item.jobId}\0${item.imageId}`)
      } else if (!item.jobId && item.imageId) {
        render = jobIndex.unique.get(item.imageId)
      }
      if (isRecord(render)) {
        item.meta = mergeMissingMeta(item.meta, render)
        // A matching single-image submission is stronger evidence than embedded disabled nodes.
        const actual = imageRecords.get(render)
        if (actual && item.jobId) item.meta = { ...item.meta, ...actual }
      }
      const primaryPath = primaryPathById.get(item.id) || ''
      if (primaryPath) {
        let project = deriveProjectFromPath(primaryPath, rootDirs)
        if (project && UUID_RE.test(project)) {
          const fromJob = jobIndex.jobProjects.get(project.toLowerCase())
            || (item.jobId ? jobIndex.jobProjects.get(item.jobId.toLowerCase()) : '')
            || ''
          project = fromJob || formatStudioDateBucket(item.createdAt)
        } else if (!project && item.jobId) {
          const fromJob = jobIndex.jobProjects.get(item.jobId.toLowerCase()) || ''
          if (fromJob) project = fromJob
        }
        if (project) {
          const resolvedProject = resolveProjectName(project, projectPrefs)
          item.project = resolvedProject
          item.projectKind = classifyProjectKind(resolvedProject, item.source)
          if (projectPrefs.covers[resolvedProject] === item.id) item.pinnedCover = true
        }
        if (isOverviewFileName(path.basename(primaryPath))) item.isOverview = true
      }
      return item
    })
    if (needle) items = items.filter(item => searchableText(item).includes(needle))
    const total = items.length
    const offset = pageOffset(input.offset)
    const limit = pageLimit(input.limit)
    return {
      items: items.slice(offset, offset + limit),
      total,
      daily: counts.daily,
      experiment: counts.experiment,
    }
  }

  function verifiedImage(id) {
    if (closed || typeof id !== 'string' || !SHA256.test(id)) return null
    let rows
    try {
      rows = activeAliasesById.all(id)
    } catch {
      return null
    }
    for (const row of rows) {
      if (isForbiddenPath(row.path)) continue
      try {
        const stat = fs.lstatSync(row.path)
        if (stat.isSymbolicLink() || !stat.isFile()) continue
        const bytes = fs.readFileSync(row.path)
        const digest = createHash('sha256').update(bytes).digest('hex')
        if (digest !== id) continue
        const mime = detectMime(bytes)
        if (!mime) continue
        return { bytes, mime, path: row.path }
      } catch {}
    }
    return null
  }

  function image(id) {
    const verified = verifiedImage(id)
    return verified ? { bytes: verified.bytes, mime: verified.mime } : null
  }

  function resolveImagePath(id) {
    return verifiedImage(id)?.path ?? null
  }

  function close() {
    if (closed) return { closed: true }
    closed = true
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {}
    try { db.close() } catch {}
    return { closed: true }
  }

  return { scan, list, image, resolveImagePath, close }
}
