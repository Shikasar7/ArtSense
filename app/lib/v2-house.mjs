import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inspectImageFile } from './formats.mjs'
import { galleryVerdicts, setGalleryVerdict } from './gallery-history.mjs'
import { validateReceipt } from './online-review.mjs'

const SHA256 = /^[0-9a-f]{64}$/
const DAY_MS = 86_400_000
const MAX_SNAPSHOT_ITEMS = 4_000
const MAX_BATCH_FILES = 500
const MAX_REPORT_FILES = 200
const MAX_JSON_BYTES = 8 * 1024 * 1024
const MAX_JOBS_BYTES = 64 * 1024 * 1024
const MAX_RECEIPT_BYTES = 64 * 1024
const MAX_REQUEST_BYTES = 128 * 1024
const MAX_HASH_BYTES = 256 * 1024 * 1024
const STATE_FILE = 'house-state.json'
const CONFIG_FILE = 'house-config.json'
const OPERATIONS_DIR = 'house-operations'
const LOCK_FILE = '.v2-house.lock'
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u
const PATH_LIKE = /(?:[A-Za-z]:[\\/]|\\\\|\/(?:[^\s"'<>|，。；;：:]+))/u
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//iu
const TEMP_NAME = /(?:^|[._-])(?:tmp|temp|partial|part|scratch)(?:$|[._-])|\.(?:tmp|part|partial)$/iu
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))
const RETENTION_DAYS = Object.freeze({
  machine_rejected: 3,
  user_rejected: 7,
  duplicate: 3,
  temp: 1,
})
const DEFAULT_AUTOMATION = Object.freeze({
  enabled: false,
  onStart: false,
  intervalMinutes: 0,
  maxItemsPerRun: 20,
  rules: Object.freeze({
    machineRejected: false,
    userRejected: false,
    duplicate: false,
    temp: false,
  }),
  expire: false,
})
const AUTOMATION_KEYS = new Set(['enabled', 'onStart', 'intervalMinutes', 'maxItemsPerRun', 'rules', 'expire'])
const AUTOMATION_RULE_KEYS = new Set(['machineRejected', 'userRejected', 'duplicate', 'temp'])
const AUTOMATION_RULE_BY_REASON = Object.freeze({
  machine_rejected: 'machineRejected',
  user_rejected: 'userRejected',
  duplicate: 'duplicate',
  temp: 'temp',
})
const REASON_LABELS = Object.freeze({
  machine_rejected: '机器淘汰，隔离保留 3 日',
  user_rejected: '用户拒绝，隔离保留 7 日',
  duplicate: '重复文件，保留主副本并隔离副本 3 日',
  temp: '任务结束后无依赖的临时文件，隔离保留 1 日',
  legacy: '旧 SOP 隔离项',
})
const PROTECTION_LABELS = Object.freeze({
  adopted: '已采用',
  kept: '已收藏',
  final: '最终图',
  evidence: '证据图',
  referenced: '被依赖或引用',
  current_best: '当前最佳候选',
  active_job: '任务未结束',
  open_batch: '批次未收口',
  external: '外部文件',
  unknown_owner: '归属未知',
  experiment_keep: '实验代表或对照',
  missing_file: '文件缺失',
  content_changed: '内容已变化',
  referenced_sidecar: '元数据被引用',
})
const VERDICTS = new Set(['adopted', 'kept', 'rejected', 'pending'])
const FINAL_STATES = new Set(['final'])
const EXPERIMENT_HINT = /(?:^|[-_/])(?:p6|p7|experiment|experiments|lab|ab-test|对照|实验)(?:$|[-_/])/iu

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const pathKey = value => {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function cleanText(value, max = 200) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

function safeReason(value, max = 200) {
  const text = cleanText(value, max * 2)
  if (!text) return ''
  const redacted = text
    .replace(/[A-Za-z]:[\\/][^\s"'<>]*/g, '[已隐去]')
    .replace(/\\\\[^\s"'<>]+/g, '[已隐去]')
    .replace(/(^|[\s"'(\[:：,，;；=])\/[^\s"'<>]*/g, '$1[已隐去]')
  return redacted.slice(0, max).trim()
}

function safeToken(value, max = 180) {
  if (typeof value !== 'string') return ''
  const text = value.trim().normalize('NFC')
  if (!text || text.length > max || CONTROL.test(text)) return ''
  if (PATH_LIKE.test(text) || URL_LIKE.test(text) || text === '.' || text === '..') return ''
  if (text.includes('/') || text.includes('\\') || text.includes('..')) return ''
  return text
}

function safeArchiveId(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim().normalize('NFC')
  if (!text || text.length > 128 || CONTROL.test(text) || PATH_LIKE.test(text) || URL_LIKE.test(text)) return ''
  return text.replace(/[^A-Za-z0-9._:@-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 128)
}

function safeModelLabel(value, max = 120) {
  if (typeof value !== 'string') return ''
  const normalized = value.normalize('NFC').replace(/\\/g, '/').trim()
  if (!normalized || normalized.length > 512 || CONTROL.test(normalized) || URL_LIKE.test(normalized)) return ''
  const base = normalized.split('/').filter(Boolean).at(-1) || ''
  if (!base || base === '.' || base === '..' || /^[A-Za-z]:/.test(base)) return ''
  return base.slice(0, max)
}

function safeMessage(error) {
  const raw = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : ''
  const text = cleanText(raw, 240)
  if (!text || PATH_LIKE.test(text) || /[\\/]/.test(text) || URL_LIKE.test(text)) return '屋务操作失败'
  return text
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function hashText(value) {
  return sha256(Buffer.from(String(value), 'utf8'))
}

function finiteTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.trunc(value)
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed)
  }
  return 0
}

function finiteScore(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : null
}

function createClock(clock) {
  if (typeof clock === 'function') {
    return () => {
      try {
        const value = Number(clock())
        return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now()
      } catch {
        return Date.now()
      }
    }
  }
  if (isRecord(clock) && typeof clock.now === 'function') {
    return () => {
      try {
        const value = Number(clock.now())
        return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now()
      } catch {
        return Date.now()
      }
    }
  }
  if (isRecord(clock) && Number.isFinite(clock.now) && clock.now > 0) return () => Math.trunc(clock.now)
  return Date.now
}

function isWithin(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function hasSymlinkComponent(root, file) {
  const resolvedRoot = path.resolve(root)
  const resolvedFile = path.resolve(file)
  if (!isWithin(resolvedRoot, resolvedFile)) return true
  let cursor = resolvedRoot
  try {
    const rootStat = fs.lstatSync(cursor)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return true
    const relative = path.relative(resolvedRoot, resolvedFile)
    const parts = relative ? relative.split(path.sep).filter(Boolean) : []
    for (let index = 0; index < parts.length; index += 1) {
      cursor = path.join(cursor, parts[index])
      const stat = fs.lstatSync(cursor)
      if (stat.isSymbolicLink()) return true
      if (index < parts.length - 1 && !stat.isDirectory()) return true
    }
    const realRoot = fs.realpathSync.native(resolvedRoot)
    const realFile = fs.realpathSync.native(resolvedFile)
    return !isWithin(realRoot, realFile)
  } catch {
    return false
  }
}

function safeRegularFile(root, file, { maxBytes = Infinity } = {}) {
  if (typeof root !== 'string' || typeof file !== 'string' || !file.trim() || file.includes('\0')) return null
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(file)
  if (!isWithin(resolvedRoot, resolved)) return null
  try {
    const stat = fs.lstatSync(resolved)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return null
    if (hasSymlinkComponent(resolvedRoot, resolved)) return null
    return { path: resolved, size: stat.size, mtimeMs: stat.mtimeMs }
  } catch {
    return null
  }
}

function safeDirectory(root, dir) {
  if (typeof root !== 'string' || typeof dir !== 'string' || !dir.trim() || dir.includes('\0')) return null
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(dir)
  if (!isWithin(resolvedRoot, resolved)) return null
  try {
    const stat = fs.lstatSync(resolved)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null
    if (hasSymlinkComponent(resolvedRoot, resolved)) return null
    return resolved
  } catch {
    return null
  }
}

function ensureSafeDirectory(root, dir) {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(dir)
  if (!isWithin(resolvedRoot, resolved)) throw Error('目标目录超出管理范围')
  try {
    fs.mkdirSync(resolvedRoot, { recursive: true })
    const rootStat = fs.lstatSync(resolvedRoot)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw Error('管理目录不可用')
  } catch {
    throw Error('管理目录不可用')
  }
  let cursor = resolvedRoot
  for (const segment of path.relative(resolvedRoot, resolved).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment)
    try {
      const stat = fs.lstatSync(cursor)
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('目标目录无效')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw Error('目标目录无效')
      fs.mkdirSync(cursor)
    }
  }
  if (hasSymlinkComponent(resolvedRoot, resolved)) throw Error('目标目录无效')
  return resolved
}

function readJsonBounded(file, maxBytes = MAX_JSON_BYTES) {
  let stat
  try {
    stat = fs.lstatSync(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing', value: null }
    return { status: 'invalid', value: null }
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return { status: 'invalid', value: null }
  try {
    return { status: 'ok', value: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch {
    return { status: 'invalid', value: null }
  }
}

function atomicWriteJson(file, value) {
  const directory = path.dirname(file)
  fs.mkdirSync(directory, { recursive: true })
  const temp = path.join(directory, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`)
  let descriptor
  try {
    descriptor = fs.openSync(temp, 'wx', 0o600)
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    fs.fsyncSync(descriptor)
    fs.closeSync(descriptor)
    descriptor = undefined
    fs.renameSync(temp, file)
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor) } catch {}
    }
    try { fs.unlinkSync(temp) } catch {}
    throw error
  }
}

function hashFileVerified(file) {
  const stat = fs.lstatSync(file)
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_HASH_BYTES) throw Error('文件内容不可校验')
  const digest = crypto.createHash('sha256')
  const descriptor = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let read
    while ((read = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
      digest.update(buffer.subarray(0, read))
    }
  } finally {
    fs.closeSync(descriptor)
  }
  return digest.digest('hex')
}

function safeCopyName(value) {
  const name = String(value || 'file').normalize('NFC').replace(/[^A-Za-z0-9._@-]+/g, '_')
  return (name && name !== '.' && name !== '..' ? name : 'file').slice(0, 96)
}

function formatStamp(timestamp) {
  const date = new Date(timestamp)
  const part = number => String(number).padStart(2, '0')
  return `${date.getFullYear()}${part(date.getMonth() + 1)}${part(date.getDate())}-${part(date.getHours())}${part(date.getMinutes())}${part(date.getSeconds())}`
}

function sleepSync(milliseconds) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, milliseconds)
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function withHouseLock(root, fn) {
  ensureSafeDirectory(root, root)
  const lock = path.join(root, LOCK_FILE)
  const deadline = Date.now() + 4_000
  let descriptor
  while (descriptor === undefined) {
    try {
      descriptor = fs.openSync(lock, 'wx', 0o600)
      fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8')
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const stat = fs.statSync(lock)
        let ownerPid = 0
        try {
          const payload = JSON.parse(fs.readFileSync(lock, 'utf8'))
          ownerPid = Number(payload?.pid) || 0
        } catch {}
        const stale = Date.now() - stat.mtimeMs > 300_000
          || (ownerPid > 0 && !processAlive(ownerPid))
        if (stale) {
          fs.unlinkSync(lock)
          continue
        }
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue
      }
      if (Date.now() >= deadline) throw Error('屋务状态正忙，请稍后重试')
      sleepSync(5)
    }
  }
  try {
    return fn()
  } finally {
    try { fs.closeSync(descriptor) } catch {}
    try { fs.unlinkSync(lock) } catch {}
  }
}

function emptyState() {
  return {
    version: 1,
    updatedAt: 0,
    items: {},
    verdicts: {},
    operations: {},
    legacyRestored: {},
    automation: emptyAutomationState(),
  }
}

function emptyAutomationState() {
  return {
    baselineAt: 0,
    lastRunAt: 0,
    lastStatus: '',
    lastTrigger: '',
    lastQuarantined: 0,
    lastExpired: 0,
    lastMessage: '',
  }
}

function normalizeAutomationState(value) {
  if (!isRecord(value)) return emptyAutomationState()
  const status = ['completed', 'skipped', 'error', 'needs_attention'].includes(value.lastStatus)
    ? value.lastStatus
    : ''
  const trigger = ['start', 'timer', 'manual'].includes(value.lastTrigger) ? value.lastTrigger : ''
  return {
    baselineAt: finiteTimestamp(value.baselineAt),
    lastRunAt: finiteTimestamp(value.lastRunAt),
    lastStatus: status,
    lastTrigger: trigger,
    lastQuarantined: Number.isSafeInteger(value.lastQuarantined) && value.lastQuarantined >= 0
      ? value.lastQuarantined
      : 0,
    lastExpired: Number.isSafeInteger(value.lastExpired) && value.lastExpired >= 0
      ? value.lastExpired
      : 0,
    lastMessage: safeReason(value.lastMessage, 180),
  }
}

function loadState(root) {
  const file = path.join(root, STATE_FILE)
  const result = readJsonBounded(file, MAX_JSON_BYTES)
  if (result.status === 'missing') return emptyState()
  if (result.status !== 'ok' || !isRecord(result.value) || result.value.version !== 1) {
    throw Error('屋务状态文件损坏')
  }
  const raw = result.value
  return {
    version: 1,
    updatedAt: finiteTimestamp(raw.updatedAt),
    items: isRecord(raw.items) ? raw.items : {},
    verdicts: isRecord(raw.verdicts) ? raw.verdicts : {},
    operations: isRecord(raw.operations) ? raw.operations : {},
    legacyRestored: isRecord(raw.legacyRestored) ? raw.legacyRestored : {},
    automation: normalizeAutomationState(raw.automation),
  }
}

function saveState(root, state, now) {
  state.updatedAt = now
  atomicWriteJson(path.join(root, STATE_FILE), state)
}

function defaultAutomationConfig() {
  return {
    enabled: false,
    onStart: false,
    intervalMinutes: 0,
    maxItemsPerRun: DEFAULT_AUTOMATION.maxItemsPerRun,
    rules: { ...DEFAULT_AUTOMATION.rules },
    expire: false,
  }
}

function normalizeAutomationConfig(value, base = DEFAULT_AUTOMATION) {
  if (!isRecord(value)) throw Error('自动规则配置格式无效')
  for (const key of Object.keys(value)) {
    if (!AUTOMATION_KEYS.has(key)) throw Error('自动规则配置含未知字段')
  }
  const config = {
    enabled: base.enabled === true,
    onStart: base.onStart === true,
    intervalMinutes: Number.isSafeInteger(base.intervalMinutes) ? base.intervalMinutes : 0,
    maxItemsPerRun: Number.isSafeInteger(base.maxItemsPerRun) ? base.maxItemsPerRun : DEFAULT_AUTOMATION.maxItemsPerRun,
    rules: { ...(isRecord(base.rules) ? base.rules : DEFAULT_AUTOMATION.rules) },
    expire: base.expire === true,
  }
  for (const key of ['enabled', 'onStart', 'expire']) {
    if (!own(value, key)) continue
    if (typeof value[key] !== 'boolean') throw Error('自动规则开关必须为布尔值')
    config[key] = value[key]
  }
  if (own(value, 'intervalMinutes')) {
    if (!Number.isSafeInteger(value.intervalMinutes) || value.intervalMinutes < 0 || value.intervalMinutes > 1440) {
      throw Error('自动执行间隔必须为 0 到 1440 分钟')
    }
    config.intervalMinutes = value.intervalMinutes
  }
  if (own(value, 'maxItemsPerRun')) {
    if (!Number.isSafeInteger(value.maxItemsPerRun) || value.maxItemsPerRun < 1 || value.maxItemsPerRun > 100) {
      throw Error('单次自动处理数量必须为 1 到 100')
    }
    config.maxItemsPerRun = value.maxItemsPerRun
  }
  if (own(value, 'rules')) {
    if (!isRecord(value.rules)) throw Error('自动隔离规则格式无效')
    for (const key of Object.keys(value.rules)) {
      if (!AUTOMATION_RULE_KEYS.has(key)) throw Error('自动隔离规则含未知字段')
      if (typeof value.rules[key] !== 'boolean') throw Error('自动隔离规则开关必须为布尔值')
      config.rules[key] = value.rules[key]
    }
  }
  return config
}

function loadHouseConfig(root) {
  const loaded = readJsonBounded(path.join(root, CONFIG_FILE), 64 * 1024)
  if (loaded.status === 'missing') {
    return { exists: false, ok: true, config: defaultAutomationConfig(), error: '' }
  }
  if (loaded.status !== 'ok' || !isRecord(loaded.value) || loaded.value.version !== 1
    || !isRecord(loaded.value.automation)) {
    return {
      exists: true,
      ok: false,
      config: defaultAutomationConfig(),
      error: '自动规则配置损坏，已保持关闭',
    }
  }
  try {
    return {
      exists: true,
      ok: true,
      config: normalizeAutomationConfig(loaded.value.automation),
      error: '',
    }
  } catch {
    return {
      exists: true,
      ok: false,
      config: defaultAutomationConfig(),
      error: '自动规则配置无效，已保持关闭',
    }
  }
}

function saveHouseConfig(root, config) {
  const normalized = normalizeAutomationConfig(config, defaultAutomationConfig())
  atomicWriteJson(path.join(root, CONFIG_FILE), { version: 1, automation: normalized })
  return normalized
}

function resolveConfiguredPath(root, value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || CONTROL.test(value)) return null
  const trimmed = value.trim()
  if (URL_LIKE.test(trimmed)) return null
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(root, trimmed)
  return resolved.includes('\0') ? null : resolved
}

function rootManagedPath(root, file) {
  if (typeof file !== 'string' || !file) return false
  const resolved = path.resolve(file)
  if (!isWithin(root, resolved)) return false
  const relative = path.relative(root, resolved)
  const segments = relative.split(/[\\/]+/).filter(Boolean)
  if (!segments.length) return false
  const first = segments[0].toLowerCase()
  if (['trash', 'online-review', 'references', 'uploads', 'inputs', '.host'].includes(first)) return false
  if (segments.some(segment => segment.startsWith('.'))) return false
  return true
}

function forbiddenCleanupPath(root, file) {
  if (!rootManagedPath(root, file)) return true
  const resolved = path.resolve(file)
  const relative = path.relative(root, resolved)
  const segments = relative.split(/[\\/]+/).filter(Boolean)
  if (segments.some(segment => segment.startsWith('.'))) return true
  return false
}

function pathHash(file) {
  return hashText(pathKey(file))
}

function parseJsonObject(text) {
  if (typeof text !== 'string' || !text) return {}
  try {
    const value = JSON.parse(text)
    return isRecord(value) ? value : {}
  } catch {
    return {}
  }
}

function parseJsonArray(text) {
  if (typeof text !== 'string' || !text) return []
  try {
    const value = JSON.parse(text)
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

function normalizeVerdict(value) {
  if (typeof value !== 'string') return null
  const verdict = value.trim().toLowerCase()
  if (verdict === 'selected' || verdict === 'approved') return 'kept'
  if (verdict === 'reject' || verdict === 'discarded' || verdict === 'discard' || verdict === 'deleted') return 'rejected'
  if (VERDICTS.has(verdict)) return verdict
  return null
}

function normalizeMeta(value) {
  if (!isRecord(value)) return {}
  const output = {}
  const base = safeModelLabel(value.base)
  const workflow = safeModelLabel(value.workflow)
  const sampler = safeModelLabel(value.sampler)
  if (base) output.base = base
  if (workflow) output.workflow = workflow
  if (sampler) output.sampler = sampler
  if (typeof value.seed === 'number' && Number.isSafeInteger(value.seed) && value.seed >= 0) output.seed = value.seed
  else if (typeof value.seed === 'string' && /^\d{1,32}$/.test(value.seed.trim())) output.seed = value.seed.trim()
  if (typeof value.steps === 'number' && Number.isFinite(value.steps)) output.steps = value.steps
  if (typeof value.cfg === 'number' && Number.isFinite(value.cfg)) output.cfg = value.cfg
  if (Array.isArray(value.loras)) output.lorasCount = Math.min(64, value.loras.length)
  return output
}

function readGalleryDb(root) {
  const file = path.join(root, 'gallery.sqlite')
  const checked = safeRegularFile(root, file)
  if (!checked) return { items: [], aliases: new Map() }
  let db
  const aliases = new Map()
  const items = []
  try {
    db = new DatabaseSync(checked.path, { readOnly: true })
    db.exec('PRAGMA busy_timeout=1200')
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => String(row.name)))
    if (!tables.has('gallery_images') || !tables.has('gallery_aliases')) return { items: [], aliases }
    let rows = []
    try {
      rows = db.prepare(`
        SELECT i.id, i.section, i.source, i.sources, i.created_at, i.job_id, i.image_id, i.feedback, i.meta
        FROM gallery_images i
        WHERE EXISTS (SELECT 1 FROM gallery_aliases a WHERE a.image_id=i.id AND a.active=1)
        ORDER BY i.created_at DESC, i.id ASC
        LIMIT ?
      `).all(MAX_SNAPSHOT_ITEMS)
    } catch {
      rows = []
    }
    for (const row of rows) {
      const id = typeof row.id === 'string' && SHA256.test(row.id) ? row.id : ''
      if (!id) continue
      items.push({
        id,
        section: row.section === 'experiment' ? 'experiment' : 'daily',
        source: safeArchiveId(row.source) || 'legacy',
        sources: parseJsonArray(row.sources).map(safeArchiveId).filter(Boolean).slice(0, 8),
        createdAt: finiteTimestamp(Number(row.created_at)),
        jobId: safeToken(row.job_id),
        imageId: safeToken(row.image_id),
        feedback: cleanText(row.feedback, 200),
        meta: parseJsonObject(row.meta),
      })
    }
    for (const row of db.prepare('SELECT image_id, path FROM gallery_aliases WHERE active=1').all()) {
      const id = typeof row.image_id === 'string' && SHA256.test(row.image_id) ? row.image_id : ''
      const filePath = resolveConfiguredPath(root, row.path)
      if (!id || !filePath) continue
      let set = aliases.get(id)
      if (!set) {
        set = new Set()
        aliases.set(id, set)
      }
      set.add(filePath)
    }
  } catch {
    return { items: [], aliases }
  } finally {
    try { db?.close() } catch {}
  }
  return { items, aliases }
}

async function loadGalleryRows(root, studio) {
  const db = readGalleryDb(root)
  const aliases = new Map([...db.aliases.entries()].map(([id, set]) => [id, [...set]]))
  const items = []
  const seen = new Set()
  const gallery = studio?.gallery
  if (gallery && typeof gallery.list === 'function') {
    for (const section of ['daily', 'experiment']) {
      let offset = 0
      for (let page = 0; page < 80 && items.length < MAX_SNAPSHOT_ITEMS; page += 1) {
        let result
        try {
          result = await Promise.resolve(gallery.list({ section, q: '', offset, limit: 60 }))
        } catch {
          break
        }
        const pageItems = Array.isArray(result?.items) ? result.items : []
        let added = 0
        for (const raw of pageItems) {
          if (!isRecord(raw) || typeof raw.id !== 'string' || !SHA256.test(raw.id) || seen.has(raw.id)) continue
          seen.add(raw.id)
          items.push({
            id: raw.id,
            section: raw.section === 'experiment' ? 'experiment' : section,
            source: safeArchiveId(raw.source) || 'legacy',
            sources: Array.isArray(raw.sources) ? raw.sources.map(safeArchiveId).filter(Boolean).slice(0, 8) : [],
            createdAt: finiteTimestamp(raw.createdAt),
            jobId: safeToken(raw.jobId),
            imageId: safeToken(raw.imageId),
            feedback: cleanText(raw.feedback, 200),
            meta: normalizeMeta(raw.meta),
            manualVerdict: normalizeVerdict(raw.manualVerdict),
          })
          added += 1
        }
        const total = Number.isSafeInteger(result?.total) && result.total >= 0 ? result.total : items.length
        offset += pageItems.length
        if (!pageItems.length || added === 0 || offset >= total) break
      }
    }
  }
  if (!items.length) {
    for (const raw of db.items) {
      if (!seen.has(raw.id)) {
        seen.add(raw.id)
        items.push({ ...raw, meta: normalizeMeta(raw.meta), manualVerdict: null })
      }
    }
  }
  const ids = items.map(item => item.id).filter(id => SHA256.test(id))
  const manual = {}
  if (ids.length) {
    try {
      Object.assign(manual, galleryVerdicts(root, ids))
    } catch {}
    if (gallery && typeof gallery.verdicts === 'function') {
      try {
        const values = await Promise.resolve(gallery.verdicts(ids))
        if (isRecord(values)) Object.assign(manual, values)
      } catch {}
    }
  }
  for (const item of items) {
    item.manualVerdict = normalizeVerdict(manual[item.id]) || item.manualVerdict || null
  }
  return { items, aliases }
}

function parseDependencyRecord(root, artifact, artifactPath) {
  const parentIds = new Set()
  const parentShas = new Set()
  const depPaths = new Set()
  const inputs = []
  const nodeTypes = new Set()
  let recipe = null
  if (artifactPath) {
    const checked = safeRegularFile(root, artifactPath, { maxBytes: 16 * 1024 * 1024 })
    if (checked && /\.(?:png|jpe?g|webp)$/i.test(checked.path)) {
      try {
        recipe = inspectImageFile(checked.path)?.recipe || null
      } catch {}
    }
  }
  const addParent = value => {
    if (typeof value !== 'string') return
    const token = value.trim()
    if (SHA256.test(token.toLowerCase())) parentShas.add(token.toLowerCase())
    else if (token.includes('/') || token.includes('\\')) {
      const resolved = resolveConfiguredPath(root, token)
      if (resolved) depPaths.add(pathKey(resolved))
    } else {
      const safe = safeToken(token)
      if (safe) parentIds.add(safe)
    }
  }
  const addInput = item => {
    if (inputs.length >= 200) return
    if (typeof item === 'string') {
      addParent(item)
      return
    }
    if (!isRecord(item)) return
    const role = cleanText(item.role || item.kind || 'attachment', 40) || 'attachment'
    const rawPath = item.original_path || item.resolved_path || item.cached_path || item.path || ''
    const resolved = resolveConfiguredPath(root, rawPath)
    if (resolved) depPaths.add(pathKey(resolved))
    const digest = typeof item.sha256 === 'string' && SHA256.test(item.sha256.toLowerCase()) ? item.sha256.toLowerCase() : ''
    if (digest) parentShas.add(digest)
    const name = safeModelLabel(item.name || (resolved ? path.basename(resolved) : ''), 100)
    inputs.push({ role, name, sha256: digest || null })
  }
  for (const container of [artifact.input_dependencies, artifact.dependencies, artifact.depends_on, recipe?.input_dependencies]) {
    if (Array.isArray(container)) {
      for (const item of container.slice(0, 200)) addInput(item)
    }
  }
  for (const lineage of [artifact.lineage, recipe?.lineage]) {
    if (!isRecord(lineage)) continue
    addParent(lineage.parent_image_id)
    addParent(lineage.parent_image_sha256)
  }
  addParent(artifact.parent_image_id)
  addParent(artifact.parent_image_sha256)
  const graph = recipe?.workflow?.api_graph
  if (isRecord(graph)) {
    for (const node of Object.values(graph).slice(0, 500)) {
      const value = typeof node?.class_type === 'string' ? node.class_type : ''
      const safe = value.replace(/[^A-Za-z0-9_.:@-]+/g, '').slice(0, 80)
      if (safe) nodeTypes.add(safe)
      if (nodeTypes.size >= 64) break
    }
  }
  return {
    parentIds: [...parentIds],
    parentShas: [...parentShas],
    depPaths: [...depPaths],
    inputs,
    nodeTypes: [...nodeTypes],
  }
}

function loadSopBatches(root) {
  const batchesDir = path.join(root, 'docs', '生图SOP', 'batches')
  const safeDir = safeDirectory(root, batchesDir)
  if (!safeDir) return { batches: [], artifacts: [], legacyQuarantined: [] }
  let names = []
  try {
    names = fs.readdirSync(safeDir).filter(name => name.endsWith('.json')).sort().slice(0, MAX_BATCH_FILES)
  } catch {
    return { batches: [], artifacts: [], legacyQuarantined: [] }
  }
  const batches = []
  const artifacts = []
  const legacyQuarantined = []
  for (const name of names) {
    const loaded = readJsonBounded(path.join(safeDir, name), MAX_JSON_BYTES)
    if (loaded.status !== 'ok' || !isRecord(loaded.value)) continue
    const manifest = loaded.value
    const batchId = safeToken(manifest.batch_id || name.replace(/\.json$/i, ''), 128)
    if (!batchId) continue
    const status = manifest.status === 'closed' ? 'closed' : 'open'
    const project = safeToken(manifest.project_slug, 128) || '未分类项目'
    const trackMode = safeToken(manifest.track_mode, 64)
    const createdAt = finiteTimestamp(manifest.created_at)
    const batch = {
      batchId,
      status,
      project,
      trackMode,
      createdAt,
      closedAt: finiteTimestamp(manifest.closed_at),
      artifacts: [],
    }
    const artifactsByIndex = new Map()
    for (const raw of Array.isArray(manifest.artifacts) ? manifest.artifacts.slice(0, 500) : []) {
      if (!isRecord(raw)) continue
      const index = raw.index === undefined || raw.index === null ? '' : String(raw.index).slice(0, 16)
      const imageId = safeToken(raw.image_id, 180) || `artifact-${hashText(`${batchId}:${index}`).slice(0, 10)}`
      const resolvedPath = resolveConfiguredPath(root, raw.path)
      const checked = resolvedPath ? safeRegularFile(root, resolvedPath, { maxBytes: 32 * 1024 * 1024 }) : null
      let sha = typeof raw.image_sha256 === 'string' && SHA256.test(raw.image_sha256.toLowerCase())
        ? raw.image_sha256.toLowerCase()
        : ''
      if (!sha && checked) {
        try { sha = hashFileVerified(checked.path) } catch {}
      }
      const roles = Array.isArray(raw.roles)
        ? [...new Set(raw.roles.map(value => safeToken(value, 40)).filter(Boolean))].slice(0, 16)
        : []
      const finalState = safeToken(raw.final_state, 32)
      const verdict = normalizeVerdict(raw.verdict) || (raw.verdict === 'evidence' ? 'evidence' : null)
      const section = manifest.section === 'experiment' || raw.section === 'experiment'
        || trackMode === 'experiment'
        || EXPERIMENT_HINT.test(`${project} ${resolvedPath || ''}`)
        ? 'experiment'
        : 'daily'
      const dependency = parseDependencyRecord(root, raw, resolvedPath)
      const artifact = {
        batchId,
        batchStatus: status,
        project,
        trackMode,
        index,
        imageId,
        path: resolvedPath,
        managed: Boolean(resolvedPath && isWithin(root, resolvedPath)),
        sha256: sha || null,
        bytes: Number.isFinite(Number(raw.bytes)) && Number(raw.bytes) >= 0
          ? Math.trunc(Number(raw.bytes))
          : checked?.size || 0,
        roles,
        finalState,
        verdict,
        disposition: safeToken(raw.disposition, 32),
        section,
        dependency,
      }
      artifacts.push(artifact)
      batch.artifacts.push(artifact)
      if (index) artifactsByIndex.set(index, artifact)
    }
    batches.push(batch)
    const cleanup = isRecord(manifest.cleanup) ? manifest.cleanup : null
    if (cleanup && Array.isArray(cleanup.quarantined)) {
      const cleanupAt = finiteTimestamp(cleanup.at || manifest.closed_at)
      for (const entry of cleanup.quarantined.slice(0, 500)) {
        if (!isRecord(entry)) continue
        const index = entry.index === undefined || entry.index === null ? '' : String(entry.index).slice(0, 16)
        const matched = artifactsByIndex.get(index) || null
        const from = resolveConfiguredPath(root, entry.from)
        const to = resolveConfiguredPath(root, entry.to)
        if (!from || !to) continue
        const entrySha = typeof entry.image_sha256 === 'string'
          ? entry.image_sha256.trim().toLowerCase()
          : ''
        legacyQuarantined.push({
          uid: `legacy:${batchId}:${index || hashText(to).slice(0, 8)}`,
          batchId,
          imageId: safeToken(entry.image_id, 180) || matched?.imageId || null,
          index,
          from,
          to,
          sha256: SHA256.test(entrySha) ? entrySha : matched?.sha256 || null,
          bytes: Number.isFinite(Number(entry.bytes)) && Number(entry.bytes) >= 0
            ? Math.trunc(Number(entry.bytes))
            : 0,
          createdAt: cleanupAt,
        })
      }
    }
  }
  return { batches, artifacts, legacyQuarantined }
}

function loadOnlineReviews(root) {
  const dir = safeDirectory(root, path.join(root, 'online-review'))
  const result = {
    byId: new Map(),
    bySha: new Map(),
    pendingBySha: new Map(),
    invalidBySha: new Map(),
    invalidById: new Map(),
  }
  if (!dir) return result
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).slice(0, 4_000)
  } catch {
    return result
  }
  const requests = new Map()
  const requestFiles = entries.filter(entry => entry.isFile() && !entry.isSymbolicLink()
    && /^[A-Za-z0-9_-]{1,128}\.request\.json$/.test(entry.name))
  for (const entry of requestFiles) {
    const id = entry.name.replace(/\.request\.json$/i, '')
    const loaded = readJsonBounded(path.join(dir, entry.name), MAX_REQUEST_BYTES)
    if (loaded.status !== 'ok' || !isRecord(loaded.value)) continue
    const request = loaded.value
    const digest = typeof request.sha256 === 'string' ? request.sha256.toLowerCase() : ''
    if (request.id !== id || !SHA256.test(digest)) continue
    requests.set(id, { id, sha256: digest })
    if (!result.pendingBySha.has(digest)) {
      result.pendingBySha.set(digest, {
        status: 'pending',
        source: 'online-review',
        queueId: id,
        sha256: digest,
      })
    }
  }
  const responseFiles = entries.filter(entry => entry.isFile() && !entry.isSymbolicLink()
    && /^[A-Za-z0-9_-]{1,128}\.response\.json$/.test(entry.name))
  for (const entry of responseFiles) {
    const id = entry.name.replace(/\.response\.json$/i, '')
    const request = requests.get(id)
    const loaded = readJsonBounded(path.join(dir, entry.name), MAX_RECEIPT_BYTES)
    if (!request || loaded.status !== 'ok') {
      if (request) {
        const invalid = { status: 'invalid', source: 'online-review', queueId: id }
        result.invalidBySha.set(request.sha256, invalid)
        result.invalidById.set(id, invalid)
      }
      continue
    }
    try {
      const receipt = validateReceipt(loaded.value, request)
      const scored = {
        status: 'scored',
        source: 'online-review',
        queueId: id,
        score: receipt.score,
        hardPass: receipt.hardPass,
        exposure: receipt.exposure,
        reason: safeReason(receipt.reason, 200),
        sha256: request.sha256,
      }
      result.byId.set(id, scored)
      result.bySha.set(request.sha256, scored)
      result.pendingBySha.delete(request.sha256)
      result.invalidBySha.delete(request.sha256)
    } catch {
      const invalid = { status: 'invalid', source: 'online-review', queueId: id }
      result.invalidBySha.set(request.sha256, invalid)
      result.invalidById.set(id, invalid)
    }
  }
  return result
}

function loadDaily(root) {
  const file = path.join(root, 'studio-daily-state.json')
  const loaded = readJsonBounded(file, 32 * 1024 * 1024)
  const result = {
    tasks: [],
    roundsByImage: new Map(),
    roundsByReviewId: new Map(),
    bestImageIds: new Set(),
    activeImageIds: new Set(),
    experienceCount: 0,
  }
  const experience = readJsonBounded(path.join(root, 'studio-daily-experience.json'), MAX_JSON_BYTES)
  if (experience.status === 'ok' && Array.isArray(experience.value)) result.experienceCount = experience.value.length
  if (loaded.status !== 'ok' || !isRecord(loaded.value) || loaded.value.version !== 1 || !isRecord(loaded.value.tasks)) {
    return result
  }
  for (const rawTask of Object.values(loaded.value.tasks).slice(0, 1_000)) {
    if (!isRecord(rawTask)) continue
    const taskId = safeToken(rawTask.taskId, 180)
    if (!taskId) continue
    const status = safeToken(rawTask.status, 32) || 'unknown'
    const task = {
      taskId,
      status,
      reason: safeToken(rawTask.reason, 80),
      projectId: safeToken(rawTask.projectId, 128) || '未命名项目',
      workflowId: safeToken(rawTask.workflowId, 128),
      topic: safeToken(rawTask.topic, 64),
      autoOptimize: rawTask.autoOptimize === true,
      maxImages: Number.isSafeInteger(rawTask.maxImages) ? rawTask.maxImages : 0,
      imagesUsed: Number.isSafeInteger(rawTask.imagesUsed) ? rawTask.imagesUsed : 0,
      updatedAt: finiteTimestamp(rawTask.updatedAt),
      rounds: [],
      bestImageId: safeToken(rawTask.best?.imageId, 180) || '',
    }
    if (task.bestImageId) result.bestImageIds.add(task.bestImageId)
    for (const rawRound of Array.isArray(rawTask.rounds) ? rawTask.rounds.slice(0, 20) : []) {
      if (!isRecord(rawRound)) continue
      const imageId = safeToken(rawRound.imageId, 180)
      const round = {
        taskId,
        index: Number.isSafeInteger(rawRound.index) ? rawRound.index : task.rounds.length,
        imageId,
        jobId: safeToken(rawRound.jobId, 180),
        reviewId: safeToken(rawRound.reviewId, 128),
        reviewStatus: safeToken(rawRound.reviewStatus, 32) || 'none',
        score: finiteScore(rawRound.score),
        hardPass: typeof rawRound.hardPass === 'boolean' ? rawRound.hardPass : null,
        exposure: ['dark', 'balanced', 'bright'].includes(rawRound.exposure) ? rawRound.exposure : null,
        reason: safeReason(rawRound.reason, 200),
        seed: Number.isSafeInteger(rawRound.seed) ? rawRound.seed : null,
        createdAt: finiteTimestamp(rawRound.createdAt),
        finishedAt: finiteTimestamp(rawRound.finishedAt),
      }
      task.rounds.push(round)
      if (round.imageId) {
        let list = result.roundsByImage.get(round.imageId)
        if (!list) {
          list = []
          result.roundsByImage.set(round.imageId, list)
        }
        list.push(round)
        if (status === 'pending') result.activeImageIds.add(round.imageId)
      }
      if (round.reviewId) result.roundsByReviewId.set(round.reviewId, round)
    }
    result.tasks.push(task)
  }
  return result
}

function loadP7(root) {
  const dir = safeDirectory(root, path.join(root, 'p7-reports'))
  const result = {
    reports: [],
    reviewByArtifact: new Map(),
    pendingByArtifact: new Map(),
    bestArtifactIds: new Set(),
    artifactIds: new Set(),
    experienceCount: 0,
  }
  const experience = readJsonBounded(path.join(root, 'p7-experience.json'), MAX_JSON_BYTES)
  if (experience.status === 'ok' && Array.isArray(experience.value)) result.experienceCount = experience.value.length
  if (!dir) return result
  let allNames = []
  try {
    allNames = fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort()
  } catch {
    return result
  }
  const names = allNames.filter(name => !name.endsWith('.pending.json')).slice(0, MAX_REPORT_FILES)
  for (const name of names) {
    const loaded = readJsonBounded(path.join(dir, name), MAX_JSON_BYTES)
    if (loaded.status !== 'ok' || !isRecord(loaded.value)) continue
    const raw = loaded.value
    const id = safeToken(raw.id, 128) || safeArchiveId(name.replace(/\.json$/i, ''))
    const project = safeToken(raw.project, 128) || '未命名实验'
    const workflow = safeToken(raw.workflow, 128)
    const status = safeToken(raw.state?.status, 32) || 'unknown'
    const rounds = []
    const addRound = (row, late = false) => {
      if (!isRecord(row)) return null
      const artifactId = safeToken(row.artifactId, 180)
        || `redacted-${hashText(String(row.artifactId || '')).slice(0, 12)}`
      const visual = isRecord(row.visual) ? row.visual : {}
      const score = finiteScore(row.score ?? visual.score)
      const hardPass = typeof row.hardPass === 'boolean'
        ? row.hardPass
        : typeof visual.hardPass === 'boolean'
          ? visual.hardPass
          : null
      const exposure = ['dark', 'balanced', 'bright'].includes(row.exposure || visual.exposure)
        ? (row.exposure || visual.exposure)
        : null
      const entry = {
        artifactId,
        strength: typeof row.strength === 'number' && Number.isFinite(row.strength) ? row.strength : null,
        queueId: safeToken(row.visual?.id || row.queueId, 128),
        score,
        hardPass,
        exposure,
        reason: safeReason(row.visual?.reason || row.reason, 200),
        late,
      }
      if (entry.artifactId) result.artifactIds.add(entry.artifactId)
      if (score !== null && hardPass !== null) {
        const review = {
          status: 'scored',
          source: late ? 'p7-late' : 'p7',
          queueId: entry.queueId,
          score,
          hardPass,
          exposure: exposure || 'balanced',
          reason: entry.reason,
        }
        const previous = result.reviewByArtifact.get(entry.artifactId)
        if (!previous || late || (hardPass && (!previous.hardPass || score > previous.score))) {
          result.reviewByArtifact.set(entry.artifactId, review)
        }
      }
      return entry
    }
    for (const row of Array.isArray(raw.rounds) ? raw.rounds.slice(0, 20) : []) {
      const entry = addRound(row, false)
      if (entry) rounds.push(entry)
    }
    for (const row of Array.isArray(raw.lateReviews) ? raw.lateReviews.slice(0, 20) : []) {
      addRound(row, true)
    }
    for (const row of Array.isArray(raw.pending) ? raw.pending.slice(0, 20) : []) {
      if (!isRecord(row)) continue
      const artifactId = safeToken(row.artifactId, 180)
      if (!artifactId) continue
      if (!result.reviewByArtifact.has(artifactId)) {
        result.pendingByArtifact.set(artifactId, {
          status: 'pending',
          source: 'p7',
          queueId: safeToken(row.queueId, 128),
        })
      }
      result.artifactIds.add(artifactId)
    }
    const bestArtifactId = safeToken(raw.state?.best?.artifactId, 180)
      || rounds.filter(row => row.hardPass === true && row.score !== null)
        .sort((left, right) => right.score - left.score)[0]?.artifactId
      || ''
    if (bestArtifactId) result.bestArtifactIds.add(bestArtifactId)
    const controlArtifactId = rounds.find(row => row.artifactId !== bestArtifactId)?.artifactId
      || rounds[0]?.artifactId
      || ''
    const pendingArtifactIds = Array.isArray(raw.pending)
      ? raw.pending.map(row => isRecord(row) ? safeToken(row.artifactId, 180) : '').filter(Boolean)
      : []
    result.reports.push({
      id: id || `report-${hashText(name).slice(0, 10)}`,
      project,
      workflow,
      status,
      bestArtifactId,
      controlArtifactId,
      artifactIds: [...new Set([
        ...rounds.map(row => row.artifactId),
        ...(bestArtifactId ? [bestArtifactId] : []),
        ...pendingArtifactIds,
      ])],
      rounds,
    })
  }
  const pendingNames = allNames.filter(name => name.endsWith('.pending.json')).slice(0, MAX_REPORT_FILES)
  for (const name of pendingNames) {
    const loaded = readJsonBounded(path.join(dir, name), MAX_JSON_BYTES)
    if (loaded.status !== 'ok' || !isRecord(loaded.value) || loaded.value.version !== 1
      || !Array.isArray(loaded.value.entries)) continue
    const experimentId = safeToken(loaded.value.experimentId, 128)
      || safeArchiveId(name.replace(/\.pending\.json$/i, ''))
    if (!experimentId) continue
    const pendingArtifactIds = []
    for (const entry of loaded.value.entries.slice(0, 1_000)) {
      if (!isRecord(entry)) continue
      const artifactId = safeToken(entry.artifactId, 180)
      if (!artifactId) continue
      pendingArtifactIds.push(artifactId)
      result.artifactIds.add(artifactId)
      if (!result.reviewByArtifact.has(artifactId)) {
        result.pendingByArtifact.set(artifactId, {
          status: 'pending',
          source: 'p7',
          queueId: safeToken(entry.queueId, 128),
        })
      }
    }
    const report = result.reports.find(item => item.id === experimentId)
    if (report) report.artifactIds = [...new Set([...report.artifactIds, ...pendingArtifactIds])]
  }
  return result
}

async function loadJobs(root, studio) {
  const jobs = []
  const seen = new Set()
  const addJob = raw => {
    if (!isRecord(raw)) return
    const id = safeToken(raw.id, 180)
    if (!id || seen.has(id)) return
    seen.add(id)
    const images = Array.isArray(raw.images)
      ? raw.images.map(image => isRecord(image) ? safeToken(image.image_id, 180) : '').filter(Boolean)
      : []
    const endValue = raw.end === null || raw.end === undefined || raw.end === '' ? NaN : Number(raw.end)
    const ended = Number.isFinite(endValue) && endValue > 0
    jobs.push({
      id,
      active: !ended,
      ended,
      images,
    })
  }
  if (studio && typeof studio.state === 'function') {
    try {
      const state = await Promise.resolve(studio.state())
      const list = Array.isArray(state) ? state : Array.isArray(state?.jobs) ? state.jobs : []
      for (const job of list) addJob(job)
    } catch {}
  }
  if (!jobs.length) {
    const loaded = readJsonBounded(path.join(root, 'jobs.json'), MAX_JOBS_BYTES)
    if (loaded.status === 'ok') {
      const list = Array.isArray(loaded.value)
        ? loaded.value
        : Array.isArray(loaded.value?.jobs)
          ? loaded.value.jobs
          : []
      for (const job of list.slice(-2_000)) addJob(job)
    }
  }
  const byId = new Map()
  const activeJobIds = new Set()
  const endedJobIds = new Set()
  const imageToJobId = new Map()
  for (const job of jobs) {
    byId.set(job.id, job)
    if (job.active) activeJobIds.add(job.id)
    else endedJobIds.add(job.id)
    for (const imageId of job.images) {
      if (!imageToJobId.has(imageId)) imageToJobId.set(imageId, job.id)
    }
  }
  return { byId, activeJobIds, endedJobIds, imageToJobId }
}

function scanManagedTemps(root, jobs) {
  const temps = []
  const renders = safeDirectory(root, path.join(root, 'renders'))
  if (renders) {
    for (const jobId of [...jobs.endedJobIds].slice(0, 2_000)) {
      if (jobs.activeJobIds.has(jobId)) continue
      const jobDir = safeDirectory(renders, path.join(renders, jobId))
      if (!jobDir) continue
      let entries = []
      try {
        entries = fs.readdirSync(jobDir, { withFileTypes: true }).slice(0, 2_000)
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink() || !TEMP_NAME.test(entry.name)) continue
        const file = path.join(jobDir, entry.name)
        const checked = safeRegularFile(root, file)
        if (!checked || forbiddenCleanupPath(root, file)) continue
        let digest
        try { digest = hashFileVerified(checked.path) } catch { continue }
        temps.push({
          path: checked.path,
          sha256: digest,
          bytes: checked.size,
          createdAt: Math.trunc(checked.mtimeMs),
          jobId,
        })
      }
    }
  }
  const houseTemp = safeDirectory(root, path.join(root, 'house-temp'))
  if (houseTemp) {
    let entries = []
    try {
      entries = fs.readdirSync(houseTemp, { withFileTypes: true }).slice(0, 2_000)
    } catch {}
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue
      const file = path.join(houseTemp, entry.name)
      const checked = safeRegularFile(root, file)
      if (!checked || forbiddenCleanupPath(root, file)) continue
      let digest
      try { digest = hashFileVerified(checked.path) } catch { continue }
      temps.push({
        path: checked.path,
        sha256: digest,
        bytes: checked.size,
        createdAt: Math.trunc(checked.mtimeMs),
        jobId: null,
      })
    }
  }
  return temps
}

function inferSection(raw, rootPath) {
  if (raw.section === 'experiment') return 'experiment'
  return EXPERIMENT_HINT.test(`${raw.source || ''} ${raw.project || ''} ${rootPath || ''}`) ? 'experiment' : 'daily'
}

async function buildSnapshot(root, studio, now) {
  const gallery = await loadGalleryRows(root, studio)
  const sop = loadSopBatches(root)
  const online = loadOnlineReviews(root)
  const daily = loadDaily(root)
  const p7 = loadP7(root)
  const jobs = await loadJobs(root, studio)
  const temps = scanManagedTemps(root, jobs)
  const records = []
  const bySha = new Map()
  const byPath = new Map()
  const byImageId = new Map()

  const addImageId = (record, imageId) => {
    const safe = safeToken(imageId, 180)
    if (!safe) return
    record.imageIds.add(safe)
    let list = byImageId.get(safe)
    if (!list) {
      list = []
      byImageId.set(safe, list)
    }
    if (!list.includes(record)) list.push(record)
  }
  const addPath = (record, file) => {
    if (!file) return
    const resolved = path.resolve(file)
    if (!record.paths.some(existing => pathKey(existing) === pathKey(resolved))) record.paths.push(resolved)
    if (!byPath.has(pathKey(resolved))) byPath.set(pathKey(resolved), record)
  }
  const createRecord = (uid, sha, section, source) => {
    const record = {
      uid,
      galleryId: null,
      sha256: sha || null,
      section,
      source: source || 'legacy',
      sources: [],
      createdAt: 0,
      jobId: '',
      imageId: '',
      imageIds: new Set(),
      paths: [],
      meta: {},
      manualVerdict: null,
      sopVerdicts: new Set(),
      sops: [],
      roles: new Set(),
      finalState: '',
      dependency: { parentIds: [], parentShas: [], depPaths: [], inputs: [], nodeTypes: [] },
      review: null,
      p7Review: null,
      p7Pending: null,
      dailyPending: false,
      invalidReview: false,
      best: false,
      representative: false,
      control: false,
      experimentGroupId: '',
      temp: false,
      tempJobId: null,
      gallery: false,
      externalFlag: false,
      protections: new Set(),
      categories: new Set(),
      verdict: null,
      owned: false,
    }
    records.push(record)
    if (sha) {
      const existing = bySha.get(sha)
      if (!existing) bySha.set(sha, record)
      else record.sameShaRecord = existing
    }
    return record
  }

  for (const item of gallery.items) {
    let record = bySha.get(item.id)
    if (!record) record = createRecord(item.id, item.id, inferSection(item, ''), item.source)
    record.gallery = true
    record.galleryId = item.id
    record.section = item.section === 'experiment' ? 'experiment' : record.section
    record.source = item.source || record.source
    record.sources = [...new Set([record.source, ...(item.sources || [])])].slice(0, 8)
    record.createdAt = Math.max(record.createdAt, finiteTimestamp(item.createdAt))
    record.jobId = record.jobId || item.jobId || ''
    if (item.imageId) {
      record.imageId = record.imageId || item.imageId
      addImageId(record, item.imageId)
    }
    record.meta = { ...record.meta, ...normalizeMeta(item.meta) }
    if (item.manualVerdict) record.manualVerdict = item.manualVerdict
    for (const alias of gallery.aliases.get(item.id) || []) addPath(record, alias)
  }

  for (const artifact of sop.artifacts) {
    let record = artifact.sha256 ? bySha.get(artifact.sha256) : null
    if (!record) {
      const uid = artifact.sha256 || `art:${artifact.batchId}:${hashText(`${artifact.index}:${artifact.imageId}`).slice(0, 10)}`
      record = createRecord(uid, artifact.sha256, artifact.section, 'sop')
    }
    record.sops.push(artifact)
    if (artifact.section === 'experiment') record.section = 'experiment'
    if (artifact.managed && artifact.path) addPath(record, artifact.path)
    if (!record.imageId) record.imageId = artifact.imageId
    addImageId(record, artifact.imageId)
    for (const role of artifact.roles) record.roles.add(role)
    if (artifact.finalState) record.finalState = artifact.finalState
    if (artifact.verdict) record.sopVerdicts.add(artifact.verdict)
    const previous = record.dependency
    record.dependency = {
      parentIds: [...new Set([...previous.parentIds, ...artifact.dependency.parentIds])],
      parentShas: [...new Set([...previous.parentShas, ...artifact.dependency.parentShas])],
      depPaths: [...new Set([...previous.depPaths, ...artifact.dependency.depPaths])],
      inputs: [...previous.inputs, ...artifact.dependency.inputs].slice(0, 200),
      nodeTypes: [...new Set([...previous.nodeTypes, ...artifact.dependency.nodeTypes])].slice(0, 64),
    }
    record.createdAt = Math.max(record.createdAt, artifact.createdAt || 0)
  }

  for (const report of p7.reports) {
    for (const artifactId of report.artifactIds) {
      let matched = byImageId.get(artifactId)?.[0] || null
      if (!matched) {
        const uid = `p7:${hashText(`${report.id}:${artifactId}`).slice(0, 16)}`
        matched = createRecord(uid, null, 'experiment', 'experiment')
        matched.imageId = artifactId
        addImageId(matched, artifactId)
      }
      matched.section = 'experiment'
      addImageId(matched, artifactId)
      if (p7.bestArtifactIds.has(artifactId)) matched.best = true
    }
  }

  for (const temp of temps) {
    if (byPath.has(pathKey(temp.path))) continue
    const uid = `temp:${temp.sha256.slice(0, 16)}:${pathHash(temp.path).slice(0, 8)}`
    const record = createRecord(uid, temp.sha256, 'daily', 'temp')
    record.temp = true
    record.tempJobId = temp.jobId
    record.createdAt = temp.createdAt
    record.jobId = temp.jobId || ''
    addPath(record, temp.path)
  }

  const verdictFor = record => {
    for (const key of [record.sha256, record.uid, record.galleryId].filter(Boolean)) {
      const stored = state.verdicts[key]
      const value = isRecord(stored) ? normalizeVerdict(stored.verdict) : normalizeVerdict(stored)
      if (value) return value
    }
    if (record.manualVerdict) return record.manualVerdict
    if (record.sopVerdicts.has('adopted')) return 'adopted'
    if (record.sopVerdicts.has('kept')) return 'kept'
    if (record.sopVerdicts.has('rejected')) return 'rejected'
    return null
  }

  const state = loadState(root)
  for (const record of records) {
    record.verdict = verdictFor(record)
    for (const imageId of record.imageIds) {
      const rounds = daily.roundsByImage.get(imageId) || []
      for (const round of rounds) {
        const receipt = round.reviewId ? online.byId.get(round.reviewId) : null
        if (receipt) {
          record.review = { ...receipt }
          continue
        }
        if (round.reviewId && online.invalidById.has(round.reviewId)) {
          record.invalidReview = true
          continue
        }
        if (round.reviewStatus === 'scored' && round.score !== null && round.hardPass !== null) {
          record.review = {
            status: 'scored',
            source: 'daily',
            score: round.score,
            hardPass: round.hardPass,
            exposure: round.exposure || 'balanced',
            reason: round.reason || '',
            queueId: round.reviewId || '',
          }
        } else if (['pending', 'timeout', 'error', 'duplicate'].includes(round.reviewStatus)) {
          record.dailyPending = true
        } else if (round.reviewStatus !== 'none') {
          record.invalidReview = true
        }
      }
      const p7Review = p7.reviewByArtifact.get(imageId)
      if (p7Review) record.p7Review = { ...p7Review }
      const p7Pending = p7.pendingByArtifact.get(imageId)
      if (p7Pending) record.p7Pending = { ...p7Pending }
    }
    if (!record.review && record.sha256) {
      const receipt = online.bySha.get(record.sha256)
      if (receipt) record.review = { ...receipt }
      else if (online.invalidBySha.has(record.sha256)) record.invalidReview = true
    }
    if (!record.review && record.p7Review) record.review = { ...record.p7Review }
    if (!record.review) {
      if (record.p7Pending) record.review = { ...record.p7Pending }
      else if (record.dailyPending) {
        record.review = { status: 'pending', source: 'daily', score: null, hardPass: null, reason: '等待在线评价回执' }
      } else if (record.invalidReview) {
        record.review = { status: 'invalid', source: 'online-review', score: null, hardPass: null, reason: '评审回执无效，保留待评' }
      } else if (record.sha256 && online.pendingBySha.has(record.sha256)) {
        record.review = { ...online.pendingBySha.get(record.sha256) }
      } else {
        record.review = { status: 'missing', source: 'none', score: null, hardPass: null, reason: '尚无在线评价' }
      }
    }
    if (!record.review.hardPass && record.review.status === 'scored') {
      record.categories.add('machine_rejected')
    } else if (record.review.hardPass === true && record.review.status === 'scored') {
      record.categories.add('machine_selected')
    } else if (['pending', 'missing', 'invalid'].includes(record.review.status)) {
      record.categories.add('pending_review')
    }
    if (record.finalState === 'final' || record.roles.has('final')) record.categories.add('final')
    if (record.finalState === 'evidence' || record.roles.has('evidence')) record.categories.add('evidence')
    if (record.roles.has('temp')) record.temp = true
    if (record.section === 'experiment') {
      record.categories.add('experiment')
    } else if (record.sops.length || record.gallery) {
      record.categories.add('process')
    }
    if (record.temp) {
      record.categories.add('temporary')
      record.source = 'temp'
    }
  }

  const referencedIds = new Set()
  const referencedShas = new Set()
  const referencedPaths = new Set()
  for (const record of records) {
    for (const id of record.dependency.parentIds) referencedIds.add(id)
    for (const sha of record.dependency.parentShas) referencedShas.add(sha)
    for (const file of record.dependency.depPaths) referencedPaths.add(file)
  }
  for (const record of records) {
    if (record.sha256 && referencedShas.has(record.sha256)) record.referenced = true
    if ([...record.imageIds].some(id => referencedIds.has(id))) record.referenced = true
    if (record.paths.some(file => referencedPaths.has(pathKey(file)))) record.referenced = true
  }

  for (const imageId of daily.bestImageIds) {
    for (const record of byImageId.get(imageId) || []) record.best = true
  }

  const experimentGroups = []
  const grouped = new Set()
  const addExperimentGroup = (id, title, project, status, groupRecords, representativeId, controlId) => {
    const unique = [...new Set(groupRecords.filter(Boolean))]
    if (!unique.length) return null
    let representative = unique.find(record => [...record.imageIds].includes(representativeId)) || null
    if (!representative) {
      representative = unique.filter(record => record.review?.status === 'scored' && record.review.hardPass === true)
        .sort((left, right) => (right.review.score ?? -1) - (left.review.score ?? -1))[0] || null
    }
    let control = unique.find(record => [...record.imageIds].includes(controlId) && record !== representative) || null
    if (!control) {
      control = unique.find(record => record !== representative
        && (record.roles.has('control') || record.roles.has('baseline') || record.sops.some(art => art.roles.includes('control'))))
        || unique.find(record => record !== representative)
        || null
    }
    for (const record of unique) {
      record.section = 'experiment'
      record.categories.add('experiment')
      record.experimentGroupId = record.experimentGroupId || id
      if (record === representative) {
        record.representative = true
        record.protections.add('experiment_keep')
      }
      if (record === control) {
        record.control = true
        record.protections.add('experiment_keep')
      }
      grouped.add(record)
    }
    const group = {
      id,
      title,
      project,
      status,
      representativeUid: representative?.uid || null,
      controlUid: control?.uid || null,
      records: unique,
    }
    experimentGroups.push(group)
    return group
  }

  for (const report of p7.reports) {
    const groupRecords = report.artifactIds.flatMap(id => byImageId.get(id) || [])
    addExperimentGroup(
      `p7:${report.id}`,
      `实验 ${report.project}`,
      report.project,
      report.status,
      groupRecords,
      report.bestArtifactId,
      report.controlArtifactId,
    )
  }
  const sopGroups = new Map()
  for (const record of records) {
    for (const artifact of record.sops) {
      if (artifact.section !== 'experiment') continue
      let list = sopGroups.get(artifact.batchId)
      if (!list) {
        list = []
        sopGroups.set(artifact.batchId, list)
      }
      if (!list.includes(record)) list.push(record)
    }
  }
  for (const [batchId, groupRecords] of sopGroups) {
    if (groupRecords.every(record => grouped.has(record))) continue
    const first = groupRecords[0]?.sops.find(artifact => artifact.batchId === batchId)
    addExperimentGroup(
      `sop:${batchId}`,
      `实验批次 ${first?.project || batchId}`,
      first?.project || '未命名项目',
      first?.batchStatus || 'unknown',
      groupRecords,
      '',
      '',
    )
  }
  for (const record of records) {
    if (record.section !== 'experiment' || grouped.has(record)) continue
    const id = record.experimentGroupId || `misc:${record.source}`
    addExperimentGroup(id, '其他实验结果', '未命名实验', 'unknown', [record], '', '')
  }

  const managedFor = record => record.paths.filter(file => {
    if (!rootManagedPath(root, file)) return false
    return Boolean(safeRegularFile(root, file))
  })
  for (const record of records) {
    const managedPaths = managedFor(record)
    record.managedPaths = managedPaths
    record.external = record.paths.some(file => !isWithin(root, file))
    const imageIdOwned = [...record.imageIds].some(id => jobs.imageToJobId.has(id) || daily.roundsByImage.has(id) || p7.artifactIds.has(id))
    const underRenders = managedPaths.some(file => isWithin(path.join(root, 'renders'), file))
    const jobOwned = record.jobId && (jobs.byId.has(record.jobId) || imageIdOwned)
    const sopOwned = record.sops.some(artifact => artifact.managed && artifact.sha256)
    record.owned = record.temp ? true : Boolean(sopOwned || jobOwned || (record.gallery && managedPaths.length && (record.jobId || imageIdOwned || underRenders)))
    const activeJobId = record.jobId
      || [...record.imageIds].map(id => jobs.imageToJobId.get(id)).find(Boolean)
      || record.tempJobId
      || ''
    if (activeJobId && jobs.activeJobIds.has(activeJobId)) record.protections.add('active_job')
    if ([...record.imageIds].some(id => daily.activeImageIds.has(id))) record.protections.add('active_job')
    if (record.sops.some(artifact => artifact.batchStatus !== 'closed')) record.protections.add('open_batch')
    if (record.external) record.protections.add('external')
    if (!record.owned || !record.sha256) record.protections.add('unknown_owner')
    if (record.verdict === 'adopted') record.protections.add('adopted')
    if (record.verdict === 'kept') record.protections.add('kept')
    if (record.finalState === 'final' || record.roles.has('final')) record.protections.add('final')
    if (record.finalState === 'evidence' || record.roles.has('evidence')) record.protections.add('evidence')
    if (record.referenced) record.protections.add('referenced')
    if (record.best) record.protections.add('current_best')
    if (record.representative || record.control) record.protections.add('experiment_keep')
    if (!record.external && managedPaths.length === 0) record.protections.add('missing_file')

    const quarantinePaths = new Set(Object.values(state.items)
      .filter(item => item?.status === 'quarantined' && typeof item.originalPath === 'string')
      .map(item => pathKey(item.originalPath)))
    record.activeManagedPaths = managedPaths.filter(file => !quarantinePaths.has(pathKey(file)))
    if (record.activeManagedPaths.length > 1) record.categories.add('duplicate')
  }

  const shaProtection = new Map()
  const shaVerdict = new Map()
  for (const record of records) {
    if (!record.sha256) continue
    if (!shaProtection.has(record.sha256)) shaProtection.set(record.sha256, new Set())
    if (!shaVerdict.has(record.sha256)) shaVerdict.set(record.sha256, new Set())
    for (const reason of record.protections) {
      if (['adopted', 'kept', 'final', 'evidence', 'referenced', 'current_best'].includes(reason)) {
        shaProtection.get(record.sha256).add(reason)
      }
    }
    if (record.verdict) shaVerdict.get(record.sha256).add(record.verdict)
  }
  for (const record of records) record.shaProtection = record.sha256 ? shaProtection.get(record.sha256) : new Set()

  return {
    records,
    bySha,
    byPath,
    byImageId,
    daily,
    p7,
    sop,
    online,
    jobs,
    experimentGroups,
    referencedIds,
    referencedShas,
    referencedPaths,
  }
}

function effectiveVerdict(record) {
  if (!record) return null
  if (record.verdict && record.verdict !== 'pending') return record.verdict
  if (record.shaProtection?.has('adopted')) return 'adopted'
  if (record.shaProtection?.has('kept')) return 'kept'
  return null
}

function activeStateItems(state) {
  return Object.values(state.items).filter(item => isRecord(item) && item.status === 'quarantined')
}

function verifyQuarantineEntry(root, item, { requireOriginalAbsent = false } = {}) {
  const houseTrash = path.join(root, 'trash', 'house')
  if (!isRecord(item) || typeof item.quarantinePath !== 'string' || !item.quarantinePath
    || !SHA256.test(String(item.sha256 || ''))) {
    return { ok: false, reason: '隔离记录不完整' }
  }
  if (!isWithin(houseTrash, item.quarantinePath)) {
    return { ok: false, reason: '隔离位置超出管理范围' }
  }
  const checked = safeRegularFile(root, item.quarantinePath)
  if (!checked) return { ok: false, reason: '隔离文件缺失' }
  let digest
  try { digest = hashFileVerified(checked.path) } catch { return { ok: false, reason: '隔离文件不可校验' } }
  if (digest !== item.sha256) return { ok: false, reason: '隔离文件内容已变化' }
  if (item.sidecarQuarantinePath) {
    if (typeof item.sidecarQuarantinePath !== 'string'
      || !isWithin(houseTrash, item.sidecarQuarantinePath)) {
      return { ok: false, reason: '隔离元数据位置超出管理范围' }
    }
    if (!SHA256.test(String(item.sidecarSha256 || ''))) {
      return { ok: false, reason: '隔离元数据缺少内容校验值' }
    }
    const sidecar = safeRegularFile(root, item.sidecarQuarantinePath)
    if (!sidecar) return { ok: false, reason: '隔离元数据缺失' }
    let sidecarDigest
    try { sidecarDigest = hashFileVerified(sidecar.path) } catch { return { ok: false, reason: '隔离元数据不可校验' } }
    if (sidecarDigest !== item.sidecarSha256) return { ok: false, reason: '隔离元数据内容已变化' }
  }
  if (item.originalPath && !isWithin(root, item.originalPath)) return { ok: false, reason: '原位置超出管理范围' }
  if (requireOriginalAbsent && item.originalPath && fs.existsSync(item.originalPath)) {
    return { ok: false, reason: '原位置已有文件，未覆盖' }
  }
  if (requireOriginalAbsent && item.sidecarOriginalPath && fs.existsSync(item.sidecarOriginalPath)) {
    return { ok: false, reason: '原元数据位置已有文件，未覆盖' }
  }
  return { ok: true }
}

function verifyLegacyEntry(root, entry, state) {
  if (!isRecord(entry)) return { ok: false, reason: '旧隔离记录无效' }
  if (state.legacyRestored?.[entry.uid]) return { ok: false, reason: '已恢复' }
  if (!entry.sha256) return { ok: false, reason: '旧隔离项缺少内容校验值' }
  if (!isWithin(path.join(root, 'trash'), entry.to)) return { ok: false, reason: '旧隔离位置无效' }
  const checked = safeRegularFile(root, entry.to)
  if (!checked) return { ok: false, reason: '隔离文件缺失' }
  let digest
  try { digest = hashFileVerified(checked.path) } catch { return { ok: false, reason: '隔离文件不可校验' } }
  if (digest !== entry.sha256) return { ok: false, reason: '隔离文件内容已变化' }
  if (!entry.from || !isWithin(root, entry.from) || forbiddenCleanupPath(root, entry.from)) {
    return { ok: false, reason: '旧隔离项原位置无效' }
  }
  if (fs.existsSync(entry.from)) return { ok: false, reason: '原位置已有文件，未覆盖' }
  return { ok: true }
}

function buildCleanupPlan(root, snapshot, state, now) {
  const quarantineItems = activeStateItems(state)
  const quarantineByPath = new Map()
  for (const item of quarantineItems) {
    if (typeof item.originalPath === 'string' && item.originalPath) {
      quarantineByPath.set(pathKey(item.originalPath), item)
    }
    if (typeof item.sidecarOriginalPath === 'string' && item.sidecarOriginalPath) {
      quarantineByPath.set(pathKey(item.sidecarOriginalPath), item)
    }
  }
  const protectedCounts = {}
  const bumpProtected = reason => {
    protectedCounts[reason] = (protectedCounts[reason] || 0) + 1
  }
  const suggested = []
  const seenUid = new Set()
  const addSuggestion = candidate => {
    if (!candidate || !candidate.uid || seenUid.has(candidate.uid)) return
    seenUid.add(candidate.uid)
    suggested.push(candidate)
  }
  const protectedByPath = new Set()
  for (const record of snapshot.records) {
    const activePaths = (record.activeManagedPaths || []).filter(file => {
      if (quarantineByPath.has(pathKey(file))) return false
      const checked = safeRegularFile(root, file)
      return Boolean(checked) && !forbiddenCleanupPath(root, file)
    })
    record.activePaths = activePaths
    const protections = new Set(record.protections)
    for (const reason of record.shaProtection || []) protections.add(reason)
    protections.delete('missing_file')
    if (['adopted', 'kept'].includes(effectiveVerdict(record))) protections.add(effectiveVerdict(record))
    const hardReasons = [...protections].filter(reason => [
      'adopted', 'kept', 'final', 'evidence', 'referenced', 'current_best',
      'active_job', 'open_batch', 'external', 'unknown_owner', 'experiment_keep',
    ].includes(reason))
    if (!activePaths.length) {
      for (const reason of new Set(hardReasons)) bumpProtected(reason)
      continue
    }
    if (hardReasons.length) {
      for (const reason of new Set(hardReasons)) bumpProtected(reason)
      continue
    }
    const checkCandidate = (file, reason, retentionDays, extra = {}) => {
      if (forbiddenCleanupPath(root, file)) return false
      const checked = safeRegularFile(root, file)
      if (!checked) {
        bumpProtected('missing_file')
        return false
      }
      const expected = extra.sha256 || record.sha256
      if (!expected || !SHA256.test(expected)) {
        bumpProtected('unknown_owner')
        return false
      }
      let digest
      try { digest = hashFileVerified(checked.path) } catch {
        bumpProtected('content_changed')
        return false
      }
      if (digest !== expected) {
        bumpProtected('content_changed')
        return false
      }
      if (snapshot.referencedPaths.has(pathKey(file)) || snapshot.referencedShas.has(expected)
        || [...(extra.imageIds || [])].some(id => snapshot.referencedIds.has(id))) {
        bumpProtected('referenced')
        return false
      }
      let sidecarOriginalPath = null
      let sidecarSha256 = null
      const sidecarFile = `${checked.path}.json`
      if (fs.existsSync(sidecarFile)) {
        const sidecarChecked = safeRegularFile(root, sidecarFile)
        if (!sidecarChecked || forbiddenCleanupPath(root, sidecarFile)) {
          bumpProtected('unknown_owner')
          return false
        }
        if (snapshot.referencedPaths.has(pathKey(sidecarFile))) {
          bumpProtected('referenced_sidecar')
          return false
        }
        try {
          sidecarSha256 = hashFileVerified(sidecarChecked.path)
          sidecarOriginalPath = sidecarChecked.path
        } catch {
          bumpProtected('content_changed')
          return false
        }
      }
      addSuggestion({
        uid: extra.uid || record.uid,
        recordUid: record.uid,
        reason,
        retentionDays,
        path: checked.path,
        pathHash: pathHash(checked.path),
        sha256: expected,
        bytes: checked.size,
        sidecarPath: sidecarOriginalPath,
        sidecarSha256,
        section: record.section,
        label: publicLabel(record),
        createdAt: record.createdAt || 0,
        reviewStatus: record.review?.status || 'missing',
        score: record.review?.status === 'scored' ? record.review.score : null,
        source: record.source,
        batchId: record.sops[0]?.batchId || null,
        imageId: record.imageId || null,
        orgRecordUid: record.uid,
      })
      return true
    }

    const verdict = effectiveVerdict(record)
    const managedSorted = activePaths.slice().sort((left, right) => pathKey(left).localeCompare(pathKey(right)))
    if (record.temp) {
      const path = managedSorted[0]
      checkCandidate(path, 'temp', RETENTION_DAYS.temp, {
        uid: record.uid,
        sha256: record.sha256,
        imageIds: record.imageIds,
      })
      continue
    }
    if (verdict === 'rejected') {
      for (const path of managedSorted) {
        const uid = managedSorted.length > 1
          ? `reject:${record.sha256.slice(0, 16)}:${pathHash(path).slice(0, 10)}`
          : record.uid
        checkCandidate(path, 'user_rejected', RETENTION_DAYS.user_rejected, {
          uid,
          sha256: record.sha256,
          imageIds: record.imageIds,
        })
      }
      continue
    }
    if (record.section === 'daily' && record.review?.status === 'scored' && record.review.hardPass === false) {
      const primary = managedSorted[0]
      if (primary) {
        checkCandidate(primary, 'machine_rejected', RETENTION_DAYS.machine_rejected, {
          uid: record.uid,
          sha256: record.sha256,
          imageIds: record.imageIds,
        })
      }
    }
    if (managedSorted.length > 1) {
      for (const duplicate of managedSorted.slice(1)) {
        checkCandidate(duplicate, 'duplicate', RETENTION_DAYS.duplicate, {
          uid: `dup:${record.sha256.slice(0, 16)}:${pathHash(duplicate).slice(0, 10)}`,
          sha256: record.sha256,
          imageIds: record.imageIds,
        })
      }
    }
    for (const path of managedSorted) protectedByPath.add(pathKey(path))
  }

  const quarantined = []
  const expired = []
  const attention = []
  const quarantineVerdicts = new Map()
  for (const record of snapshot.records) {
    if (record.sha256 && effectiveVerdict(record)) quarantineVerdicts.set(record.sha256, effectiveVerdict(record))
  }
  for (const item of quarantineItems) {
    const uid = safeToken(item.uid, 180)
    if (!uid) continue
    const verdict = item.sha256 ? quarantineVerdicts.get(item.sha256) : null
    const expiresAt = finiteTimestamp(item.expiresAt)
    const hasDeadline = expiresAt > 0
    const remainingMs = hasDeadline ? expiresAt - now : 0
    const remainingDays = hasDeadline ? (remainingMs > 0 ? Math.ceil(remainingMs / DAY_MS) : 0) : null
    const isExpired = hasDeadline && remainingDays === 0
    const verified = verifyQuarantineEntry(root, item, { requireOriginalAbsent: true })
    const entry = {
      uid,
      kind: item.kind || item.reason || 'quarantine',
      reason: item.reason || 'unknown',
      reasonLabel: REASON_LABELS[item.reason] || '隔离项',
      section: item.section === 'experiment' ? 'experiment' : 'daily',
      label: safeToken(item.label, 120) || `已隔离作品 ${uid.slice(-8)}`,
      shaShort: typeof item.sha256 === 'string' ? item.sha256.slice(0, 12) : '',
      bytes: Number.isFinite(Number(item.bytes)) ? Number(item.bytes) : 0,
      quarantinedAt: finiteTimestamp(item.quarantinedAt),
      expiresAt,
      remainingDays,
      expired: isExpired,
      canRestore: verified.ok,
      restoreBlockedReason: verified.ok ? '' : verified.reason,
    }
    quarantined.push(entry)
    if (!hasDeadline) {
      attention.push({ uid, label: entry.label, reason: '隔离期限无效' })
    } else if (isExpired && !['adopted', 'kept'].includes(verdict || '')) {
      if (verified.ok) {
        expired.push({
          uid,
          reason: item.reason || 'unknown',
          reasonLabel: REASON_LABELS[item.reason] || '隔离项',
          section: entry.section,
          label: entry.label,
          shaShort: entry.shaShort,
          bytes: entry.bytes,
          quarantinedAt: entry.quarantinedAt,
          expiresAt: entry.expiresAt,
        })
      } else {
        attention.push({ uid, label: entry.label, reason: verified.reason })
      }
    }
  }
  for (const legacy of snapshot.sop.legacyQuarantined) {
    if (state.legacyRestored?.[legacy.uid]) continue
    const verified = verifyLegacyEntry(root, legacy, state)
    quarantined.push({
      uid: legacy.uid,
      kind: 'legacy',
      reason: 'legacy',
      reasonLabel: REASON_LABELS.legacy,
      section: 'daily',
      label: `旧 SOP 隔离项 ${legacy.imageId || legacy.index || legacy.batchId}`,
      shaShort: legacy.sha256 ? legacy.sha256.slice(0, 12) : '',
      bytes: legacy.bytes,
      quarantinedAt: legacy.createdAt,
      expiresAt: 0,
      remainingDays: null,
      expired: false,
      canRestore: verified.ok,
      restoreBlockedReason: verified.ok ? '' : verified.reason,
    })
  }
  quarantined.sort((left, right) => (right.quarantinedAt || 0) - (left.quarantinedAt || 0) || left.uid.localeCompare(right.uid))
  expired.sort((left, right) => (left.expiresAt || 0) - (right.expiresAt || 0) || left.uid.localeCompare(right.uid))
  suggested.sort((left, right) => {
    const order = { user_rejected: 0, machine_rejected: 1, duplicate: 2, temp: 3 }
    return (order[left.reason] ?? 9) - (order[right.reason] ?? 9)
      || left.uid.localeCompare(right.uid)
  })
  const identity = {
    suggested: suggested.map(item => ({
      uid: item.uid,
      reason: item.reason,
      sha256: item.sha256,
      pathHash: item.pathHash,
      retentionDays: item.retentionDays,
      sidecarSha256: item.sidecarSha256 || '',
    })),
    expired: expired.map(item => ({ uid: item.uid, sha256: state.items[item.uid]?.sha256 || '', expiresAt: item.expiresAt })),
  }
  const planId = sha256(JSON.stringify(identity))
  const publicSuggested = suggested.map(item => ({
    uid: item.uid,
    recordUid: item.recordUid,
    reason: item.reason,
    reasonLabel: REASON_LABELS[item.reason] || '建议隔离',
    retentionDays: item.retentionDays,
    section: item.section,
    label: item.label,
    reviewStatus: item.reviewStatus,
    score: item.score,
    bytes: item.bytes,
    shaShort: item.sha256.slice(0, 12),
  }))
  return {
    planId,
    reportOnly: true,
    suggested: publicSuggested,
    expired,
    quarantined,
    attention,
    protected: {
      counts: protectedCounts,
      labels: PROTECTION_LABELS,
    },
    totals: {
      suggested: publicSuggested.length,
      suggestedBytes: suggested.reduce((sum, item) => sum + (item.bytes || 0), 0),
      expired: expired.length,
      expiredBytes: expired.reduce((sum, item) => sum + (item.bytes || 0), 0),
      quarantined: quarantined.length,
    },
    candidates: suggested,
  }
}

function publicLabel(record) {
  const hint = record.meta?.workflow || record.meta?.base || record.source || '作品'
  return `${safeModelLabel(hint, 40) || '作品'} ${String(record.sha256 || record.uid).slice(0, 8)}`
}

function reviewForPublic(review) {
  if (!isRecord(review)) return { status: 'missing', score: null, hardPass: null, reason: '尚无在线评价' }
  return {
    status: ['scored', 'pending', 'missing', 'invalid'].includes(review.status) ? review.status : 'missing',
    source: safeArchiveId(review.source) || 'none',
    score: finiteScore(review.score),
    hardPass: typeof review.hardPass === 'boolean' ? review.hardPass : null,
    exposure: ['dark', 'balanced', 'bright'].includes(review.exposure) ? review.exposure : null,
    reason: safeReason(review.reason, 200),
    queueId: safeToken(review.queueId, 128) || undefined,
  }
}

function publicItem(record, state) {
  const quarantined = activeStateItems(state).some(item => {
    if (typeof item.originalPath !== 'string' || !item.originalPath) return false
    const originalKey = pathKey(item.originalPath)
    return [...(record.paths || []), ...(record.managedPaths || [])]
      .some(file => pathKey(file) === originalKey)
  })
  const protection = [...record.protections].filter(reason => PROTECTION_LABELS[reason])
  if (record.shaProtection) {
    for (const reason of record.shaProtection) if (!protection.includes(reason)) protection.push(reason)
  }
  return {
    uid: record.uid,
    id: record.galleryId || record.sha256 || record.uid,
    galleryId: record.galleryId || null,
    imageId: safeToken(record.imageId, 180) || null,
    section: record.section === 'experiment' ? 'experiment' : 'daily',
    source: safeArchiveId(record.source) || 'legacy',
    label: publicLabel(record),
    createdAt: record.createdAt || 0,
    meta: normalizeMeta(record.meta),
    verdict: effectiveVerdict(record),
    review: reviewForPublic(record.review),
    flags: {
      best: record.best === true,
      representative: record.representative === true,
      control: record.control === true,
      final: record.categories.has('final'),
      process: record.categories.has('process'),
      duplicate: record.categories.has('duplicate'),
      machineRejected: record.categories.has('machine_rejected'),
      machineSelected: record.categories.has('machine_selected'),
      temporary: record.temp === true,
      quarantined,
    },
    categories: [...record.categories],
    protection,
    protectionLabels: protection.map(reason => PROTECTION_LABELS[reason]).filter(Boolean),
    batchId: record.sops[0]?.batchId || undefined,
    jobId: safeToken(record.jobId, 180) || undefined,
    experimentGroupId: record.experimentGroupId || undefined,
    dependencies: {
      nodes: record.dependency.nodeTypes.length,
      inputs: record.dependency.inputs.length,
      nodeTypes: record.dependency.nodeTypes.slice(0, 16),
    },
  }
}

function automationEligible(root, record, candidate, baselineAt) {
  if (!record || !candidate || !baselineAt) return false
  if (!(record.createdAt > baselineAt)) return false
  if (!record.owned || record.external || !SHA256.test(String(record.sha256 || ''))) return false
  if (record.protections.has('unknown_owner')) return false
  const file = path.resolve(candidate.path)
  if (!isWithin(root, file)) return false
  if (record.temp) {
    return isWithin(path.join(root, 'renders'), file)
      || isWithin(path.join(root, 'house-temp'), file)
  }
  if (isWithin(path.join(root, 'renders'), file)) return true
  return record.sops.some(artifact => artifact.managed && artifact.sha256 && artifact.path
    && pathKey(artifact.path) === pathKey(file))
}

function publicAutomationStatus(configResult, state, running) {
  const config = configResult?.ok ? configResult.config : defaultAutomationConfig()
  const automation = normalizeAutomationState(state?.automation)
  return {
    ready: configResult?.ok !== false,
    configured: configResult?.exists === true,
    error: configResult?.error || '',
    config,
    baselineAt: automation.baselineAt,
    running: running === true,
    lastRun: {
      at: automation.lastRunAt,
      status: automation.lastStatus,
      trigger: automation.lastTrigger,
      quarantined: automation.lastQuarantined,
      expired: automation.lastExpired,
      message: automation.lastMessage,
    },
  }
}

function reviewerStatus(studio, dshVision) {
  let state = null
  if (studio && typeof studio.dailyInspection === 'function') {
    try { state = studio.dailyInspection() } catch {}
  }
  if (!state && dshVision && typeof dshVision.inspect === 'function') {
    try { state = dshVision.inspect() } catch {}
  }
  const ready = state?.ready === true
  const mode = safeArchiveId(state?.mode) || 'unavailable'
  const labels = {
    dsh: 'DSH 在线视觉评价',
    'configured-api': '已配置在线视觉评价',
    'codex-queue': '在线待评队列',
    auto: '自动在线视觉评价',
  }
  return {
    ready,
    mode,
    label: ready ? (labels[mode] || '在线视觉评价已就绪') : '在线视觉评价未就绪',
    note: ready
      ? '缺评或待回执作品会留在待评区，不会折算为零分或判为失败。'
      : '原生视觉评审未就绪，已降级为规则筛选：缺评作品全部进入待评，不按失败处理，也不会自动外发图片。',
  }
}

function buildBoardPublic(root, snapshot, state, cleanup, reviewer, now, automation) {
  const visibleRecords = snapshot.records.filter(record => {
    if (record.temp) return false
    return true
  })
  const dailyPicks = visibleRecords
    .filter(record => record.section === 'daily'
      && record.review?.status === 'scored'
      && record.review.hardPass === true
      && effectiveVerdict(record) !== 'rejected')
    .sort((left, right) => Number(right.best) - Number(left.best)
      || (right.review.score ?? -1) - (left.review.score ?? -1)
      || right.createdAt - left.createdAt
      || left.uid.localeCompare(right.uid))
    .slice(0, 80)
    .map(record => publicItem(record, state))
  const pendingReview = visibleRecords
    .filter(record => record.review?.status !== 'scored'
      && !['adopted', 'kept', 'rejected'].includes(effectiveVerdict(record) || '')
      && !record.categories.has('final')
      && !record.categories.has('evidence'))
    .sort((left, right) => right.createdAt - left.createdAt || left.uid.localeCompare(right.uid))
    .slice(0, 200)
    .map(record => publicItem(record, state))
  const allResults = visibleRecords
    .slice()
    .sort((left, right) => right.createdAt - left.createdAt || left.uid.localeCompare(right.uid))
    .slice(0, 400)
    .map(record => publicItem(record, state))
  const experiments = snapshot.experimentGroups.map(group => ({
    id: group.id,
    title: group.title,
    project: group.project,
    status: group.status,
    representativeUid: group.representativeUid,
    controlUid: group.controlUid,
    items: group.records.slice(0, 80).map(record => publicItem(record, state)),
  }))
  const operations = Object.entries(state.operations || {})
    .map(([id, value]) => ({
      id,
      type: safeArchiveId(value?.type) || 'operation',
      status: safeArchiveId(value?.status) || 'unknown',
      count: Number.isSafeInteger(value?.count) ? value.count : 0,
      createdAt: finiteTimestamp(value?.createdAt),
      finishedAt: finiteTimestamp(value?.finishedAt),
      error: safeReason(value?.error, 120),
    }))
    .sort((left, right) => (right.finishedAt || right.createdAt) - (left.finishedAt || left.createdAt))
    .slice(0, 12)
  const publicCleanup = {
    planId: cleanup.planId,
    reportOnly: true,
    suggested: cleanup.suggested,
    expired: cleanup.expired,
    quarantined: cleanup.quarantined,
    attention: cleanup.attention,
    protected: cleanup.protected,
    totals: cleanup.totals,
  }
  return {
    ok: true,
    generatedAt: now,
    reviewer,
    summary: {
      total: visibleRecords.length,
      daily: visibleRecords.filter(record => record.section === 'daily').length,
      experiment: visibleRecords.filter(record => record.section === 'experiment').length,
      dailyPicks: dailyPicks.length,
      pendingReview: pendingReview.length,
      experimentGroups: experiments.length,
      cleanupSuggested: cleanup.totals.suggested,
      expired: cleanup.totals.expired,
      quarantined: cleanup.totals.quarantined,
      protected: Object.values(cleanup.protected.counts).reduce((sum, value) => sum + value, 0),
      experience: {
        daily: snapshot.daily.experienceCount,
        p7: snapshot.p7.experienceCount,
        reports: snapshot.p7.reports.length,
        batches: snapshot.sop.batches.length,
      },
    },
    dailyPicks,
    pendingReview,
    experiments,
    allResults,
    cleanup: publicCleanup,
    automation,
    recentOperations: operations,
    notes: [
      '日常待选仅展示通过在线评价的成片；其余原始结果可在“其余结果”中追溯。',
      '缺评、待回执或回执无效的作品进入待评，不折算零分，不判失败。',
      '实验组保留代表性与对照，机器评分只代表机器判断，用户采用、收藏和拒绝单独记账。',
      '清理预览不会移动文件；实际隔离、恢复或过期清理都必须再次确认并逐项校验路径与内容。',
      '自动规则默认关闭；启用后从启用时刻建立基线，只处理 Studio 管理目录中明确归属的新文件。',
    ],
  }
}

function sanitizeStateIds(value, max = 200) {
  if (!Array.isArray(value)) return []
  const ids = []
  const seen = new Set()
  for (const item of value.slice(0, max * 2)) {
    if (typeof item !== 'string') continue
    const id = safeToken(item, 220)
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    if (ids.length >= max) break
  }
  return ids
}

function movePathVerified(root, source, destination, expectedSha) {
  const sourceChecked = safeRegularFile(root, source)
  if (!sourceChecked) throw Error('源文件缺失或不可访问')
  if (isWithin(path.join(root, 'trash'), source) && !isWithin(path.join(root, 'trash'), destination)) {
    const rootChecked = safeDirectory(root, root)
    if (!rootChecked) throw Error('管理目录不可用')
  }
  const destinationResolved = path.resolve(destination)
  if (!isWithin(root, destinationResolved)) throw Error('目标位置超出管理范围')
  const existing = fs.existsSync(destinationResolved)
  if (existing) throw Error('目标位置已有文件，未覆盖')
  const actual = hashFileVerified(sourceChecked.path)
  if (actual !== expectedSha) throw Error('文件内容校验失败')
  ensureSafeDirectory(root, path.dirname(destinationResolved))
  try {
    fs.renameSync(sourceChecked.path, destinationResolved)
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
    fs.copyFileSync(sourceChecked.path, destinationResolved, fs.constants.COPYFILE_EXCL)
    const destinationChecked = safeRegularFile(root, destinationResolved)
    if (!destinationChecked || hashFileVerified(destinationChecked.path) !== expectedSha) {
      try { fs.unlinkSync(destinationResolved) } catch {}
      throw Error('跨盘复制校验失败')
    }
    fs.unlinkSync(sourceChecked.path)
  }
  const moved = safeRegularFile(root, destinationResolved)
  if (!moved || hashFileVerified(moved.path) !== expectedSha) throw Error('移动后内容校验失败')
}

function operationsDirectory(root) {
  return path.join(root, OPERATIONS_DIR)
}

function saveOperation(root, operation) {
  atomicWriteJson(path.join(operationsDirectory(root), `${operation.id}.json`), operation)
}

function finalizeOperation(root, state, operation, now) {
  for (const record of operation.stateRecords || []) {
    if (isRecord(record) && safeToken(record.uid, 180)) state.items[record.uid] = record
  }
  for (const update of operation.stateUpdates || []) {
    if (!isRecord(update) || !safeToken(update.uid, 180)) continue
    if (update.kind === 'state') {
      const current = state.items[update.uid]
      if (isRecord(current)) state.items[update.uid] = { ...current, ...update.patch }
    } else if (update.kind === 'legacy') {
      state.legacyRestored[update.uid] = update.value || { restoredAt: now }
    }
  }
  operation.status = 'completed'
  operation.finishedAt = now
  operation.error = ''
  state.operations[operation.id] = {
    type: operation.type,
    status: 'completed',
    count: operation.count || (operation.moves?.length || 0),
    createdAt: operation.createdAt,
    finishedAt: now,
    error: '',
  }
  saveState(root, state, now)
  saveOperation(root, operation)
}

function recoverOperation(root, state, operation, now) {
  if (!isRecord(operation) || !safeToken(operation.id, 180) || !Array.isArray(operation.moves)) return false
  if (operation.status === 'completed') return true
  const houseTrash = path.join(root, 'trash', 'house')
  const operationType = safeArchiveId(operation.type)
  let conflict = ''
  if (!['quarantine', 'expire', 'restore'].includes(operationType)) {
    conflict = '操作记录类型无效'
  }
  for (const move of operation.moves) {
    if (conflict) break
    if (!isRecord(move)) {
      conflict = '操作记录中的移动项无效'
      break
    }
    if (move.done === true) continue
    if (!SHA256.test(String(move.sha256 || ''))) {
      conflict = '操作记录缺少内容校验值'
      break
    }
    if (move.action === 'delete') {
      if (operationType !== 'expire') {
        conflict = '非过期操作不能删除文件'
        break
      }
      if (typeof move.source !== 'string' || !isWithin(houseTrash, move.source)) {
        conflict = '待清理文件不在专用隔离区'
        break
      }
      const checked = safeRegularFile(root, move.source)
      if (!checked) {
        if (isWithin(houseTrash, move.source)) {
          move.done = true
          saveOperation(root, operation)
          continue
        }
        conflict = '待清理文件不在隔离区或已缺失'
        break
      }
      if (!isWithin(houseTrash, checked.path)) {
        conflict = '待清理文件不在专用隔离区'
        break
      }
      let digest
      try { digest = hashFileVerified(checked.path) } catch {
        conflict = '待清理文件不可校验'
        break
      }
      if (digest !== move.sha256) {
        conflict = '待清理文件内容已变化'
        break
      }
      try {
        fs.unlinkSync(checked.path)
      } catch {
        conflict = '待清理文件删除失败'
        break
      }
      move.done = true
      saveOperation(root, operation)
      continue
    }
    if (move.action !== 'move') {
      conflict = '操作动作无效'
      break
    }
    if (typeof move.source !== 'string' || typeof move.destination !== 'string'
      || !move.source || !move.destination) {
      conflict = '操作路径无效'
      break
    }
    if (operationType === 'quarantine'
      && (forbiddenCleanupPath(root, move.source) || !isWithin(houseTrash, move.destination))) {
      conflict = '隔离路径超出管理范围'
      break
    }
    if (operationType === 'restore'
      && (!isWithin(path.join(root, 'trash'), move.source)
        || forbiddenCleanupPath(root, move.destination))) {
      conflict = '恢复路径超出管理范围'
      break
    }
    if (operationType === 'expire') {
      conflict = '过期操作不能移动文件'
      break
    }
    const source = safeRegularFile(root, move.source)
    const destination = safeRegularFile(root, move.destination)
    if (source && !destination) {
      try {
        movePathVerified(root, move.source, move.destination, move.sha256)
      } catch (error) {
        conflict = safeMessage(error)
        break
      }
      move.done = true
      saveOperation(root, operation)
      continue
    }
    if (!source && destination) {
      let digest
      try { digest = hashFileVerified(destination.path) } catch {
        conflict = '目标文件不可校验'
        break
      }
      if (digest !== move.sha256) {
        conflict = '目标文件内容不一致'
        break
      }
      move.done = true
      saveOperation(root, operation)
      continue
    }
    if (source && destination) {
      conflict = '源位置与目标位置同时存在文件'
      break
    }
    conflict = '源文件与目标文件均缺失'
    break
  }
  if (!conflict && operation.moves.every(move => isRecord(move) && move.done === true)) {
    finalizeOperation(root, state, operation, now)
    return true
  }
  operation.status = 'needs_attention'
  operation.error = conflict || '操作未完成'
  operation.updatedAt = now
  saveOperation(root, operation)
  state.operations[operation.id] = {
    type: operation.type,
    status: 'needs_attention',
    count: operation.count || operation.moves.length,
    createdAt: operation.createdAt,
    finishedAt: 0,
    error: operation.error,
  }
  saveState(root, state, now)
  return false
}

function recoverHouseOperations(root, state, now) {
  const dir = safeDirectory(root, operationsDirectory(root))
  if (!dir) return
  let names = []
  try {
    names = fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort().slice(0, 500)
  } catch {
    return
  }
  for (const name of names) {
    const loaded = readJsonBounded(path.join(dir, name), MAX_JSON_BYTES)
    if (loaded.status !== 'ok' || !isRecord(loaded.value)) continue
    if (loaded.value.status === 'completed') continue
    recoverOperation(root, state, loaded.value, now)
  }
}

function createOperation(type, planId, now) {
  const id = `op-${now}-${crypto.randomBytes(6).toString('hex')}`
  return {
    version: 1,
    id,
    type,
    planId: planId || '',
    status: 'prepared',
    createdAt: now,
    finishedAt: 0,
    updatedAt: now,
    count: 0,
    error: '',
    moves: [],
    stateRecords: [],
    stateUpdates: [],
  }
}

function executePreparedOperation(root, state, operation, now) {
  saveOperation(root, operation)
  const completed = recoverOperation(root, state, operation, now)
  if (!completed) {
    const detail = operation.error && operation.error !== '操作未完成' ? operation.error : '文件操作需要人工核对'
    throw Error(detail)
  }
  saveState(root, state, now)
}

function applyCleanupLocked(root, state, snapshot, plan, ids, planId, now) {
  if (!planId || planId !== plan.planId) throw Error('清理预览已过期，请重新预览')
  const wanted = sanitizeStateIds(ids)
  if (!wanted.length) throw Error('请选择要隔离的项目')
  const candidates = new Map(plan.candidates.map(item => [item.uid, item]))
  const selected = wanted.map(uid => candidates.get(uid))
  if (selected.some(item => !item)) throw Error('清理项目已变化，请重新预览')
  const operation = createOperation('quarantine', planId, now)
  const stamp = formatStamp(now)
  const destinationRoot = path.join(root, 'trash', 'house', stamp, operation.id)
  let moveIndex = 0
  for (const candidate of selected) {
    if (forbiddenCleanupPath(root, candidate.path)) throw Error('待隔离位置不在允许范围内')
    const verified = safeRegularFile(root, candidate.path)
    if (!verified || hashFileVerified(verified.path) !== candidate.sha256) {
      throw Error('待隔离文件内容已变化，请重新预览')
    }
    const destination = path.join(
      destinationRoot,
      `${String(moveIndex).padStart(3, '0')}-${candidate.sha256.slice(0, 12)}-${safeCopyName(path.basename(candidate.path))}`,
    )
    operation.moves.push({
      action: 'move',
      source: verified.path,
      destination,
      sha256: candidate.sha256,
      bytes: verified.size,
      done: false,
    })
    let sidecarDestination = null
    if (candidate.sidecarPath) {
      const sidecar = safeRegularFile(root, candidate.sidecarPath)
      if (!sidecar || !candidate.sidecarSha256 || hashFileVerified(sidecar.path) !== candidate.sidecarSha256) {
        throw Error('作品元数据内容已变化，请重新预览')
      }
      sidecarDestination = `${destination}.json`
      operation.moves.push({
        action: 'move',
        source: sidecar.path,
        destination: sidecarDestination,
        sha256: candidate.sidecarSha256,
        bytes: sidecar.size,
        done: false,
      })
    }
    const expiresAt = now + candidate.retentionDays * DAY_MS
    operation.stateRecords.push({
      uid: candidate.uid,
      kind: candidate.reason,
      reason: candidate.reason,
      section: candidate.section,
      label: candidate.label,
      sha256: candidate.sha256,
      bytes: verified.size,
      originalPath: verified.path,
      quarantinePath: destination,
      sidecarOriginalPath: candidate.sidecarPath || null,
      sidecarQuarantinePath: sidecarDestination,
      sidecarSha256: candidate.sidecarSha256 || null,
      quarantinedAt: now,
      expiresAt,
      retentionDays: candidate.retentionDays,
      status: 'quarantined',
      source: candidate.source,
      batchId: candidate.batchId,
      imageId: candidate.imageId,
      recordUid: candidate.recordUid,
      operationId: operation.id,
    })
    moveIndex += 1
  }
  operation.count = selected.length
  executePreparedOperation(root, state, operation, now)
  return {
    ok: true,
    operationId: operation.id,
    quarantined: selected.length,
    bytes: selected.reduce((sum, item) => sum + item.bytes, 0),
    message: '所选项目已隔离，可在清理预览中恢复。',
  }
}

function expireLocked(root, state, plan, ids, planId, now) {
  if (!planId || planId !== plan.planId) throw Error('清理预览已过期，请重新预览')
  const wanted = sanitizeStateIds(ids)
  if (!wanted.length) throw Error('请选择已过期项目')
  const expiredMap = new Map(plan.expired.map(item => [item.uid, item]))
  const selected = wanted.map(uid => expiredMap.get(uid))
  if (selected.some(item => !item)) throw Error('过期项目已变化，请重新预览')
  const operation = createOperation('expire', planId, now)
  for (const candidate of selected) {
    const item = state.items[candidate.uid]
    const verified = verifyQuarantineEntry(root, item)
    if (!verified.ok) throw Error(verified.reason)
    if (!isWithin(root, item.quarantinePath)) throw Error('隔离文件超出管理范围')
    operation.moves.push({
      action: 'delete',
      source: item.quarantinePath,
      sha256: item.sha256,
      bytes: item.bytes || 0,
      done: false,
    })
    operation.stateUpdates.push({
      kind: 'state',
      uid: candidate.uid,
      patch: { status: 'expired', expiredAt: now },
    })
    if (item.sidecarQuarantinePath) {
      if (item.sidecarSha256) {
        operation.moves.push({
          action: 'delete',
          source: item.sidecarQuarantinePath,
          sha256: item.sidecarSha256,
          bytes: 0,
          done: false,
        })
      }
    }
  }
  operation.count = selected.length
  executePreparedOperation(root, state, operation, now)
  return {
    ok: true,
    operationId: operation.id,
    expired: selected.length,
    bytes: selected.reduce((sum, item) => sum + (item.bytes || 0), 0),
    message: '已清理过期隔离文件。',
  }
}

function restoreLocked(root, state, snapshot, id, now) {
  const uid = safeToken(id, 220)
  if (!uid) throw Error('恢复项目无效')
  const active = state.items[uid]
  if (isRecord(active) && active.status === 'restored') {
    return { ok: true, alreadyRestored: true, uid, message: '该项目已经恢复。' }
  }
  const legacy = snapshot.sop.legacyQuarantined.find(entry => entry.uid === uid)
  if (legacy) {
    if (state.legacyRestored?.[uid]) return { ok: true, alreadyRestored: true, uid, message: '该项目已经恢复。' }
    const verified = verifyLegacyEntry(root, legacy, state)
    if (!verified.ok) throw Error(verified.reason)
    const operation = createOperation('restore', '', now)
    operation.moves.push({
      action: 'move',
      source: legacy.to,
      destination: legacy.from,
      sha256: legacy.sha256,
      bytes: legacy.bytes || 0,
      done: false,
    })
    const sidecarSource = `${legacy.to}.json`
    if (fs.existsSync(sidecarSource)) {
      const sidecar = safeRegularFile(root, sidecarSource)
      if (!sidecar) throw Error('隔离元数据不可校验')
      const sidecarSha = hashFileVerified(sidecar.path)
      operation.moves.push({
        action: 'move',
        source: sidecar.path,
        destination: `${legacy.from}.json`,
        sha256: sidecarSha,
        bytes: sidecar.size,
        done: false,
      })
    }
    operation.stateUpdates.push({ kind: 'legacy', uid, value: { restoredAt: now, sha256: legacy.sha256 } })
    operation.count = 1
    executePreparedOperation(root, state, operation, now)
    return { ok: true, operationId: operation.id, uid, message: '旧 SOP 隔离项已恢复到原位置。' }
  }
  if (!isRecord(active) || active.status !== 'quarantined') throw Error('没有可恢复的隔离项目')
  const verified = verifyQuarantineEntry(root, active, { requireOriginalAbsent: true })
  if (!verified.ok) throw Error(verified.reason)
  if (!active.originalPath || !isWithin(root, active.originalPath) || forbiddenCleanupPath(root, active.originalPath)) {
    throw Error('原位置超出管理范围')
  }
  const operation = createOperation('restore', '', now)
  operation.moves.push({
    action: 'move',
    source: active.quarantinePath,
    destination: active.originalPath,
    sha256: active.sha256,
    bytes: active.bytes || 0,
    done: false,
  })
  if (active.sidecarQuarantinePath && active.sidecarOriginalPath) {
    if (fs.existsSync(active.sidecarOriginalPath)) throw Error('原元数据位置已有文件，未覆盖')
    operation.moves.push({
      action: 'move',
      source: active.sidecarQuarantinePath,
      destination: active.sidecarOriginalPath,
      sha256: active.sidecarSha256,
      bytes: 0,
      done: false,
    })
  }
  operation.stateUpdates.push({
    kind: 'state',
    uid,
    patch: { status: 'restored', restoredAt: now },
  })
  operation.count = 1
  executePreparedOperation(root, state, operation, now)
  return { ok: true, operationId: operation.id, uid, message: '作品已恢复并通过内容校验。' }
}

function findRecord(snapshot, id) {
  const token = safeToken(id, 220)
  if (!token) return null
  if (SHA256.test(token)) {
    const found = snapshot.bySha.get(token)
    if (found) return found
  }
  return snapshot.records.find(record => record.uid === token || record.galleryId === token) || null
}

export function createFeature(ctx = {}) {
  if (!isRecord(ctx)) throw Error('屋务上下文无效')
  const rootValue = ctx.root
  if (typeof rootValue !== 'string' || !rootValue.trim() || !path.isAbsolute(rootValue) || rootValue.includes('\0')) {
    throw Error('屋务数据目录必须为绝对路径')
  }
  const root = path.resolve(rootValue)
  const studio = ctx.studio && (typeof ctx.studio === 'object' || typeof ctx.studio === 'function') ? ctx.studio : null
  const now = createClock(ctx.clock ?? ctx.options?.clock)
  const timers = isRecord(ctx.timers)
    && typeof ctx.timers.setTimeout === 'function'
    && typeof ctx.timers.clearTimeout === 'function'
    ? ctx.timers
    : {
        setTimeout: (callback, milliseconds) => globalThis.setTimeout(callback, milliseconds),
        clearTimeout: handle => globalThis.clearTimeout(handle),
      }
  let closed = false
  let automationTimer = null
  let automationRunning = false

  function loadStateSafely(current) {
    ensureSafeDirectory(root, root)
    return withHouseLock(root, () => {
      const loaded = loadState(root)
      recoverHouseOperations(root, loaded, current)
      return loaded
    })
  }

  function clearAutomationTimer() {
    if (automationTimer === null) return
    const handle = automationTimer
    automationTimer = null
    try { timers.clearTimeout(handle) } catch {}
  }

  function armAutomationTimer(delay, trigger) {
    if (closed) return
    clearAutomationTimer()
    automationTimer = timers.setTimeout(async () => {
      automationTimer = null
      if (closed) return
      try {
        await runAutomation(trigger)
      } catch {}
      if (closed) return
      const latest = loadHouseConfig(root)
      if (latest.ok && latest.config.enabled && latest.config.intervalMinutes > 0) {
        armAutomationTimer(latest.config.intervalMinutes * 60_000, 'timer')
      }
    }, Math.max(0, Math.trunc(delay)))
    try { automationTimer?.unref?.() } catch {}
  }

  function configureAutomationTimer(configResult, initial) {
    clearAutomationTimer()
    if (closed || !configResult?.ok || !configResult.config.enabled) return
    if (initial && configResult.config.onStart) {
      armAutomationTimer(0, 'start')
      return
    }
    if (configResult.config.intervalMinutes > 0) {
      armAutomationTimer(configResult.config.intervalMinutes * 60_000, 'timer')
    }
  }

  async function recordAutomationFailure(trigger, current, error) {
    const message = safeMessage(error)
    try {
      withHouseLock(root, () => {
        const state = loadState(root)
        recoverHouseOperations(root, state, current)
        state.automation = {
          ...normalizeAutomationState(state.automation),
          lastRunAt: current,
          lastStatus: 'error',
          lastTrigger: trigger,
          lastQuarantined: 0,
          lastExpired: 0,
          lastMessage: message,
        }
        saveState(root, state, current)
      })
    } catch {}
  }

  async function runAutomation(trigger = 'manual') {
    if (closed) throw Error('屋务面板已关闭')
    const safeTrigger = ['start', 'timer', 'manual'].includes(trigger) ? trigger : 'manual'
    if (automationRunning) {
      return {
        ok: true,
        skipped: true,
        quarantined: 0,
        expired: 0,
        message: '自动规则正在执行，本次已跳过。',
      }
    }
    const initialConfig = loadHouseConfig(root)
    if (!initialConfig.ok) throw Error(initialConfig.error || '自动规则配置无效')
    if (!initialConfig.config.enabled) {
      return {
        ok: true,
        skipped: true,
        quarantined: 0,
        expired: 0,
        message: '自动规则未启用，未移动任何文件。',
      }
    }
    const configuredRules = initialConfig.config.rules
    if (!configuredRules.machineRejected && !configuredRules.userRejected
      && !configuredRules.duplicate && !configuredRules.temp && !initialConfig.config.expire) {
      return {
        ok: true,
        skipped: true,
        quarantined: 0,
        expired: 0,
        message: '尚未启用具体自动规则，未移动任何文件。',
      }
    }
    automationRunning = true
    const current = now()
    try {
      ensureSafeDirectory(root, root)
      const baselineAt = withHouseLock(root, () => {
        const state = loadState(root)
        recoverHouseOperations(root, state, current)
        if (!state.automation.baselineAt) {
          state.automation.baselineAt = current
          saveState(root, state, current)
        }
        return state.automation.baselineAt
      })
      if (!(baselineAt > 0)) throw Error('自动规则基线无效')
      const snapshot = await buildSnapshot(root, studio, current)
      if (closed) {
        return {
          ok: true,
          skipped: true,
          quarantined: 0,
          expired: 0,
          baselineAt,
          message: '屋务面板已关闭，本次自动执行已取消。',
        }
      }
      const recordsByUid = new Map(snapshot.records.map(record => [record.uid, record]))
      const result = withHouseLock(root, () => {
        const latest = loadState(root)
        recoverHouseOperations(root, latest, current)
        const liveConfig = loadHouseConfig(root)
        if (!liveConfig.ok) throw Error(liveConfig.error || '自动规则配置无效')
        if (!liveConfig.config.enabled) {
          latest.automation = {
            ...normalizeAutomationState(latest.automation),
            baselineAt,
            lastRunAt: current,
            lastStatus: 'skipped',
            lastTrigger: safeTrigger,
            lastQuarantined: 0,
            lastExpired: 0,
            lastMessage: '自动规则已停用，未移动任何文件。',
          }
          saveState(root, latest, current)
          return {
            ok: true,
            skipped: true,
            quarantined: 0,
            expired: 0,
            baselineAt,
            message: '自动规则已停用，未移动任何文件。',
          }
        }
        const config = liveConfig.config
        for (const record of snapshot.records) {
          for (const key of [record.sha256, record.uid, record.galleryId].filter(Boolean)) {
            const stored = latest.verdicts[key]
            const value = isRecord(stored) ? normalizeVerdict(stored.verdict) : normalizeVerdict(stored)
            if (value && value !== 'pending') {
              record.verdict = value
              break
            }
          }
        }
        const plan = buildCleanupPlan(root, snapshot, latest, current)
        const expiredIds = []
        const quarantineIds = []
        let budget = config.maxItemsPerRun
        if (config.expire) {
          for (const item of plan.expired) {
            if (expiredIds.length >= budget) break
            expiredIds.push(item.uid)
          }
        }
        budget -= expiredIds.length
        if (budget > 0) {
          for (const candidate of plan.candidates) {
            if (quarantineIds.length >= budget) break
            const ruleKey = AUTOMATION_RULE_BY_REASON[candidate.reason]
            if (!ruleKey || config.rules[ruleKey] !== true) continue
            const record = recordsByUid.get(candidate.recordUid)
            if (!automationEligible(root, record, candidate, baselineAt)) continue
            quarantineIds.push(candidate.uid)
          }
        }
        let expired = 0
        let quarantined = 0
        if (expiredIds.length) {
          expireLocked(root, latest, plan, expiredIds, plan.planId, current)
          expired = expiredIds.length
        }
        if (quarantineIds.length) {
          const nextPlan = buildCleanupPlan(root, snapshot, latest, current)
          const remainingIds = quarantineIds.filter(uid => nextPlan.candidates.some(item => item.uid === uid))
          if (remainingIds.length) {
            applyCleanupLocked(
              root,
              latest,
              snapshot,
              nextPlan,
              remainingIds,
              nextPlan.planId,
              current,
            )
            quarantined = remainingIds.length
          }
        }
        const message = (quarantined || expired)
          ? `已按启用规则隔离 ${quarantined} 项，清理过期 ${expired} 项。`
          : '没有符合条件的新文件或过期项。'
        latest.automation = {
          ...normalizeAutomationState(latest.automation),
          baselineAt,
          lastRunAt: current,
          lastStatus: 'completed',
          lastTrigger: safeTrigger,
          lastQuarantined: quarantined,
          lastExpired: expired,
          lastMessage: message,
        }
        saveState(root, latest, current)
        return {
          ok: true,
          skipped: false,
          quarantined,
          expired,
          baselineAt,
          message,
        }
      })
      return result
    } catch (error) {
      if (!closed) await recordAutomationFailure(safeTrigger, current, error)
      throw Error(safeMessage(error))
    } finally {
      automationRunning = false
    }
  }

  async function board() {
    const current = now()
    const state = loadStateSafely(current)
    const snapshot = await buildSnapshot(root, studio, current)
    const cleanup = buildCleanupPlan(root, snapshot, state, current)
    const automation = publicAutomationStatus(loadHouseConfig(root), state, automationRunning)
    return buildBoardPublic(root, snapshot, state, cleanup, reviewerStatus(studio, ctx.dshVision), current, automation)
  }

  async function handle(data) {
    if (closed) throw Error('屋务面板已关闭')
    if (!isRecord(data) || typeof data.action !== 'string') throw Error('屋务请求无效')
    const action = data.action.trim()
    try {
      if (action === 'board' || action === 'state') return await board()
      if (action === 'reconcile' || action === 'planCleanup') {
        const result = await board()
        if (action === 'planCleanup') return { ok: true, cleanup: result.cleanup }
        return result
      }
      if (action === 'refresh') {
        if (studio?.gallery && typeof studio.gallery.scan === 'function') {
          try { await Promise.resolve(studio.gallery.scan()) } catch {}
        }
        return await board()
      }
      if (action === 'getConfig') {
        const current = now()
        const state = loadStateSafely(current)
        return {
          ok: true,
          automation: publicAutomationStatus(loadHouseConfig(root), state, automationRunning),
        }
      }
      if (action === 'setConfig') {
        const current = now()
        if (!isRecord(data.automation)) throw Error('自动规则配置无效')
        ensureSafeDirectory(root, root)
        const existing = loadHouseConfig(root)
        const base = existing.ok ? existing.config : defaultAutomationConfig()
        const normalized = normalizeAutomationConfig(data.automation, base)
        const state = withHouseLock(root, () => {
          const latest = loadState(root)
          recoverHouseOperations(root, latest, current)
          const wasEnabled = existing.ok && existing.config.enabled === true
          saveHouseConfig(root, normalized)
          if (!normalized.enabled) latest.automation.baselineAt = 0
          else if (!wasEnabled || !latest.automation.baselineAt) latest.automation.baselineAt = current
          saveState(root, latest, current)
          return latest
        })
        const saved = loadHouseConfig(root)
        configureAutomationTimer(saved, false)
        return {
          ok: true,
          automation: publicAutomationStatus(saved, state, automationRunning),
          message: normalized.enabled
            ? '自动规则已保存；只处理启用后新产生且归属明确的作品。'
            : '自动规则已关闭。',
        }
      }
      if (action === 'runAutomation') {
        return await runAutomation('manual')
      }
      if (action === 'verdict') {
        const current = now()
        const id = typeof data.id === 'string' ? data.id.trim() : ''
        const verdict = normalizeVerdict(data.verdict)
        if (!id || !safeToken(id, 220)) throw Error('作品编号无效')
        if (!verdict) throw Error('作品评价无效')
        const snapshot = await buildSnapshot(root, studio, current)
        const record = findRecord(snapshot, id)
        if (!record) throw Error('作品不存在或尚未收录')
        const quarantined = withHouseLock(root, () => {
          const state = loadState(root)
          recoverHouseOperations(root, state, current)
          return activeStateItems(state).some(item => {
              if (typeof item.originalPath !== 'string' || !item.originalPath) return false
            const originalKey = pathKey(item.originalPath)
            return [...(record.paths || []), ...(record.managedPaths || [])]
              .some(file => pathKey(file) === originalKey)
          })
        })
        if (quarantined) throw Error('作品已隔离，请先恢复后再标注')
        if (record.galleryId) {
          if (studio?.gallery && typeof studio.gallery.setVerdict === 'function') {
            const result = studio.gallery.setVerdict(record.galleryId, verdict)
            if (result && typeof result.then === 'function') await result
          } else {
            setGalleryVerdict(root, record.galleryId, verdict)
          }
        }
        const key = record.sha256 || record.uid
        withHouseLock(root, () => {
          const state = loadState(root)
          recoverHouseOperations(root, state, current)
          if (verdict === 'pending') delete state.verdicts[key]
          else state.verdicts[key] = { verdict, updatedAt: current }
          saveState(root, state, current)
        })
        return {
          ok: true,
          id: record.galleryId || record.sha256 || record.uid,
          verdict,
          message: verdict === 'adopted'
            ? '已标记为采用，清理预览不会处置该作品。'
            : verdict === 'kept'
              ? '已收藏，清理预览不会处置该作品。'
              : verdict === 'rejected'
                ? '已标记为拒绝；清理预览默认建议隔离保留 7 日。'
                : '已取消手动评价。',
        }
      }
      if (action === 'applyCleanup') {
        const current = now()
        loadStateSafely(current)
        const snapshot = await buildSnapshot(root, studio, current)
        return withHouseLock(root, () => {
          const latest = loadState(root)
          recoverHouseOperations(root, latest, current)
          const plan = buildCleanupPlan(root, snapshot, latest, current)
          const result = applyCleanupLocked(root, latest, snapshot, plan, data.ids, data.planId, current)
          return { ...result, cleanup: buildCleanupPlan(root, snapshot, latest, current) }
        })
      }
      if (action === 'expire') {
        const current = now()
        loadStateSafely(current)
        const snapshot = await buildSnapshot(root, studio, current)
        return withHouseLock(root, () => {
          const latest = loadState(root)
          recoverHouseOperations(root, latest, current)
          const plan = buildCleanupPlan(root, snapshot, latest, current)
          const result = expireLocked(root, latest, plan, data.ids, data.planId, current)
          return { ...result, cleanup: buildCleanupPlan(root, snapshot, latest, current) }
        })
      }
      if (action === 'restore') {
        const current = now()
        const snapshot = await buildSnapshot(root, studio, current)
        return withHouseLock(root, () => {
          const state = loadState(root)
          recoverHouseOperations(root, state, current)
          return restoreLocked(root, state, snapshot, data.id, current)
        })
      }
      throw Error('不支持的屋务操作')
    } catch (error) {
      throw Error(safeMessage(error))
    }
  }

  function close() {
    closed = true
    clearAutomationTimer()
  }

  const initialConfig = loadHouseConfig(root)
  if (initialConfig.ok && initialConfig.config.enabled) {
    try {
      withHouseLock(root, () => {
        const state = loadState(root)
        const current = now()
        recoverHouseOperations(root, state, current)
        if (!state.automation.baselineAt) {
          state.automation.baselineAt = current
          saveState(root, state, current)
        }
      })
    } catch {}
  }
  configureAutomationTimer(initialConfig, true)

  return { handle, close }
}
