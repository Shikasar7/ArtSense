import crypto from 'node:crypto'
import {lookup as lookupHost} from 'node:dns/promises'
import fs from 'node:fs'
import {isIP} from 'node:net'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  commitWorkflowBundle,
  detectFormat,
  hashWorkflow,
  importWorkflowValue,
  listWorkflowIds,
  parseWorkflowBundle,
  pathsOf,
  readEntry,
  sanitizeId,
} from '../engine/workflow.js'
import {publicHttpsSource} from './author-library.mjs'
import {scanModels as scanModelFiles} from './p2-scan.mjs'

const STORE_VERSION = 1
const ADMIN_DIRECTORY = 'v2-admin'
const PLAN_TTL_MS = 30 * 60 * 1000
const RESERVE_BYTES = 32 * 1024 * 1024
const MAX_STORE_BYTES = 8 * 1024 * 1024
const MAX_WORKFLOW_BYTES = 16 * 1024 * 1024
const MAX_SKILL_BYTES = 16 * 1024 * 1024
const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024
const MAX_NETWORK_BYTES = 256 * 1024
const MAX_INBOX_FILES = 300
const MAX_SKIP_INBOX = new Set(['thumbs.db', 'desktop.ini'])
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g
const PATH_LIKE = /(?:\b[a-z]:[\\/]|\\\\|(?:^|[\s"'`(])\/[^\s"'<>|，。；;:]+|(?:^|[\s"'`(])\.\.[\\/])/i
const MODEL_EXTENSIONS = new Set(['.safetensors'])
const WORKFLOW_JSON_EXTENSIONS = new Set(['.json'])
const SKILL_EXTENSIONS = new Set(['.md', '.txt', '.json', '.yaml', '.yml'])
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const DTYPE_BYTES = new Map([
  ['BOOL', 1],
  ['U8', 1],
  ['I8', 1],
  ['F8_E5M2', 1],
  ['F8_E4M3', 1],
  ['F8_E4M3FN', 1],
  ['F8_E8M0', 1],
  ['I16', 2],
  ['U16', 2],
  ['F16', 2],
  ['BF16', 2],
  ['I32', 4],
  ['U32', 4],
  ['F32', 4],
  ['I64', 8],
  ['U64', 8],
  ['F64', 8],
])

class AdminError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AdminError'
  }
}

function reject(message) {
  throw new AdminError(message)
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function own(source, key) {
  return source != null && Object.prototype.hasOwnProperty.call(source, key)
}

function comparablePath(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isWithin(parent, child, allowEqual = false) {
  const relative = path.relative(comparablePath(parent), comparablePath(child))
  if (relative === '') return allowEqual
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function sha256Text(value) {
  return sha256Buffer(Buffer.from(String(value), 'utf8'))
}

function randomId(prefix = '') {
  return `${prefix}${crypto.randomBytes(12).toString('hex')}`
}

function hashFile(file) {
  const descriptor = fs.openSync(file, 'r')
  try {
    const before = fs.fstatSync(descriptor)
    if (!before.isFile()) reject('只能读取普通文件')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    const hash = crypto.createHash('sha256')
    let position = 0
    while (position < before.size) {
      const wanted = Math.min(buffer.length, before.size - position)
      const read = fs.readSync(descriptor, buffer, 0, wanted, position)
      if (read <= 0) reject('文件在读取期间发生变化')
      hash.update(buffer.subarray(0, read))
      position += read
    }
    const after = fs.fstatSync(descriptor)
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      reject('文件在读取期间发生变化')
    }
    return {hash: hash.digest('hex'), size: before.size}
  } finally {
    fs.closeSync(descriptor)
  }
}

function safeText(value, limit = 160) {
  if (typeof value !== 'string') return ''
  let text = value.normalize('NFC').replace(INVISIBLE, '').replace(CONTROL, ' ')
  text = text
    .replace(/\b[a-z]:[\\/][^\s"'<>|，。；;]*/gi, '［路径已隐藏］')
    .replace(/\\\\[^\s"'<>|，。；;]*/g, '［路径已隐藏］')
    .replace(/(^|[\s"'`(])\/[^\s"'<>|，。；;]*/g, '$1［路径已隐藏］')
    .replace(/(^|[\s"'`(])\.\.[\\/][^\s"'<>|，。；;]*/g, '$1［路径已隐藏］')
    .replace(/\s+/g, ' ')
    .trim()
  return [...text].slice(0, limit).join('').trim()
}

function cleanField(value, limit) {
  if (typeof value !== 'string') return ''
  const text = value.normalize('NFC').replace(INVISIBLE, '').replace(/\0/g, '').replace(/\r\n?/g, '\n').trim()
  if (CONTROL.test(text.replace(/\n/g, ''))) reject('资料文本包含无效控制字符')
  return [...text].slice(0, limit).join('').trim()
}

function safeError(error, fallback = '资源管理员操作失败，请稍后重试') {
  if (error instanceof AdminError && error.message && !PATH_LIKE.test(error.message)) return error.message
  return fallback
}

function adminPaths(root) {
  const directory = path.join(root, ADMIN_DIRECTORY)
  return {
    root,
    directory,
    inbox: path.join(directory, 'inbox'),
    archive: path.join(directory, 'archive'),
    staging: path.join(directory, 'staging'),
    manifest: path.join(directory, 'manifest.json'),
    metadata: path.join(directory, 'metadata.json'),
    plans: path.join(directory, 'plans.json'),
    removed: path.join(directory, 'removed.json'),
    audit: path.join(directory, 'audit.jsonl'),
  }
}

function ensureDirectory(directory) {
  fs.mkdirSync(directory, {recursive: true})
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory()) reject('目标位置不是目录')
}

function ensureAdminDirectories(paths) {
  ensureDirectory(paths.directory)
  ensureDirectory(paths.inbox)
  ensureDirectory(paths.archive)
  ensureDirectory(paths.staging)
}

function readJsonStore(file, fallback) {
  let stat
  try {
    stat = fs.lstatSync(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    return fallback
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_STORE_BYTES) return fallback
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    return value
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  ensureDirectory(path.dirname(file))
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {encoding: 'utf8', flag: 'wx'})
  try {
    fs.renameSync(temporary, file)
  } catch (error) {
    try {
      fs.unlinkSync(temporary)
    } catch {}
    throw error
  }
}

function parseModelRoots(root) {
  const file = path.join(root, 'model-roots.json')
  if (!fs.existsSync(file)) {
    return {exists: false, valid: true, issue: '', roots: {base: [], lora: []}}
  }
  let data
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return {exists: true, valid: false, issue: '模型根配置不是有效的 JSON', roots: {base: [], lora: []}}
  }
  if (!isRecord(data) || Object.keys(data).some(key => !['base', 'lora'].includes(key))
    || !['base', 'lora'].every(key => Array.isArray(data[key]))
    || ['base', 'lora'].some(key => data[key].some(item => typeof item !== 'string' || !item.trim() || item.includes('\0')))) {
    return {exists: true, valid: false, issue: '模型根配置必须仅包含有效的 base 与 lora 目录数组', roots: {base: [], lora: []}}
  }
  const roots = {}
  for (const kind of ['base', 'lora']) {
    roots[kind] = data[kind].map((directory, index) => {
      const absolute = path.resolve(root, directory)
      return {
        kind,
        index,
        label: `${kind === 'base' ? '底模' : 'LoRA'}目录 ${index + 1}`,
        absolute,
        token: sha256Text(`resource-root:${comparablePath(absolute)}`).slice(0, 24),
      }
    })
  }
  return {exists: true, valid: true, issue: '', roots}
}

function strictModelRoots(root) {
  const config = parseModelRoots(root)
  if (!config.valid) reject(config.issue || '模型根配置无效')
  return config
}

function publicRoots(config) {
  return {
    base: config.roots.base.map(item => ({kind: item.kind, index: item.index, label: item.label})),
    lora: config.roots.lora.map(item => ({kind: item.kind, index: item.index, label: item.label})),
  }
}

function sanitizeRelativeName(value, {allowSubdirectories = false, requireFile = true} = {}) {
  if (typeof value !== 'string') reject('资源名称无效')
  const raw = value.normalize('NFC').trim()
  if (!raw || raw.length > 240 || CONTROL.test(raw)) reject('资源名称无效')
  const normalized = raw.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized)) reject('资源名称不能包含绝对路径')
  const parts = normalized.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) reject('资源名称不能包含路径穿越')
  if (!allowSubdirectories && parts.length !== 1) reject('资源名称不能包含目录')
  if (requireFile && parts[parts.length - 1].endsWith('.')) reject('资源名称不能以点结尾')
  return parts.join('/')
}

function cleanFileName(value) {
  if (typeof value !== 'string') reject('文件名无效')
  const name = value.normalize('NFC').trim()
  if (!name || [...name].length > 160 || CONTROL.test(name)
    || /[<>:"/\\|?*]/.test(name) || name.startsWith('.') || name.endsWith('.') || name.endsWith(' ')) {
    reject('文件名无效或包含不安全字符')
  }
  if (WINDOWS_RESERVED.test(name)) reject('文件名使用了系统保留名称')
  return name
}

function cleanSkillId(value) {
  if (typeof value !== 'string') reject('Skill 名称无效')
  const cleaned = value.normalize('NFC').trim().replace(/\.(?:zip|md)$/i, '')
  if (!cleaned || [...cleaned].length > 64 || CONTROL.test(cleaned)) reject('Skill 名称无效')
  const id = sanitizeId(cleaned)
  if (!id || id.startsWith('.') || WINDOWS_RESERVED.test(id)) reject('Skill 名称无效')
  return id
}

function cleanWorkflowId(value) {
  if (typeof value !== 'string') reject('工作流名称无效')
  const cleaned = value.normalize('NFC').trim()
  if (!cleaned || [...cleaned].length > 80 || CONTROL.test(cleaned) || /[/\\]/.test(cleaned)) {
    reject('工作流名称无效')
  }
  const id = sanitizeId(cleaned)
  if (!id || id.startsWith('.') || WINDOWS_RESERVED.test(id)) reject('工作流名称无效')
  return id
}

function fileExtension(name) {
  const lower = name.toLowerCase()
  if (lower.endsWith('.cwb.zip')) return '.cwb.zip'
  return path.extname(lower)
}

function categoryFromName(name) {
  const extension = fileExtension(name)
  if (extension === '.safetensors') return 'model'
  if (extension === '.json' || extension === '.cwb.zip') return 'workflow'
  if (extension === '.zip' || extension === '.md') return 'skill'
  return 'unsupported'
}

function versionedFileName(name, attempt) {
  const extension = name.toLowerCase().endsWith('.cwb.zip') ? name.slice(-8) : path.extname(name)
  const stem = name.slice(0, name.length - extension.length)
  const base = stem.replace(/(?:[-_. ]v\d+)$/i, '')
  return `${base}-v${attempt}${extension}`
}

function versionedId(id, attempt) {
  return `${id.replace(/(?:-v\d+)$/i, '')}-v${attempt}`
}

function cleanModelName(value) {
  const name = cleanFileName(value)
  if (!MODEL_EXTENSIONS.has(fileExtension(name))) reject('模型仅支持 .safetensors 文件')
  return name
}

function sanitizeWorkflowFields(value) {
  if (!isRecord(value)) return {}
  const triggers = Array.isArray(value.triggers)
    ? value.triggers.filter(item => typeof item === 'string').map(item => safeText(item, 64)).filter(Boolean).slice(0, 16)
    : []
  const sourceRaw = typeof value.source === 'string' ? value.source.trim() : ''
  const source = sourceRaw ? publicHttpsSource(sourceRaw) : ''
  if (sourceRaw && !source) reject('资料来源仅支持公开 HTTPS 地址')
  return {
    title: safeText(value.title, 160),
    author: safeText(value.author, 160),
    version: safeText(value.version, 120),
    source,
    notes: safeText(value.notes, 1000),
    triggers,
  }
}

function loadManifest(root) {
  const value = readJsonStore(adminPaths(root).manifest, null)
  if (!isRecord(value) || value.version !== STORE_VERSION || !Array.isArray(value.items)) return null
  return value
}

function loadMetadata(root) {
  const value = readJsonStore(adminPaths(root).metadata, null)
  if (!isRecord(value) || value.version !== STORE_VERSION) {
    return {version: STORE_VERSION, entries: {}, verifications: {}}
  }
  return {
    version: STORE_VERSION,
    entries: isRecord(value.entries) ? value.entries : {},
    verifications: isRecord(value.verifications) ? value.verifications : {},
  }
}

function loadPlans(root) {
  const value = readJsonStore(adminPaths(root).plans, null)
  if (!isRecord(value) || value.version !== STORE_VERSION || !isRecord(value.plans)) {
    return {version: STORE_VERSION, plans: {}}
  }
  return value
}

function loadRemoved(root) {
  const value = readJsonStore(adminPaths(root).removed, null)
  if (!isRecord(value) || value.version !== STORE_VERSION || !Array.isArray(value.items)) {
    return {version: STORE_VERSION, items: []}
  }
  return value
}

function fingerprintKey(item) {
  return `${item.kind}:${item.fingerprint}`
}

function publicMetadata(entry) {
  if (!isRecord(entry)) return null
  try {
    const fields = sanitizeWorkflowFields(entry.fields)
    if (!fields.title && !fields.author && !fields.version && !fields.source && !fields.notes && !fields.triggers.length) return null
    return {...fields, updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : ''}
  } catch {
    return null
  }
}

function publicVerification(entry) {
  if (!isRecord(entry) || entry.status !== 'verified') return null
  const url = publicHttpsSource(entry.url)
  if (!url) return null
  return {
    status: 'verified',
    url,
    verifiedAt: typeof entry.verifiedAt === 'string' ? entry.verifiedAt : '',
    excerpt: safeText(entry.excerpt, 500),
  }
}

function appendAudit(root, event) {
  try {
    const paths = adminPaths(root)
    ensureDirectory(paths.directory)
    const line = JSON.stringify({
      at: new Date().toISOString(),
      action: safeText(event.action, 48),
      target: safeText(event.target, 160),
      result: safeText(event.result, 160),
      summary: safeText(event.summary, 240),
    })
    fs.appendFileSync(paths.audit, `${line}\n`, 'utf8')
  } catch {}
}

function readAudit(root, limit = 80) {
  try {
    const lines = fs.readFileSync(adminPaths(root).audit, 'utf8').split(/\r?\n/).filter(Boolean)
    return lines.slice(-limit).reverse().flatMap(line => {
      try {
        const entry = JSON.parse(line)
        return isRecord(entry) ? [entry] : []
      } catch {
        return []
      }
    })
  } catch {
    return []
  }
}

function walkFiles(root, base = root, depth = 0, output = []) {
  if (depth > 4 || output.length >= MAX_INBOX_FILES) return output
  let entries
  try {
    entries = fs.readdirSync(base, {withFileTypes: true})
  } catch {
    return output
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    if (output.length >= MAX_INBOX_FILES) break
    if (MAX_SKIP_INBOX.has(entry.name.toLowerCase())) continue
    const absolute = path.join(base, entry.name)
    let stat
    try {
      stat = fs.lstatSync(absolute)
    } catch {
      continue
    }
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      walkFiles(root, absolute, depth + 1, output)
      continue
    }
    if (!stat.isFile()) continue
    const relative = path.relative(root, absolute).split(path.sep).join('/')
    output.push({absolute, relative, size: stat.size, modifiedAt: stat.mtime.toISOString()})
  }
  return output
}

function walkFilesStrict(root, {maxFiles = 2000, maxDepth = 16} = {}) {
  const output = []
  function visit(base, depth) {
    if (depth > maxDepth) reject('Skill 目录层级超过安全上限')
    let entries
    try {
      entries = fs.readdirSync(base, {withFileTypes: true})
    } catch {
      reject('Skill 目录不可读')
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const absolute = path.join(base, entry.name)
      let stat
      try {
        stat = fs.lstatSync(absolute)
      } catch {
        reject('Skill 目录包含不可读条目')
      }
      if (stat.isSymbolicLink()) reject('Skill 目录包含符号链接，无法安全归档')
      if (stat.isDirectory()) {
        visit(absolute, depth + 1)
        continue
      }
      if (!stat.isFile()) reject('Skill 目录包含特殊文件，无法安全归档')
      output.push({absolute, size: stat.size, modifiedAt: stat.mtime.toISOString()})
      if (output.length > maxFiles) reject('Skill 目录文件数量超过安全上限')
    }
  }
  visit(root, 0)
  return output
}

function statTokenOf(stat) {
  if (!stat?.isFile?.() || stat.isSymbolicLink?.()) return ''
  return sha256Text(`${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.birthtimeNs}:${stat.ino}:${stat.dev}`).slice(0, 24)
}

function fileStatToken(file) {
  try {
    return statTokenOf(fs.lstatSync(file, {bigint: true}))
  } catch {
    return ''
  }
}

function modelFileIdentity(file, canonicalRoot) {
  try {
    const real = fs.realpathSync.native(file)
    if (!isWithin(canonicalRoot, real)) return null
    const stat = fs.statSync(real, {bigint: true})
    const statToken = statTokenOf(stat)
    if (!statToken) return null
    return {size: Number(stat.size), statToken}
  } catch {
    return null
  }
}

function bundleStatToken(files) {
  const tokens = []
  for (const file of files) {
    const token = fileStatToken(file)
    if (token) tokens.push(`${path.basename(file)}:${token}`)
  }
  return sha256Text(tokens.sort().join('|')).slice(0, 24)
}

function workflowStatToken(workflows, workflowId) {
  if (!workflowFilesAreRegular(workflows, workflowId)) return ''
  const files = pathsOf(workflows, workflowId)
  return bundleStatToken([files.workflow, files.schema, files.meta, files.skill])
}

function workflowFilesAreRegular(workflows, workflowId) {
  const files = pathsOf(workflows, workflowId)
  for (const file of [files.workflow, files.schema, files.meta, files.skill]) {
    let stat
    try {
      stat = fs.lstatSync(file)
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      return false
    }
    if (!stat.isFile() || stat.isSymbolicLink()) return false
  }
  return true
}

function directoryStatToken(directory) {
  const tokens = []
  for (const entry of walkFiles(directory)) {
    const token = fileStatToken(entry.absolute)
    if (token) tokens.push(`${entry.relative}:${token}`)
  }
  return sha256Text(tokens.sort().join('|')).slice(0, 24)
}

function inboxItems(root) {
  const paths = adminPaths(root)
  let inboxStat
  try {
    inboxStat = fs.lstatSync(paths.inbox)
  } catch {
    return []
  }
  if (!inboxStat.isDirectory() || inboxStat.isSymbolicLink()) return []
  const items = []
  for (const entry of walkFiles(paths.inbox)) {
    let safeRelative
    try {
      safeRelative = sanitizeRelativeName(entry.relative, {allowSubdirectories: true})
    } catch {
      continue
    }
    const category = categoryFromName(safeRelative)
    items.push({
      id: sha256Text(`inbox:${safeRelative}`).slice(0, 24),
      name: safeRelative,
      baseName: path.posix.basename(safeRelative),
      size: entry.size,
      modifiedAt: entry.modifiedAt,
      detected: category,
      supported: category !== 'unsupported',
    })
  }
  return items
}

function resolveInboxItem(root, sourceId, expectedCategory = '') {
  if (typeof sourceId !== 'string' || !/^[0-9a-f]{24}$/.test(sourceId)) reject('收件箱资源编号无效')
  const item = inboxItems(root).find(row => row.id === sourceId)
  if (!item) reject('收件箱中未找到该资源')
  if (expectedCategory) {
    const compatible = expectedCategory === 'base' || expectedCategory === 'lora'
      ? item.detected === 'model'
      : expectedCategory === 'workflow'
        ? item.detected === 'workflow'
        : expectedCategory === 'skill'
          ? item.detected === 'skill'
          : false
    if (!compatible) reject('资源类型与收件箱文件不匹配')
  }
  const paths = adminPaths(root)
  let inboxStat
  try {
    inboxStat = fs.lstatSync(paths.inbox)
  } catch {
    reject('收件箱目录不可读')
  }
  if (!inboxStat.isDirectory() || inboxStat.isSymbolicLink()) reject('收件箱目录无效')
  const realBase = fs.realpathSync.native(paths.inbox)
  const absolute = path.resolve(paths.inbox, ...item.name.split('/'))
  let real
  try {
    real = fs.realpathSync.native(absolute)
  } catch {
    reject('收件箱资源不可读')
  }
  if (!isWithin(realBase, real)) reject('收件箱资源超出安全目录')
  let stat
  try {
    stat = fs.lstatSync(absolute)
  } catch {
    reject('收件箱资源不可读')
  }
  if (!stat.isFile() || stat.isSymbolicLink()) reject('收件箱资源必须是普通文件')
  return {...item, absolute, real, stat}
}

function validateSafetensors(file) {
  let descriptor
  try {
    descriptor = fs.openSync(file, 'r')
    const stat = fs.fstatSync(descriptor)
    if (!stat.isFile() || stat.size < 10) reject('模型文件不是有效的 safetensors')
    const prefix = Buffer.allocUnsafe(8)
    if (fs.readSync(descriptor, prefix, 0, 8, 0) !== 8) reject('模型文件不是有效的 safetensors')
    const headerLengthBig = prefix.readBigUInt64LE(0)
    if (headerLengthBig <= 0n || headerLengthBig > 16n * 1024n * 1024n
      || headerLengthBig > BigInt(stat.size - 8)) reject('模型文件头大小无效')
    const headerLength = Number(headerLengthBig)
    const headerBytes = Buffer.allocUnsafe(headerLength)
    let offset = 0
    while (offset < headerLength) {
      const read = fs.readSync(descriptor, headerBytes, offset, headerLength - offset, 8 + offset)
      if (read <= 0) reject('模型文件头不完整')
      offset += read
    }
    let header
    try {
      header = JSON.parse(headerBytes.toString('utf8'))
    } catch {
      reject('模型文件头不是有效 JSON')
    }
    if (!isRecord(header)) reject('模型文件头结构无效')
    const dataBytes = stat.size - 8 - headerLength
    const ranges = []
    for (const [key, descriptorValue] of Object.entries(header)) {
      if (key === '__metadata__') continue
      if (!isRecord(descriptorValue) || !DTYPE_BYTES.has(descriptorValue.dtype)
        || !Array.isArray(descriptorValue.shape) || !Array.isArray(descriptorValue.data_offsets)
        || descriptorValue.data_offsets.length !== 2) reject('模型张量描述无效')
      const [start, end] = descriptorValue.data_offsets
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > dataBytes) {
        reject('模型张量范围无效')
      }
      ranges.push([start, end])
    }
    if (!ranges.length) reject('模型文件不包含有效张量')
    ranges.sort((left, right) => left[0] - right[0] || left[1] - right[1])
    let cursor = 0
    for (const [start, end] of ranges) {
      if (start !== cursor) reject('模型张量数据不连续')
      cursor = end
    }
    if (cursor !== dataBytes) reject('模型数据长度与文件大小不一致')
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor)
  }
}

function crc32(buffer) {
  let crc = -1
  for (let index = 0; index < buffer.length; index += 1) {
    crc ^= buffer[index]
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return (crc ^ -1) >>> 0
}

function safeZipPath(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) reject('压缩包包含非法路径')
  const normalized = raw.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized)) reject('压缩包不允许绝对路径')
  if (normalized.length > 240) reject('压缩包内路径过长')
  const directory = normalized.endsWith('/')
  const parts = normalized.replace(/\/+$/, '').split('/')
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..')) reject('压缩包包含路径穿越')
  if (parts.some(part => /[<>:"|?*]/.test(part) || /[ .]$/.test(part) || WINDOWS_RESERVED.test(part))) {
    reject('压缩包包含不安全的文件名')
  }
  return directory ? '' : parts.join('/')
}

function readZip(buffer, {maxEntries = 200, maxEntryBytes = MAX_SKILL_FILE_BYTES, maxTotalBytes = MAX_SKILL_BYTES} = {}) {
  if (buffer.length < 22) reject('压缩包不完整')
  let eocd = -1
  const minOffset = Math.max(0, buffer.length - 22 - 65535)
  for (let index = buffer.length - 22; index >= minOffset; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index
      break
    }
  }
  if (eocd < 0) reject('不是有效的 ZIP 压缩包')
  const totalEntries = buffer.readUInt16LE(eocd + 10)
  if (totalEntries <= 0 || totalEntries > maxEntries) reject('压缩包文件数量无效')
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  if (centralOffset + centralSize > buffer.length) reject('压缩包目录越界')
  const entries = []
  const names = new Set()
  let position = centralOffset
  let total = 0
  for (let index = 0; index < totalEntries; index += 1) {
    if (position + 46 > buffer.length || buffer.readUInt32LE(position) !== 0x02014b50) reject('压缩包目录损坏')
    const flags = buffer.readUInt16LE(position + 8)
    if ((flags & 1) !== 0) reject('不支持加密压缩包')
    const method = buffer.readUInt16LE(position + 10)
    const expectedCrc = buffer.readUInt32LE(position + 16)
    const compressedSize = buffer.readUInt32LE(position + 20)
    const uncompressedSize = buffer.readUInt32LE(position + 24)
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) reject('不支持 ZIP64 压缩包')
    const nameLength = buffer.readUInt16LE(position + 28)
    const extraLength = buffer.readUInt16LE(position + 30)
    const commentLength = buffer.readUInt16LE(position + 32)
    const madeBy = buffer.readUInt16LE(position + 4)
    const externalAttributes = buffer.readUInt32LE(position + 38)
    const localOffset = buffer.readUInt32LE(position + 42)
    if (position + 46 + nameLength + extraLength + commentLength > buffer.length) reject('压缩包目录越界')
    const rawName = buffer.subarray(position + 46, position + 46 + nameLength).toString('utf8')
    position += 46 + nameLength + extraLength + commentLength
    const safeName = safeZipPath(rawName)
    if (!safeName) continue
    if ((madeBy >> 8) === 3 && ((externalAttributes >>> 16) & 0o170000) === 0o120000) reject('压缩包不允许符号链接')
    if (names.has(safeName)) reject('压缩包包含重复文件')
    names.add(safeName)
    if (uncompressedSize > maxEntryBytes) reject('压缩包内单个文件过大')
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) reject('压缩包文件头损坏')
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    if (dataStart + compressedSize > buffer.length) reject('压缩包文件数据截断')
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize)
    let data
    try {
      if (method === 0) data = Buffer.from(compressed)
      else if (method === 8) data = zlib.inflateRawSync(compressed, {maxOutputLength: maxEntryBytes})
      else reject('压缩包包含不支持的压缩方式')
    } catch (error) {
      if (error instanceof AdminError) throw error
      reject('压缩包解压失败')
    }
    if (data.length !== uncompressedSize || data.length > maxEntryBytes) reject('压缩包文件大小不一致')
    if (expectedCrc !== 0 && crc32(data) !== expectedCrc) reject('压缩包文件校验失败')
    total += data.length
    if (total > maxTotalBytes) reject('压缩包解压后总大小超过上限')
    entries.push({name: safeName, data})
  }
  return entries
}

function validateTextEntry(name, data) {
  const extension = path.extname(name).toLowerCase()
  if (!SKILL_EXTENSIONS.has(extension)) reject('Skill 仅允许 Markdown、文本、JSON 或 YAML 文件')
  if (data.includes(0)) reject('Skill 文件不能包含二进制内容')
  const text = data.toString('utf8')
  if (text.includes('\ufffd')) reject('Skill 文件不是有效的 UTF-8 文本')
  if (extension === '.json') {
    try {
      JSON.parse(text)
    } catch {
      reject('Skill 包含无效 JSON 文件')
    }
  }
  return text
}

function skillFingerprint(files) {
  const hash = crypto.createHash('sha256')
  for (const file of [...files].sort((left, right) => left.name.localeCompare(right.name))) {
    hash.update(file.name)
    hash.update('\0')
    hash.update(sha256Buffer(file.data))
    hash.update('\n')
  }
  return hash.digest('hex')
}

function normalizeSkillEntries(rawEntries, sourceName) {
  const filtered = rawEntries.filter(entry => {
    const parts = entry.name.split('/')
    return parts[0] !== '__MACOSX' && path.posix.basename(entry.name) !== '.DS_Store'
  })
  if (!filtered.length) reject('Skill 压缩包没有可用文件')
  const skillFiles = filtered.filter(entry => path.posix.basename(entry.name) === 'SKILL.md')
  if (skillFiles.length !== 1) reject('Skill 必须且只能包含一个 SKILL.md')
  const skillName = skillFiles[0].name
  const prefix = skillName.includes('/') ? `${skillName.slice(0, skillName.indexOf('/'))}/` : ''
  let files
  if (prefix) {
    if (filtered.some(entry => !entry.name.startsWith(prefix))) reject('Skill 压缩包包含多个顶层目录')
    files = filtered.map(entry => ({name: entry.name.slice(prefix.length), data: entry.data}))
  } else {
    files = filtered.map(entry => ({name: entry.name, data: entry.data}))
  }
  const seen = new Set()
  for (const file of files) {
    const safeName = sanitizeRelativeName(file.name, {allowSubdirectories: true})
    if (seen.has(safeName)) reject('Skill 包含重复文件')
    seen.add(safeName)
    validateTextEntry(safeName, file.data)
  }
  if (!seen.has('SKILL.md')) reject('Skill 缺少根目录 SKILL.md')
  const fallback = path.posix.basename(sourceName).replace(/\.(?:zip|md)$/i, '')
  const suggestedName = prefix ? prefix.slice(0, -1) : fallback
  return {files, suggestedName, fingerprint: skillFingerprint(files)}
}

function readSkillSource(file, fileName) {
  const extension = fileExtension(fileName)
  if (extension === '.md') {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_SKILL_FILE_BYTES) {
      reject('Skill Markdown 文件大小无效')
    }
    const data = fs.readFileSync(file)
    validateTextEntry('SKILL.md', data)
    const files = [{name: 'SKILL.md', data}]
    return {
      files,
      suggestedName: path.posix.basename(fileName).replace(/\.md$/i, ''),
      fingerprint: skillFingerprint(files),
    }
  }
  if (extension !== '.zip') reject('Skill 仅支持 .zip 或 .md')
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_SKILL_BYTES) reject('Skill 压缩包大小无效')
  const entries = readZip(fs.readFileSync(file), {
    maxEntries: 200,
    maxEntryBytes: MAX_SKILL_FILE_BYTES,
    maxTotalBytes: MAX_SKILL_BYTES,
  })
  return normalizeSkillEntries(entries, fileName)
}

function normalizeModelReference(value) {
  return typeof value === 'string' ? value.trim().replaceAll('\\', '/') : ''
}

function modelReferenceKind(kind) {
  if (kind === 'lora') return 'lora'
  if (kind === 'checkpoint' || kind === 'diffusion' || kind === 'base') return 'base'
  return ''
}

function inventoryModelName(name) {
  if (typeof name !== 'string' || !name.trim()) return '未命名模型'
  const normalized = normalizeModelReference(name)
  const absolute = normalized.startsWith('/') || /^[a-z]:/i.test(normalized)
  const parts = normalized.split('/').filter(part => part && part !== '.' && part !== '..')
  if (!parts.length) return '未命名模型'
  return absolute ? parts[parts.length - 1] : parts.join('/')
}

function scanSkillDirectories(root) {
  const base = path.join(root, 'skills')
  const output = []
  const issues = []
  let realBase
  try {
    const stat = fs.lstatSync(base)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return {items: output, issues}
    realBase = fs.realpathSync.native(base)
  } catch {
    return {items: output, issues}
  }
  let entries
  try {
    entries = fs.readdirSync(base, {withFileTypes: true})
  } catch {
    return {items: output, issues: [{code: 'skill_scan_failed', message: 'Skill 目录不可读'}]}
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const directory = path.join(base, entry.name)
    let realDirectory
    try {
      realDirectory = fs.realpathSync.native(directory)
    } catch {
      continue
    }
    if (!isWithin(realBase, realDirectory)) {
      issues.push({code: 'skill_directory_escape', message: '已跳过超出 Skill 根的目录'})
      continue
    }
    const files = []
    let totalSize = 0
    let invalid = null
    for (const item of walkFiles(directory)) {
      const relative = path.relative(directory, item.absolute).split(path.sep).join('/')
      try {
        const real = fs.realpathSync.native(item.absolute)
        if (!isWithin(realDirectory, real)) continue
        const safeName = sanitizeRelativeName(relative, {allowSubdirectories: true})
        const extension = path.extname(safeName).toLowerCase()
        if (!SKILL_EXTENSIONS.has(extension)) continue
        if (item.size > MAX_SKILL_FILE_BYTES) {
          invalid = {code: 'skill_too_large', message: 'Skill 文本文件超过大小上限，已跳过'}
          break
        }
        const data = fs.readFileSync(item.absolute)
        validateTextEntry(safeName, data)
        totalSize += data.length
        if (totalSize > MAX_SKILL_BYTES) {
          invalid = {code: 'skill_too_large', message: 'Skill 目录总大小超过上限，已跳过'}
          break
        }
        files.push({name: safeName, data, size: data.length})
      } catch (error) {
        if (error instanceof AdminError) {
          invalid = {code: 'skill_invalid', message: 'Skill 包含不符合白名单的文本或 JSON，已跳过'}
          break
        }
      }
    }
    if (invalid) {
      issues.push({...invalid, name: safeText(entry.name, 80)})
      continue
    }
    if (!files.some(file => file.name === 'SKILL.md')) {
      issues.push({code: 'skill_invalid', name: safeText(entry.name, 80), message: '缺少 SKILL.md，已跳过'})
      continue
    }
    const fingerprint = skillFingerprint(files.map(file => ({name: file.name, data: file.data})))
    const size = files.reduce((sum, file) => sum + file.size, 0)
    output.push({
      id: `res_${sha256Text(`skill:${entry.name}`).slice(0, 24)}`,
      kind: 'skill',
      name: safeText(entry.name, 100),
      fingerprint,
      family: '',
      available: true,
      managed: true,
      source: 'directory',
      tags: [],
      triggerWords: [],
      size,
      statToken: directoryStatToken(directory),
      rootIndex: null,
      rootToken: '',
      relativeName: entry.name,
      workflowId: '',
      skillId: entry.name,
      files: files.length,
      dependencies: [],
      referencedBy: [],
    })
  }
  return {items: output, issues}
}

function stripBranchSuffix(value) {
  let text = value
  while (true) {
    const next = text.replace(/(?:[-_. ](?:base|refiner|dev|schnell|pro|turbo|max|mini|lite|fp8|fp16|bf16|full|standard))+$/i, '')
    if (next === text) return text
    text = next
  }
}

function stripVersionSuffix(value) {
  let text = value
  while (true) {
    const next = text.replace(/(?:[-_. ](?:v\d+(?:\.\d+)*|version[-_. ]?\d+|r\d+|final|latest|release|beta|alpha|rc\d*))+$/i, '')
    if (next === text) return text
    text = next
  }
}

function resourceStem(item) {
  const baseName = path.posix.basename(String(item.name || '').replaceAll('\\', '/'))
  const extension = fileExtension(baseName)
  const raw = (extension ? baseName.slice(0, baseName.length - extension.length) : baseName).toLowerCase()
  const branchBase = stripBranchSuffix(raw)
  const versionBase = stripVersionSuffix(raw)
  return {
    raw,
    branchBase,
    branchVariant: raw.slice(branchBase.length).replace(/^[-_. ]+/, ''),
    versionBase,
    versionVariant: raw.slice(versionBase.length).replace(/^[-_. ]+/, ''),
    stem: stripVersionSuffix(branchBase),
  }
}

async function buildInventory(ctx, previousManifest = loadManifest(ctx.root)) {
  const items = []
  const issues = []
  const rootConfig = parseModelRoots(ctx.root)
  if (!rootConfig.valid) issues.push({code: 'invalid_model_roots', message: rootConfig.issue})
  const hasModelRoots = rootConfig.valid && (rootConfig.roots.base.length > 0 || rootConfig.roots.lora.length > 0)
  if (hasModelRoots) {
    let scanned
    try {
      scanned = await scanModelFiles({
        base: rootConfig.roots.base.map(root => root.absolute),
        lora: rootConfig.roots.lora.map(root => root.absolute),
      })
    } catch {
      issues.push({code: 'model_scan_failed', message: '模型目录扫描失败，未读取或修改现有模型档案'})
      scanned = {models: [], warnings: []}
    }
    const warningCounts = new Map()
    for (const warning of scanned.warnings || []) {
      const code = typeof warning?.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(warning.code) ? warning.code : 'unknown'
      warningCounts.set(code, (warningCounts.get(code) || 0) + 1)
    }
    for (const [code, count] of [...warningCounts.entries()].sort()) {
      issues.push({code: `model_${code}`, count, message: `模型扫描提示：${code}（${count} 项）`})
    }
    const canonicalRoots = new Map()
    for (const model of scanned.models || []) {
      const roots = rootConfig.roots[model.kind] || []
      for (const absolute of model.paths || []) {
        const root = roots.find(candidate => isWithin(candidate.absolute, absolute))
        if (!root) continue
        const relative = path.relative(root.absolute, absolute).split(path.sep).join('/')
        let canonicalRoot = canonicalRoots.get(root.absolute)
        if (canonicalRoot === undefined) {
          try {
            canonicalRoot = fs.realpathSync.native(root.absolute)
          } catch {
            canonicalRoot = ''
          }
          canonicalRoots.set(root.absolute, canonicalRoot)
        }
        const identity = canonicalRoot ? modelFileIdentity(absolute, canonicalRoot) : null
        const id = `res_${sha256Text(`${model.kind}:${root.index}:${relative}`).slice(0, 24)}`
        items.push({
          id,
          kind: model.kind,
          name: safeText(relative, 240),
          fingerprint: model.sha256,
          family: safeText(model.family || 'unknown', 32),
          available: true,
          managed: true,
          source: ['metadata', 'manual', 'unknown'].includes(model.source) ? model.source : 'unknown',
          tags: Array.isArray(model.tags) ? model.tags.filter(tag => typeof tag === 'string').map(tag => safeText(tag, 48)).filter(Boolean).slice(0, 24) : [],
          triggerWords: Array.isArray(model.triggerWords) ? model.triggerWords.filter(word => typeof word === 'string').map(word => safeText(word, 64)).filter(Boolean).slice(0, 24) : [],
          size: identity?.size ?? null,
          statToken: identity?.statToken || '',
          rootIndex: root.index,
          rootToken: root.token,
          relativeName: relative,
          workflowId: '',
          skillId: '',
          dependencies: [],
          referencedBy: [],
        })
      }
    }
  } else {
    let listed = []
    try {
      if (typeof ctx.models === 'function') listed = ctx.models()
    } catch {
      issues.push({code: 'model_catalog_unreadable', message: '模型档案暂不可读'})
    }
    if (Array.isArray(listed)) {
      for (const model of listed) {
        if (!isRecord(model) || !['base', 'lora'].includes(model.kind) || typeof model.id !== 'string' || !/^[0-9a-f]{64}$/.test(model.id)) continue
        const name = inventoryModelName(model.name)
        const id = `res_${sha256Text(`catalog:${model.kind}:${model.id}:${name}`).slice(0, 24)}`
        items.push({
          id,
          kind: model.kind,
          name,
          fingerprint: model.id,
          family: safeText(model.family || 'unknown', 32),
          available: model.available === true,
          managed: false,
          source: ['metadata', 'manual', 'unknown'].includes(model.source) ? model.source : 'unknown',
          tags: Array.isArray(model.tags) ? model.tags.filter(tag => typeof tag === 'string').map(tag => safeText(tag, 48)).filter(Boolean).slice(0, 24) : [],
          triggerWords: Array.isArray(model.triggerWords) ? model.triggerWords.filter(word => typeof word === 'string').map(word => safeText(word, 64)).filter(Boolean).slice(0, 24) : [],
          size: null,
          statToken: '',
          rootIndex: null,
          rootToken: '',
          relativeName: '',
          workflowId: '',
          skillId: '',
          dependencies: [],
          referencedBy: [],
        })
      }
    }
  }

  const workflowIds = listWorkflowIds(ctx.workflows)
  for (const workflowId of workflowIds) {
    if (!workflowFilesAreRegular(ctx.workflows, workflowId)) {
      issues.push({code: 'invalid_workflow', name: safeText(workflowId, 120), message: '工作流文件不是普通文件或包含符号链接'})
      continue
    }
    const entry = readEntry(ctx.workflows, workflowId)
    if (!entry) {
      issues.push({code: 'invalid_workflow', name: safeText(workflowId, 120), message: '存在无效或格式不支持的工作流'})
      continue
    }
    const files = pathsOf(ctx.workflows, workflowId)
    let size = 0
    for (const file of [files.workflow, files.schema, files.meta, files.skill]) {
      try {
        const stat = fs.lstatSync(file)
        if (stat.isFile() && !stat.isSymbolicLink()) size += stat.size
      } catch {}
    }
    const item = {
      id: `res_${sha256Text(`workflow:${workflowId}`).slice(0, 24)}`,
      kind: 'workflow',
      name: safeText(workflowId, 120),
      fingerprint: entry.surface.workflowHash,
      family: safeText(entry.surface.family || '', 32),
      available: true,
      managed: true,
      source: 'workflow',
      tags: [],
      triggerWords: [],
      size,
      statToken: workflowStatToken(ctx.workflows, workflowId),
      rootIndex: null,
      rootToken: '',
      relativeName: `${workflowId}.json`,
      workflowId,
      skillId: '',
      hasSkill: Boolean(entry.skill),
      skillFingerprint: entry.skill ? sha256Text(entry.skill.content) : '',
      dependencies: [],
      referencedBy: [],
    }
    const modelItems = items.filter(row => row.kind === 'base' || row.kind === 'lora')
    const dependencyRows = []
    const seenDependencies = new Set()
    for (const declared of entry.surface.models || []) {
      const name = normalizeModelReference(declared?.name)
      if (!name) continue
      const kind = modelReferenceKind(declared?.kind)
      const matches = modelItems.filter(model => normalizeModelReference(model.name) === name
        && (!kind || model.kind === kind))
      const dependencyKey = `${kind}:${name}`
      if (seenDependencies.has(dependencyKey)) continue
      seenDependencies.add(dependencyKey)
      dependencyRows.push({
        kind: kind || 'any',
        name: safeText(name, 240),
        resolved: matches.length > 0,
        ids: matches.map(match => match.id),
      })
      for (const match of matches) {
        if (!match.referencedBy.includes(item.id)) match.referencedBy.push(item.id)
      }
    }
    item.dependencies = dependencyRows
    items.push(item)
  }

  const skills = scanSkillDirectories(ctx.root)
  items.push(...skills.items)
  issues.push(...skills.issues)
  const recognizedModelIds = new Set(items.filter(item => item.kind === 'base' || item.kind === 'lora').map(item => item.id))
  const ignoredModels = hasModelRoots
    ? statOnlyModelItems(rootConfig).filter(item => !recognizedModelIds.has(item.id))
    : []
  const recognizedSkillIds = new Set(items.filter(item => item.kind === 'skill').map(item => item.id))
  const ignoredSkills = statOnlySkillItems(ctx.root).filter(item => !recognizedSkillIds.has(item.id))

  const metadata = loadMetadata(ctx.root)
  for (const item of items) {
    const entry = metadata.entries[fingerprintKey(item)]
    item.metadata = publicMetadata(entry)
    item.verification = publicVerification(metadata.verifications[fingerprintKey(item)])
  }

  const itemMap = new Map(items.map(item => [item.id, item]))
  for (const item of items) {
    if (item.kind !== 'workflow') continue
    for (const dependency of item.dependencies) {
      for (const id of dependency.ids) {
        const target = itemMap.get(id)
        if (target && !target.referencedBy.includes(item.id)) target.referencedBy.push(item.id)
      }
    }
  }
  for (const item of items) {
    item.referencedBy = item.referencedBy.map(id => {
      const ref = itemMap.get(id)
      return ref ? {kind: ref.kind, id: ref.id, name: ref.name} : {kind: 'workflow', id, name: id}
    })
  }

  const previousItems = Array.isArray(previousManifest?.items) ? previousManifest.items : []
  const previousById = new Map(previousItems.map(item => [item.id, item]))
  const currentById = new Map(items.map(item => [item.id, item]))
  const missing = previousItems.filter(item => !currentById.has(item.id))
  const added = items.filter(item => !previousById.has(item.id))
  const modified = items.filter(item => previousById.has(item.id) && previousById.get(item.id).fingerprint !== item.fingerprint)
  const currentStems = items.map(item => ({item, stem: resourceStem(item)}))

  function classifyAdded(item) {
    const stem = resourceStem(item)
    const relatedBranch = missing.find(previous => {
      if (previous.kind !== item.kind) return false
      const prior = resourceStem(previous)
      return prior.branchBase === stem.branchBase && prior.branchVariant !== stem.branchVariant
    })
    if (relatedBranch) return {type: 'suspected-branch', related: relatedBranch.name, reason: '相近主干出现不同分支后缀'}
    const relatedVersion = missing.find(previous => {
      if (previous.kind !== item.kind) return false
      const prior = resourceStem(previous)
      return prior.versionBase === stem.versionBase && prior.versionVariant !== stem.versionVariant
    })
    if (relatedVersion) return {type: 'suspected-version', related: relatedVersion.name, reason: '相近主干出现不同版本后缀或新指纹'}
    const sibling = currentStems.find(row => row.item.id !== item.id
      && row.item.kind === item.kind
      && row.stem.branchBase === stem.branchBase
      && row.stem.branchVariant !== stem.branchVariant)
    if (sibling) return {type: 'suspected-branch', related: sibling.item.name, reason: '同类资源中存在疑似并行分支'}
    const siblingVersion = currentStems.find(row => row.item.id !== item.id
      && row.item.kind === item.kind
      && row.stem.versionBase === stem.versionBase
      && row.stem.versionVariant !== stem.versionVariant)
    if (siblingVersion) return {type: 'suspected-version', related: siblingVersion.item.name, reason: '同类资源中存在疑似版本迁移'}
    return {type: 'new', related: '', reason: '新发现的资源'}
  }

  const changes = []
  for (const item of added) {
    const classification = classifyAdded(item)
    changes.push({
      type: classification.type,
      kind: item.kind,
      id: item.id,
      name: item.name,
      linkedTo: classification.related,
      reason: classification.reason,
    })
  }
  for (const item of modified) {
    const previous = previousById.get(item.id)
    changes.push({
      type: 'modified',
      kind: item.kind,
      id: item.id,
      name: item.name,
      linkedTo: previous.name === item.name ? '' : previous.name,
      previousFingerprint: previous.fingerprint,
      fingerprint: item.fingerprint,
      reason: '同一路径的内容指纹已变化，按疑似版本迁移处理，不沿用旧资料或本机实测结论',
    })
  }
  for (const item of missing) {
    changes.push({type: 'missing', kind: item.kind, id: item.id, name: item.name, linkedTo: '', reason: '上次清单存在，本次扫描未发现'})
  }

  const branchGroups = []
  const groupedBranches = new Map()
  for (const row of currentStems) {
    const key = `${row.item.kind}:${row.stem.branchBase}`
    const list = groupedBranches.get(key) || []
    list.push(row)
    groupedBranches.set(key, list)
  }
  for (const [key, rows] of groupedBranches) {
    const variants = new Set(rows.map(row => row.stem.branchVariant))
    if (rows.length > 1 && variants.size > 1) {
      branchGroups.push({
        kind: rows[0].item.kind,
        stem: rows[0].stem.branchBase,
        items: rows.map(row => ({id: row.item.id, name: row.item.name, fingerprint: row.item.fingerprint})),
        reason: '主干与版本相近，后缀疑似不同分支，需人工核对',
      })
    }
    if (branchGroups.length >= 50) break
  }

  const byKind = {base: 0, lora: 0, workflow: 0, skill: 0}
  for (const item of items) if (own(byKind, item.kind)) byKind[item.kind] += 1
  const summary = {
    total: items.length,
    byKind,
    added: changes.filter(change => change.type === 'new').length,
    missing: changes.filter(change => change.type === 'missing').length,
    suspectedVersions: changes.filter(change => change.type === 'suspected-version' || change.type === 'modified').length,
    suspectedBranches: changes.filter(change => change.type === 'suspected-branch').length,
    unresolvedDependencies: items.filter(item => item.kind === 'workflow').reduce((sum, item) => sum + item.dependencies.filter(dep => !dep.resolved).length, 0),
    issues: issues.length,
  }

  return {
    version: STORE_VERSION,
    scannedAt: new Date().toISOString(),
    stale: false,
    items,
    summary,
    changes,
    branchGroups,
    issues,
    ignoredModels,
    ignoredSkills,
    hasPrevious: Boolean(previousManifest),
  }
}

function statOnlyModelItems(rootConfig) {
  const items = []
  for (const kind of ['base', 'lora']) {
    for (const rootRow of rootConfig.roots[kind] || []) {
      let canonicalRoot
      try {
        const rootStat = fs.statSync(rootRow.absolute)
        if (!rootStat.isDirectory()) continue
        canonicalRoot = fs.realpathSync.native(rootRow.absolute)
      } catch {
        continue
      }
      const stack = [{
        directory: rootRow.absolute,
        relative: '',
        depth: 0,
        ancestors: new Set([canonicalRoot]),
      }]
      let visited = 0
      while (stack.length && visited < 5000) {
        const current = stack.pop()
        if (current.depth > 8) continue
        let entries
        try {
          entries = fs.readdirSync(current.directory, {withFileTypes: true})
        } catch {
          continue
        }
        for (const entry of entries) {
          if (visited >= 5000) break
          const absolute = path.join(current.directory, entry.name)
          const relative = current.relative ? `${current.relative}/${entry.name}` : entry.name
          let followed
          try {
            followed = fs.statSync(absolute)
          } catch {
            continue
          }
          if (followed.isDirectory()) {
            let realDirectory
            try {
              realDirectory = fs.realpathSync.native(absolute)
            } catch {
              continue
            }
            if (!isWithin(canonicalRoot, realDirectory) || current.ancestors.has(realDirectory)) continue
            const ancestors = new Set(current.ancestors)
            ancestors.add(realDirectory)
            stack.push({directory: absolute, relative, depth: current.depth + 1, ancestors})
            continue
          }
          if (!followed.isFile() || !MODEL_EXTENSIONS.has(fileExtension(entry.name))) continue
          let realFile
          try {
            realFile = fs.realpathSync.native(absolute)
          } catch {
            continue
          }
          if (!isWithin(canonicalRoot, realFile)) continue
          const identity = modelFileIdentity(realFile, canonicalRoot)
          if (!identity) continue
          visited += 1
          items.push({
            id: `res_${sha256Text(`${kind}:${rootRow.index}:${relative}`).slice(0, 24)}`,
            kind,
            name: safeText(relative, 240),
            size: identity.size,
            statToken: identity.statToken,
            managed: true,
            rootIndex: rootRow.index,
            rootToken: rootRow.token,
          })
        }
      }
    }
  }
  return items
}

function statOnlySkillItems(root) {
  const base = path.join(root, 'skills')
  const items = []
  let entries
  try {
    entries = fs.readdirSync(base, {withFileTypes: true})
  } catch {
    return items
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const directory = path.join(base, entry.name)
    try {
      const marker = fs.lstatSync(path.join(directory, 'SKILL.md'))
      if (!marker.isFile() || marker.isSymbolicLink()) continue
    } catch {
      continue
    }
    const statToken = directoryStatToken(directory)
    if (!statToken) continue
    items.push({
      id: `res_${sha256Text(`skill:${entry.name}`).slice(0, 24)}`,
      kind: 'skill',
      name: safeText(entry.name, 100),
      size: null,
      statToken,
      managed: true,
    })
  }
  return items
}

function detectChanges(ctx) {
  const previous = loadManifest(ctx.root)
  if (!previous) {
    return {
      ok: true,
      changed: true,
      requiresFullScan: true,
      hasBaseline: false,
      checkedAt: new Date().toISOString(),
      summary: {new: 0, missing: 0, changed: 0, inbox: 0, total: 0},
      changes: [],
      issues: [{code: 'no_baseline', message: '尚无完整清单，需要先执行一次完整扫描'}],
    }
  }
  const issues = []
  const current = []
  const rootConfig = parseModelRoots(ctx.root)
  if (!rootConfig.valid) issues.push({code: 'invalid_model_roots', message: rootConfig.issue})
  const hasModelRoots = rootConfig.valid && (rootConfig.roots.base.length > 0 || rootConfig.roots.lora.length > 0)
  if (hasModelRoots) current.push(...statOnlyModelItems(rootConfig))
  if (!hasModelRoots) {
    // Keep catalog-only inventory entries out of file-change detection unless the
    // previous full scan actually managed local model files.
    const hadManagedModels = (previous.items || []).some(item => item.managed && (item.kind === 'base' || item.kind === 'lora'))
    if (hadManagedModels) issues.push({code: 'model_roots_unavailable', message: '模型根目录当前未配置或不可用'})
  }
  for (const workflowId of listWorkflowIds(ctx.workflows)) {
    const statToken = workflowStatToken(ctx.workflows, workflowId)
    if (!statToken) continue
    current.push({
      id: `res_${sha256Text(`workflow:${workflowId}`).slice(0, 24)}`,
      kind: 'workflow',
      name: safeText(workflowId, 120),
      size: null,
      statToken,
      managed: true,
    })
  }
  current.push(...statOnlySkillItems(ctx.root))

  const previousItems = Array.isArray(previous.items) ? previous.items : []
  const previousManaged = previousItems.filter(item => item.managed && ['base', 'lora', 'workflow', 'skill'].includes(item.kind))
  const previousById = new Map(previousManaged.map(item => [item.id, item]))
  const previousIgnored = [
    ...(Array.isArray(previous.ignoredModels) ? previous.ignoredModels : []),
    ...(Array.isArray(previous.ignoredSkills) ? previous.ignoredSkills : []),
  ]
  const previousIgnoredById = new Map(previousIgnored.map(item => [item.id, item]))
  const currentById = new Map(current.map(item => [item.id, item]))
  const changes = []
  let missingStatCache = false
  for (const item of current) {
    const prior = previousById.get(item.id)
    if (!prior) {
      const ignored = previousIgnoredById.get(item.id)
      if (ignored) {
        if (ignored.statToken !== item.statToken) {
          changes.push({type: 'changed', kind: item.kind, name: item.name, size: item.size})
        }
      } else {
        changes.push({type: 'new', kind: item.kind, name: item.name, size: item.size})
      }
      continue
    }
    if (!prior.statToken) {
      missingStatCache = true
      continue
    }
    if (prior.statToken !== item.statToken) {
      changes.push({type: 'changed', kind: item.kind, name: item.name, size: item.size})
    }
  }
  for (const prior of previousManaged) {
    if (!currentById.has(prior.id)) {
      changes.push({type: 'missing', kind: prior.kind, name: prior.name, size: prior.size ?? null})
    }
  }

  const previousInbox = Array.isArray(previous.inbox) ? previous.inbox : []
  const currentInbox = inboxItems(ctx.root)
  const inboxById = new Map(previousInbox.map(item => [item.id, item]))
  const currentInboxById = new Map(currentInbox.map(item => [item.id, item]))
  for (const item of currentInbox) {
    const prior = inboxById.get(item.id)
    if (!prior) changes.push({type: 'inbox-new', kind: 'inbox', name: item.name, size: item.size})
    else if (prior.size !== item.size || prior.modifiedAt !== item.modifiedAt) {
      changes.push({type: 'inbox-changed', kind: 'inbox', name: item.name, size: item.size})
    }
  }
  for (const prior of previousInbox) {
    if (!currentInboxById.has(prior.id)) changes.push({type: 'inbox-missing', kind: 'inbox', name: prior.name, size: prior.size ?? null})
  }

  if (missingStatCache) {
    issues.push({code: 'stat_cache_missing', message: '上次完整清单缺少高精度文件身份缓存，需要执行一次完整扫描'})
  }
  const summary = {
    new: changes.filter(change => change.type === 'new').length,
    missing: changes.filter(change => change.type === 'missing').length,
    changed: changes.filter(change => change.type === 'changed').length,
    inbox: changes.filter(change => change.kind === 'inbox').length,
    total: changes.length,
  }
  const changed = changes.length > 0
  return {
    ok: true,
    changed,
    requiresFullScan: changed || missingStatCache || !rootConfig.valid,
    hasBaseline: true,
    checkedAt: new Date().toISOString(),
    summary,
    changes: changes.slice(0, 500),
    issues,
  }
}

function publicItem(item) {
  return {
    id: item.id,
    kind: item.kind,
    name: item.name,
    fingerprint: item.fingerprint,
    family: item.family || '',
    available: item.available === true,
    managed: item.managed === true,
    source: item.source || '',
    tags: Array.isArray(item.tags) ? item.tags : [],
    triggerWords: Array.isArray(item.triggerWords) ? item.triggerWords : [],
    size: typeof item.size === 'number' ? item.size : null,
    dependencies: Array.isArray(item.dependencies) ? item.dependencies : [],
    referencedBy: Array.isArray(item.referencedBy) ? item.referencedBy : [],
    metadata: item.metadata || null,
    verification: item.verification || null,
    hasSkill: item.hasSkill === true,
  }
}

function publicManifest(manifest) {
  if (!manifest) {
    return {
      scannedAt: '',
      stale: true,
      items: [],
      summary: {total: 0, byKind: {base: 0, lora: 0, workflow: 0, skill: 0}, added: 0, missing: 0, suspectedVersions: 0, suspectedBranches: 0, unresolvedDependencies: 0, issues: 0},
      changes: [],
      branchGroups: [],
      issues: [],
    }
  }
  return {
    scannedAt: manifest.scannedAt || '',
    stale: manifest.stale === true,
    items: Array.isArray(manifest.items) ? manifest.items.map(publicItem) : [],
    summary: manifest.summary,
    changes: Array.isArray(manifest.changes) ? manifest.changes : [],
    branchGroups: Array.isArray(manifest.branchGroups) ? manifest.branchGroups : [],
    issues: Array.isArray(manifest.issues) ? manifest.issues : [],
  }
}

function publicPlan(plan) {
  if (!plan) return null
  return {
    id: plan.id,
    kind: plan.kind,
    status: plan.status,
    createdAt: plan.createdAt,
    expiresAt: plan.expiresAt,
    preview: Array.isArray(plan.preview) ? plan.preview : [],
    issues: Array.isArray(plan.issues) ? plan.issues : [],
    confirmation: plan.confirmation || {required: true, dependencies: [], permanent: false, notes: []},
    result: plan.result || null,
  }
}

function modelDisplayName(relativeName, fallback = '') {
  if (typeof relativeName === 'string') {
    const normalized = relativeName.trim().replaceAll('\\', '/')
    const parts = normalized.split('/')
    if (normalized && !path.posix.isAbsolute(normalized) && !/^[a-z]:/i.test(normalized)
      && parts.every(part => part && part !== '.' && part !== '..')) {
      return safeText(normalized, 240)
    }
  }
  return safeText(typeof fallback === 'string' ? fallback : '', 240)
}

function removedDisplayName(record) {
  if (!isRecord(record)) return ''
  if (record.kind === 'base' || record.kind === 'lora') {
    return modelDisplayName(record.relativeName, record.name)
  }
  return typeof record.name === 'string' ? record.name : ''
}

function publicRemoved(record) {
  if (!isRecord(record) || record.status !== 'removed') return null
  return {
    archiveId: record.id,
    kind: record.kind,
    name: removedDisplayName(record),
    fingerprint: record.fingerprint,
    size: record.size,
    reason: record.reason,
    removedAt: record.removedAt,
    dependencies: Array.isArray(record.dependencies) ? record.dependencies : [],
  }
}

function saveManifest(root, manifest) {
  const paths = adminPaths(root)
  ensureDirectory(paths.directory)
  writeJsonAtomic(paths.manifest, manifest)
}

function markManifestStale(root) {
  const manifest = loadManifest(root)
  if (!manifest) return
  manifest.stale = true
  saveManifest(root, manifest)
}

function savePlans(root, plans) {
  const paths = adminPaths(root)
  ensureDirectory(paths.directory)
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  for (const [id, plan] of Object.entries(plans.plans)) {
    const created = Date.parse(plan?.createdAt || '')
    if ((plan?.status === 'cancelled' || plan?.status === 'failed') && Number.isFinite(created) && created < cutoff) delete plans.plans[id]
  }
  writeJsonAtomic(paths.plans, plans)
}

function saveRemoved(root, removed) {
  const paths = adminPaths(root)
  ensureDirectory(paths.directory)
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000
  removed.items = removed.items.filter(item => item.status !== 'restored' && item.status !== 'deleted'
    || Date.parse(item.updatedAt || item.removedAt || '') > cutoff).slice(-500)
  writeJsonAtomic(paths.removed, removed)
}

function createPlan(root, plans, plan) {
  const now = Date.now()
  const id = `plan_${crypto.randomBytes(10).toString('hex')}`
  const stored = {
    ...plan,
    id,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PLAN_TTL_MS).toISOString(),
    status: plan.status === 'blocked' ? 'blocked' : 'ready',
  }
  plans.plans[id] = stored
  savePlans(root, plans)
  return stored
}

function currentRootForPlan(root, kind, rootIndex) {
  const config = strictModelRoots(root)
  const row = config.roots[kind]?.[rootIndex]
  if (!row) reject('模型目标目录配置已变化，请重新创建计划')
  return row
}

function freeDiskBytes(directory, ctx) {
  try {
    if (typeof ctx?.statfs === 'function') {
      const value = ctx.statfs(directory)
      const available = BigInt(value.bavail ?? value.bfree ?? 0)
      const blockSize = BigInt(value.bsize ?? value.blocksize ?? 1)
      return available * blockSize
    }
    if (typeof fs.statfsSync === 'function') {
      const value = fs.statfsSync(directory)
      return BigInt(value.bavail) * BigInt(value.bsize)
    }
  } catch {}
  return null
}

function spaceIssue(directory, needed, ctx) {
  const available = freeDiskBytes(directory, ctx)
  if (available === null) return null
  const required = BigInt(needed + RESERVE_BYTES)
  if (available >= required) return null
  return {
    code: 'insufficient_space',
    message: '目标磁盘可用空间不足，至少需要额外预留 32 MB 安全空间',
  }
}

function existingWorkflowHash(ctx, workflowId) {
  if (!workflowFilesAreRegular(ctx.workflows, workflowId)) return ''
  try {
    const entry = readEntry(ctx.workflows, workflowId)
    return entry?.surface?.workflowHash || ''
  } catch {
    return ''
  }
}

function existingSkillFingerprint(root, skillId) {
  const directory = path.join(root, 'skills', skillId)
  try {
    const stat = fs.lstatSync(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return ''
    const files = []
    let total = 0
    for (const item of walkFiles(directory)) {
      const relative = path.relative(directory, item.absolute).split(path.sep).join('/')
      const safeName = sanitizeRelativeName(relative, {allowSubdirectories: true})
      if (!SKILL_EXTENSIONS.has(path.extname(safeName).toLowerCase())) continue
      if (item.size > MAX_SKILL_FILE_BYTES) return ''
      const data = fs.readFileSync(item.absolute)
      validateTextEntry(safeName, data)
      total += data.length
      if (total > MAX_SKILL_BYTES) return ''
      files.push({name: safeName, data})
    }
    if (!files.some(file => file.name === 'SKILL.md')) return ''
    return skillFingerprint(files)
  } catch {
    return ''
  }
}

function chooseAvailableFileName(directory, preferred) {
  if (!fs.existsSync(path.join(directory, preferred))) return preferred
  for (let attempt = 2; attempt <= 99; attempt += 1) {
    const candidate = versionedFileName(preferred, attempt)
    if (!fs.existsSync(path.join(directory, candidate))) return candidate
  }
  reject('同名资源冲突过多，请手动指定名称')
}

function chooseAvailableWorkflowId(directory, preferred) {
  if (!fs.existsSync(pathsOf(directory, preferred).workflow)) return preferred
  for (let attempt = 2; attempt <= 99; attempt += 1) {
    const candidate = versionedId(preferred, attempt)
    if (!fs.existsSync(pathsOf(directory, candidate).workflow)) return candidate
  }
  reject('同名工作流冲突过多，请手动指定名称')
}

function chooseAvailableSkillId(root, preferred) {
  const directory = path.join(root, 'skills')
  if (!fs.existsSync(path.join(directory, preferred))) return preferred
  for (let attempt = 2; attempt <= 99; attempt += 1) {
    const candidate = versionedId(preferred, attempt)
    if (!fs.existsSync(path.join(directory, candidate))) return candidate
  }
  reject('同名 Skill 冲突过多，请手动指定名称')
}

function normalizeConflictPolicy(value) {
  const policy = value === undefined || value === null || value === '' ? 'reject' : value
  if (!['reject', 'version', 'replace'].includes(policy)) reject('同名资源处理方式无效')
  return policy
}

function planImport(ctx, data) {
  if (!isRecord(data)) reject('导入计划参数无效')
  ensureAdminDirectories(adminPaths(ctx.root))
  const category = data.category
  if (!['base', 'lora', 'workflow', 'skill'].includes(category)) reject('导入类型无效')
  const onConflict = normalizeConflictPolicy(data.onConflict)
  const source = resolveInboxItem(ctx.root, data.sourceId, category)
  const issues = []
  const preview = []
  let operation
  let confirmation = {required: true, dependencies: [], permanent: false, notes: ['资源只会进入本地受管目录；执行前需人工确认。']}

  if (category === 'base' || category === 'lora') {
    const targetIndex = data.targetIndex === undefined ? 0 : data.targetIndex
    if (!Number.isInteger(targetIndex) || targetIndex < 0) reject('目标模型目录编号无效')
    const rootConfig = strictModelRoots(ctx.root)
    const targetRoot = rootConfig.roots[category]?.[targetIndex]
    if (!targetRoot) reject('未配置该模型类型的目标目录')
    const requestedName = cleanModelName(data.name === undefined || data.name === '' ? source.baseName : data.name)
    validateSafetensors(source.absolute)
    const digest = hashFile(source.absolute)
    const targetDirectory = targetRoot.absolute
    let targetName = requestedName
    let existing = null
    const requestedPath = path.join(targetDirectory, targetName)
    if (fs.existsSync(requestedPath)) {
      let sameHash = false
      try {
        const stat = fs.lstatSync(requestedPath)
        if (stat.isFile() && !stat.isSymbolicLink()) sameHash = hashFile(requestedPath).hash === digest.hash
      } catch {}
      existing = {name: targetName, sameHash}
      if (sameHash) {
        issues.push({code: 'duplicate_resource', message: '目标目录已有同名且内容完全相同的模型，无需重复导入'})
      } else if (onConflict === 'version') {
        targetName = chooseAvailableFileName(targetDirectory, targetName)
        preview.push(`目标存在同名不同内容文件，将使用新名称：${targetName}`)
      } else if (onConflict === 'reject') {
        issues.push({code: 'name_conflict', message: '目标目录存在同名不同内容文件；请改名或选择新版本命名'})
      }
    }
    const needed = digest.size * 2
    let targetReady = false
    try {
      const targetStat = fs.statSync(targetDirectory)
      targetReady = targetStat.isDirectory()
    } catch {}
    const diskIssue = targetReady ? spaceIssue(targetDirectory, needed, ctx) : {code: 'target_missing', message: '目标模型目录尚不存在或不可访问'}
    if (diskIssue) issues.push(diskIssue)
    const destinationPath = path.join(targetDirectory, targetName)
    if (!isWithin(targetDirectory, destinationPath)) reject('目标文件名超出模型目录')
    preview.unshift(
      `从本地收件箱导入 ${category === 'base' ? '底模' : 'LoRA'}：${source.baseName}`,
      `写入${targetRoot.label}，名称：${targetName}`,
      `执行前核对大小 ${digest.size} 字节与 SHA-256 ${digest.hash.slice(0, 12)}…`,
    )
    if (existing && !existing.sameHash && onConflict === 'replace') {
      preview.push('替换前会先把原文件归档并校验，可在归档区恢复')
      confirmation.notes.push('覆盖同名模型前会先归档原件，以便回滚')
    }
    operation = {
      type: 'import',
      category,
      source: {id: source.id, name: source.name, size: digest.size, hash: digest.hash},
      target: {kind: category, rootIndex: targetIndex, rootToken: targetRoot.token, name: targetName},
      onConflict,
    }
  } else if (category === 'workflow') {
    const extension = fileExtension(source.baseName)
    if (!['.json', '.cwb.zip'].includes(extension)) reject('工作流仅支持 API JSON 或 .cwb.zip 分享包')
    if (source.size <= 0 || source.size > MAX_WORKFLOW_BYTES) reject('工作流文件大小超过 16 MB 上限')
    const buffer = fs.readFileSync(source.absolute)
    let plannedHash = ''
    let suggestedId = ''
    if (extension === '.json') {
      let raw
      try {
        raw = JSON.parse(buffer.toString('utf8'))
      } catch {
        reject('工作流 JSON 无法解析')
      }
      if (detectFormat(raw) !== 'api') reject('工作流必须是 ComfyUI API 格式')
      plannedHash = hashWorkflow(raw)
      suggestedId = cleanWorkflowId(data.name === undefined || data.name === ''
        ? source.baseName.replace(/\.json$/i, '')
        : data.name)
    } else {
      let parsed
      try {
        parsed = parseWorkflowBundle(buffer)
      } catch {
        reject('工作流分享包无效或不安全')
      }
      plannedHash = hashWorkflow(parsed.workflow)
      suggestedId = cleanWorkflowId(data.name === undefined || data.name === ''
        ? parsed.manifest.workflowId || source.baseName.replace(/\.cwb\.zip$/i, '')
        : data.name)
    }
    const workflowsDir = ctx.workflows
    let targetId = suggestedId
    const existingHash = existingWorkflowHash(ctx, targetId)
    if (existingHash) {
      if (existingHash === plannedHash) {
        issues.push({code: 'duplicate_resource', message: '已存在内容完全相同的工作流，无需重复导入'})
      } else if (onConflict === 'version') {
        targetId = chooseAvailableWorkflowId(ctx.workflows, targetId)
        preview.push(`目标存在同名工作流，将使用新编号：${targetId}`)
      } else if (onConflict === 'reject') {
        issues.push({code: 'name_conflict', message: '已存在同名不同内容的工作流；请改名或选择新版本编号'})
      }
    }
    const diskIssue = spaceIssue(fs.existsSync(workflowsDir) ? workflowsDir : ctx.root, source.size * 2, ctx)
    if (diskIssue) issues.push(diskIssue)
    preview.unshift(
      `导入工作流${extension === '.cwb.zip' ? '分享包' : ' JSON'}：${source.baseName}`,
      `目标工作流编号：${targetId}`,
      `校验 API 结构并锁定工作流指纹 ${plannedHash.slice(0, 12)}…`,
    )
    if (existingHash && existingHash !== plannedHash && onConflict === 'replace') {
      preview.push('替换前会先归档原工作流及其 schema、meta 与附带 Skill')
      confirmation.notes.push('覆盖同名工作流前会先归档原模板，以便恢复')
    }
    operation = {
      type: 'import',
      category: 'workflow',
      source: {id: source.id, name: source.name, size: source.size, hash: sha256Buffer(buffer)},
      target: {workflowId: targetId, workflowHash: plannedHash},
      onConflict,
    }
  } else {
    const skill = readSkillSource(source.absolute, source.baseName)
    const requested = data.name === undefined || data.name === '' ? skill.suggestedName : data.name
    let targetId = cleanSkillId(requested)
    const existingHash = existingSkillFingerprint(ctx.root, targetId)
    if (existingHash) {
      if (existingHash === skill.fingerprint) {
        issues.push({code: 'duplicate_resource', message: '已存在内容完全相同的专用 Skill，无需重复导入'})
      } else if (onConflict === 'version') {
        targetId = chooseAvailableSkillId(ctx.root, targetId)
        preview.push(`目标存在同名 Skill，将使用新编号：${targetId}`)
      } else if (onConflict === 'reject') {
        issues.push({code: 'name_conflict', message: '已存在同名不同内容 Skill；请改名或选择新版本编号'})
      }
    }
    const diskIssue = spaceIssue(ctx.root, source.size * 2, ctx)
    if (diskIssue) issues.push(diskIssue)
    preview.unshift(
      `导入专用 Skill：${source.baseName}`,
      `目标编号：${targetId}，仅允许文本与提示规则文件`,
      `校验 ${skill.files.length} 个文件与内容指纹 ${skill.fingerprint.slice(0, 12)}…`,
    )
    if (existingHash && existingHash !== skill.fingerprint && onConflict === 'replace') {
      preview.push('替换前会先归档原 Skill 目录')
      confirmation.notes.push('覆盖同名 Skill 前会先归档原目录，以便恢复')
    }
    operation = {
      type: 'import',
      category: 'skill',
      source: {id: source.id, name: source.name, size: source.size, hash: sha256Buffer(fs.readFileSync(source.absolute))},
      target: {skillId: targetId, fingerprint: skill.fingerprint},
      onConflict,
    }
  }

  const plans = loadPlans(ctx.root)
  const plan = createPlan(ctx.root, plans, {
    kind: 'import',
    operation,
    preview,
    issues,
    confirmation,
    status: issues.length ? 'blocked' : 'ready',
  })
  return {ok: issues.length === 0, plan: publicPlan(plan), requiresScan: true}
}

function modelRemovalDependencies(item) {
  return (item.referencedBy || []).map(ref => ({kind: 'workflow', id: ref.id, name: ref.name}))
}

async function planRemove(ctx, data) {
  const mode = data.mode
  if (!['archive', 'quarantine'].includes(mode)) reject('移除方式无效')
  if (typeof data.id !== 'string' || !data.id) reject('资源编号无效')
  const inventory = await buildInventory(ctx)
  const item = inventory.items.find(row => row.id === data.id)
  if (!item) reject('未找到该资源，请重新扫描')
  if (!item.managed) reject('目录外或仅来自档案的资源不能移动')
  const dependencies = item.kind === 'workflow' ? [] : modelRemovalDependencies(item)
  const preview = [
    `${mode === 'quarantine' ? '隔离' : '归档'}${item.kind === 'base' ? '底模' : item.kind === 'lora' ? 'LoRA' : item.kind === 'workflow' ? '工作流' : '专用 Skill'}：${item.name}`,
    `移动前先复制到受管归档区并校验指纹 ${String(item.fingerprint).slice(0, 12)}…`,
    '原位置仅在归档校验成功后移除，可随时恢复',
  ]
  const confirmation = {
    required: true,
    dependencies,
    permanent: false,
    notes: dependencies.length ? ['该资源存在模板引用；继续前必须明确确认断链影响'] : [],
  }
  const operation = {
    type: mode,
    target: {
      id: item.id,
      kind: item.kind,
      name: item.name,
      fingerprint: item.fingerprint,
      rootIndex: item.rootIndex,
      rootToken: item.rootToken,
      relativeName: item.relativeName,
      workflowId: item.workflowId,
      skillId: item.skillId,
    },
  }
  const plans = loadPlans(ctx.root)
  const plan = createPlan(ctx.root, plans, {kind: mode, operation, preview, issues: [], confirmation, status: 'ready'})
  return {ok: true, plan: publicPlan(plan), requiresScan: true}
}

function findRemovedRecord(ctx, archiveId) {
  if (typeof archiveId !== 'string' || !/^[0-9a-f]{24}$/.test(archiveId)) reject('归档编号无效')
  reconcileRemovingRecords(ctx)
  const removed = loadRemoved(ctx.root)
  const record = removed.items.find(item => item.id === archiveId)
  if (!record) reject('未找到该归档或隔离资源')
  return record
}

function archiveDirectory(root, archiveId) {
  const base = adminPaths(root).archive
  let stat
  try {
    stat = fs.lstatSync(base)
  } catch {
    reject('归档目录不可访问')
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) reject('归档目录无效')
  const directory = path.join(base, archiveId)
  if (!isWithin(base, directory)) reject('归档目录无效')
  return directory
}

function verifyArchiveIntegrity(root, record) {
  if (!isRecord(record) || !Array.isArray(record.files) || !record.files.length) reject('归档记录不完整')
  const directory = archiveDirectory(root, record.id)
  const filesDirectory = path.join(directory, 'files')
  let realFilesDirectory
  try {
    const stat = fs.lstatSync(filesDirectory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) reject('归档文件目录无效')
    realFilesDirectory = fs.realpathSync.native(filesDirectory)
  } catch (error) {
    if (error instanceof AdminError) throw error
    reject('归档文件目录不可访问')
  }
  for (const file of record.files) {
    const relative = sanitizeRelativeName(file.name, {allowSubdirectories: true})
    const absolute = path.join(filesDirectory, ...relative.split('/'))
    if (!isWithin(filesDirectory, absolute)) reject('归档文件路径无效')
    let stat
    try {
      stat = fs.lstatSync(absolute)
    } catch {
      reject('归档文件缺失，无法恢复')
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== file.size) reject('归档文件大小已变化')
    let real
    try {
      real = fs.realpathSync.native(absolute)
    } catch {
      reject('归档文件不可读')
    }
    if (!isWithin(realFilesDirectory, real)) reject('归档文件路径无效')
    if (hashFile(absolute).hash !== file.hash) reject('归档文件指纹不匹配，拒绝恢复')
  }
  return filesDirectory
}

function planRestore(ctx, data) {
  const record = findRemovedRecord(ctx, data.archiveId)
  if (record.status !== 'removed') reject('该归档当前不可恢复')
  try {
    verifyArchiveIntegrity(ctx.root, record)
  } catch (error) {
    if (error instanceof AdminError) reject(error.message)
    reject('归档文件校验失败')
  }
  const displayName = removedDisplayName(record)
  const issues = []
  let targetDisplay = ''
  if (record.kind === 'base' || record.kind === 'lora') {
    const rootConfig = strictModelRoots(ctx.root)
    const targetRoot = rootConfig.roots[record.kind]?.[record.rootIndex]
    if (!targetRoot || targetRoot.token !== record.rootToken) {
      issues.push({code: 'target_root_changed', message: '原模型目录配置已变化，拒绝恢复到错误目录'})
    } else {
      const destination = path.join(targetRoot.absolute, record.relativeName)
      if (!isWithin(targetRoot.absolute, destination)) reject('恢复目标超出模型目录')
      if (fs.existsSync(destination)) issues.push({code: 'restore_conflict', message: '原位置已存在同名文件，拒绝覆盖'})
      targetDisplay = `${targetRoot.label}：${displayName}`
    }
  } else if (record.kind === 'workflow') {
    const destination = pathsOf(ctx.workflows, record.workflowId).workflow
    if (!isWithin(ctx.workflows, destination)) reject('恢复目标超出工作流目录')
    if (fs.existsSync(destination)) issues.push({code: 'restore_conflict', message: '原位置已存在同名工作流，拒绝覆盖'})
    targetDisplay = `工作流：${displayName}`
  } else if (record.kind === 'skill') {
    const destination = path.join(ctx.root, 'skills', record.skillId)
    if (!isWithin(path.join(ctx.root, 'skills'), destination)) reject('恢复目标超出 Skill 目录')
    if (fs.existsSync(destination)) issues.push({code: 'restore_conflict', message: '原位置已存在同名 Skill，拒绝覆盖'})
    targetDisplay = `专用 Skill：${displayName}`
  } else {
    reject('不支持的归档资源类型')
  }
  const preview = [
    `恢复已${record.reason === 'quarantine' ? '隔离' : '归档'}资源：${displayName}`,
    `恢复目标：${targetDisplay}`,
    '恢复前会重新校验每个归档文件的大小与 SHA-256',
  ]
  const plans = loadPlans(ctx.root)
  const plan = createPlan(ctx.root, plans, {
    kind: 'restore',
    operation: {type: 'restore', archiveId: record.id},
    preview,
    issues,
    confirmation: {required: true, dependencies: [], permanent: false, notes: []},
    status: issues.length ? 'blocked' : 'ready',
  })
  return {ok: issues.length === 0, plan: publicPlan(plan), requiresScan: true}
}

function planDelete(ctx, data) {
  const record = findRemovedRecord(ctx, data.archiveId)
  if (record.status !== 'removed') reject('该归档当前不可永久删除')
  const displayName = removedDisplayName(record)
  const preview = [
    `永久删除已${record.reason === 'quarantine' ? '隔离' : '归档'}资源：${displayName}`,
    `同时删除受管归档目录 ${record.id}`,
    '此操作不可恢复，必须输入确认短语并再次确认',
  ]
  const plans = loadPlans(ctx.root)
  const plan = createPlan(ctx.root, plans, {
    kind: 'delete',
    operation: {type: 'delete', archiveId: record.id},
    preview,
    issues: [],
    confirmation: {required: true, dependencies: [], permanent: true, notes: ['永久删除必须由用户明确确认，AI 不得代确认']},
    status: 'ready',
  })
  return {ok: true, plan: publicPlan(plan), requiresScan: true}
}

function cancelPlan(ctx, data) {
  if (typeof data.planId !== 'string' || !data.planId) reject('计划编号无效')
  const plans = loadPlans(ctx.root)
  const plan = plans.plans[data.planId]
  if (!plan) reject('未找到该计划')
  if (plan.status === 'applied') reject('已执行的计划不能取消')
  plan.status = 'cancelled'
  plan.cancelledAt = new Date().toISOString()
  savePlans(ctx.root, plans)
  return {ok: true, plan: publicPlan(plan)}
}

function validateWorkflowFilesInDirectory(directory, workflowId) {
  const files = pathsOf(directory, workflowId)
  const rows = []
  for (const absolute of [files.workflow, files.schema, files.meta, files.skill]) {
    let stat
    try {
      stat = fs.lstatSync(absolute)
    } catch {
      continue
    }
    if (!stat.isFile() || stat.isSymbolicLink()) reject('工作流目录包含无效文件')
    rows.push({absolute, name: path.basename(absolute), size: stat.size, hash: hashFile(absolute).hash})
  }
  return rows
}

function collectSkillFiles(directory) {
  const files = []
  for (const item of walkFilesStrict(directory)) {
    const relative = path.relative(directory, item.absolute).split(path.sep).join('/')
    const safeName = sanitizeRelativeName(relative, {allowSubdirectories: true})
    files.push({absolute: item.absolute, name: safeName, size: item.size, hash: hashFile(item.absolute).hash})
  }
  if (!files.some(file => file.name === 'SKILL.md')) reject('Skill 目录缺少 SKILL.md')
  return files
}

function skillTextFingerprint(files) {
  const rows = []
  let total = 0
  for (const file of files) {
    if (!SKILL_EXTENSIONS.has(path.extname(file.name).toLowerCase())) continue
    if (file.size > MAX_SKILL_FILE_BYTES) reject('Skill 文本文件超过大小上限，无法核对')
    const data = fs.readFileSync(file.absolute)
    validateTextEntry(file.name, data)
    total += data.length
    if (total > MAX_SKILL_BYTES) reject('Skill 文本文件总大小超过上限，无法核对')
    rows.push({name: file.name, data})
  }
  if (!rows.some(file => file.name === 'SKILL.md')) reject('Skill 目录缺少 SKILL.md')
  return skillFingerprint(rows)
}

function collectTargetFiles(ctx, operation) {
  const root = ctx.root
  const target = operation.target
  if (target.kind === 'base' || target.kind === 'lora') {
    const rootConfig = strictModelRoots(root)
    const rootRow = rootConfig.roots[target.kind]?.[target.rootIndex]
    if (!rootRow || (target.rootToken && rootRow.token !== target.rootToken)) reject('模型目录配置已变化')
    const absolute = path.join(rootRow.absolute, target.relativeName)
    if (!isWithin(rootRow.absolute, absolute)) reject('资源路径超出模型目录')
    let stat
    try {
      stat = fs.lstatSync(absolute)
    } catch {
      reject('原资源文件不存在')
    }
    if (!stat.isFile() || stat.isSymbolicLink()) reject('原资源文件不是普通文件')
    const digest = hashFile(absolute)
    if (digest.hash !== target.fingerprint) reject('资源内容在计划创建后发生变化，请重新扫描')
    return {
      kind: target.kind,
      directory: rootRow.absolute,
      targetPath: absolute,
      files: [{absolute, name: path.basename(absolute), size: digest.size, hash: digest.hash}],
      totalSize: digest.size,
      fingerprint: digest.hash,
    }
  }
  if (target.kind === 'workflow') {
    const directory = ctx.workflows
    const entry = readEntry(directory, target.workflowId)
    if (!entry) reject('目标工作流不存在或已变化')
    if (entry.surface.workflowHash !== target.fingerprint) reject('工作流内容在计划创建后发生变化，请重新扫描')
    const files = validateWorkflowFilesInDirectory(directory, target.workflowId)
    return {
      kind: 'workflow',
      directory,
      targetPath: pathsOf(directory, target.workflowId).workflow,
      files,
      totalSize: files.reduce((sum, file) => sum + file.size, 0),
      fingerprint: entry.surface.workflowHash,
    }
  }
  if (target.kind === 'skill') {
    const directory = path.join(root, 'skills', target.skillId)
    let stat
    try {
      stat = fs.lstatSync(directory)
    } catch {
      reject('目标 Skill 不存在')
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) reject('目标 Skill 目录无效')
    const files = collectSkillFiles(directory)
    const fingerprint = skillTextFingerprint(files)
    if (fingerprint !== target.fingerprint) reject('Skill 内容在计划创建后发生变化，请重新扫描')
    return {
      kind: 'skill',
      directory,
      targetPath: directory,
      files,
      totalSize: files.reduce((sum, file) => sum + file.size, 0),
      fingerprint,
    }
  }
  reject('不支持的资源类型')
}

function copyVerifiedFile(source, destination, expectedHash) {
  const temporary = `${destination}.v2admin-${crypto.randomBytes(5).toString('hex')}.tmp`
  let created = false
  try {
    fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL)
    created = true
    let descriptor
    try {
      descriptor = fs.openSync(temporary, 'r+')
      fs.fsyncSync(descriptor)
    } catch {} finally {
      if (descriptor !== undefined) fs.closeSync(descriptor)
    }
    const actual = hashFile(temporary)
    if (actual.hash !== expectedHash) reject('复制后文件指纹校验失败')
    if (fs.existsSync(destination)) reject('目标位置已存在同名文件')
    fs.renameSync(temporary, destination)
    created = false
    return actual
  } finally {
    if (created) {
      try {
        fs.unlinkSync(temporary)
      } catch {}
    }
  }
}

function copyIntoArchive(root, targetFiles, archiveId, kind) {
  const archiveRoot = archiveDirectory(root, archiveId)
  const filesDirectory = path.join(archiveRoot, 'files')
  ensureDirectory(filesDirectory)
  const copied = []
  for (const file of targetFiles.files) {
    const safeName = sanitizeRelativeName(file.name, {allowSubdirectories: true})
    const destination = path.join(filesDirectory, ...safeName.split('/'))
    if (!isWithin(filesDirectory, destination)) reject('归档目标路径无效')
    ensureDirectory(path.dirname(destination))
    copyVerifiedFile(file.absolute, destination, file.hash)
    copied.push({name: safeName, size: file.size, hash: file.hash})
  }
  writeJsonAtomic(path.join(archiveRoot, 'manifest.json'), {
    version: STORE_VERSION,
    archiveId,
    kind,
    files: copied,
    createdAt: new Date().toISOString(),
  })
  return copied
}

function removeOriginalFiles(targetFiles) {
  if (targetFiles.kind === 'skill') {
    fs.rmSync(targetFiles.targetPath, {recursive: true, force: false})
    return
  }
  for (const file of targetFiles.files) {
    fs.unlinkSync(file.absolute)
  }
}

function restoreArchiveRecord(ctx, record) {
  const root = ctx.root
  const filesDirectory = verifyArchiveIntegrity(root, record)
  const archivedByRelative = new Map(record.files.map(file => [file.name, file]))
  if (record.kind === 'base' || record.kind === 'lora') {
    const rootConfig = strictModelRoots(root)
    const rootRow = rootConfig.roots[record.kind]?.[record.rootIndex]
    if (!rootRow || rootRow.token !== record.rootToken) reject('原模型目录配置已变化')
    ensureDirectory(rootRow.absolute)
    const destination = path.join(rootRow.absolute, record.relativeName)
    if (!isWithin(rootRow.absolute, destination)) reject('恢复目标超出模型目录')
    if (fs.existsSync(destination)) reject('原位置已存在同名文件')
    ensureDirectory(path.dirname(destination))
    const archived = record.files[0]
    const source = path.join(filesDirectory, archived.name)
    copyVerifiedFile(source, destination, archived.hash)
    return
  }
  if (record.kind === 'workflow') {
    const directory = ctx.workflows
    ensureDirectory(directory)
    for (const file of record.files) {
      if (fs.existsSync(path.join(directory, file.name))) reject('工作流原位置已存在文件')
    }
    const moved = []
    try {
      for (const file of record.files) {
        const source = path.join(filesDirectory, file.name)
        const destination = path.join(directory, file.name)
        copyVerifiedFile(source, destination, file.hash)
        moved.push(destination)
      }
      const entry = readEntry(directory, record.workflowId)
      if (!entry || entry.surface.workflowHash !== record.fingerprint) reject('恢复后的工作流校验失败')
    } catch (error) {
      for (const destination of moved) {
        try {
          fs.unlinkSync(destination)
        } catch {}
      }
      throw error
    }
    return
  }
  if (record.kind === 'skill') {
    const base = path.join(root, 'skills')
    ensureDirectory(base)
    const destination = path.join(base, record.skillId)
    if (fs.existsSync(destination)) reject('Skill 原位置已存在目录')
    const temporary = path.join(base, `.v2admin-restore-${crypto.randomBytes(5).toString('hex')}`)
    try {
      ensureDirectory(temporary)
      for (const file of record.files) {
        const archived = archivedByRelative.get(file.name)
        if (!archived) reject('归档清单不一致')
        const source = path.join(filesDirectory, ...file.name.split('/'))
        const output = path.join(temporary, ...file.name.split('/'))
        if (!isWithin(temporary, output)) reject('恢复路径越界')
        ensureDirectory(path.dirname(output))
        copyVerifiedFile(source, output, archived.hash)
      }
      fs.renameSync(temporary, destination)
    } catch (error) {
      try {
        fs.rmSync(temporary, {recursive: true, force: true})
      } catch {}
      throw error
    }
    return
  }
  reject('不支持的归档类型')
}

function archiveTarget(root, targetFiles, reason, dependencies, details = {}) {
  const archiveId = randomId()
  const copied = copyIntoArchive(root, targetFiles, archiveId, targetFiles.kind)
  const removed = loadRemoved(root)
  const fallbackName = path.basename(targetFiles.targetPath)
  const record = {
    id: archiveId,
    status: 'removing',
    kind: targetFiles.kind,
    name: targetFiles.kind === 'base' || targetFiles.kind === 'lora'
      ? modelDisplayName(details.relativeName, fallbackName)
      : targetFiles.kind === 'workflow'
        ? path.basename(targetFiles.targetPath).replace(/\.json$/i, '')
        : fallbackName,
    fingerprint: targetFiles.fingerprint || '',
    size: copied.reduce((sum, file) => sum + file.size, 0),
    reason,
    removedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    files: copied,
    dependencies: Array.isArray(dependencies) ? dependencies : [],
  }
  if (details.rootIndex !== undefined) record.rootIndex = details.rootIndex
  if (details.rootToken) record.rootToken = details.rootToken
  if (details.relativeName) record.relativeName = details.relativeName
  if (details.workflowId) record.workflowId = details.workflowId
  if (details.skillId) record.skillId = details.skillId
  removed.items.push(record)
  saveRemoved(root, removed)
  try {
    removeOriginalFiles(targetFiles)
  } catch {
    record.status = 'removing'
    record.updatedAt = new Date().toISOString()
    saveRemoved(root, removed)
    reject('原位置文件移除失败，归档已保留，可稍后重试扫描恢复')
  }
  record.status = 'removed'
  record.updatedAt = new Date().toISOString()
  saveRemoved(root, removed)
  return record
}

function archiveTargetForOperation(ctx, operation, reason, dependencies) {
  const targetFiles = collectTargetFiles(ctx, operation)
  const target = operation.target
  return archiveTarget(ctx.root, targetFiles, reason, dependencies, {
    rootIndex: target.rootIndex,
    rootToken: target.rootToken,
    relativeName: target.relativeName,
    workflowId: target.workflowId,
    skillId: target.skillId,
  })
}

function completeArchiveRestore(ctx, archiveId) {
  const removed = loadRemoved(ctx.root)
  const record = removed.items.find(item => item.id === archiveId)
  if (!record || record.status !== 'removed') return false
  record.status = 'restored'
  record.updatedAt = new Date().toISOString()
  record.restoredAt = record.updatedAt
  saveRemoved(ctx.root, removed)
  try {
    fs.rmSync(archiveDirectory(ctx.root, archiveId), {recursive: true, force: true})
  } catch {}
  return true
}

function fileMatchesHash(file, expected) {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink()) return false
    return hashFile(file).hash === expected
  } catch {
    return false
  }
}

function reconcileRemovingRecords(ctx) {
  const removed = loadRemoved(ctx.root)
  const cleanup = []
  let dirty = false
  for (const record of removed.items) {
    if (record?.status !== 'removing' || !record.id) continue
    let archiveIntact = false
    try {
      verifyArchiveIntegrity(ctx.root, record)
      archiveIntact = true
    } catch {}
    let originalPresent = false
    let originalExact = false
    try {
      if (record.kind === 'base' || record.kind === 'lora') {
        const config = strictModelRoots(ctx.root)
        const rootRow = config.roots[record.kind]?.[record.rootIndex]
        if (rootRow && rootRow.token === record.rootToken) {
          const destination = path.join(rootRow.absolute, record.relativeName)
          originalPresent = fs.existsSync(destination)
          originalExact = originalPresent && fileMatchesHash(destination, record.files?.[0]?.hash || '')
        } else {
          originalPresent = true
        }
      } else if (record.kind === 'workflow') {
        const states = (record.files || []).map(file => {
          const destination = path.join(ctx.workflows, file.name)
          const exists = fs.existsSync(destination)
          return {exists, exact: exists && fileMatchesHash(destination, file.hash)}
        })
        originalPresent = states.some(row => row.exists)
        originalExact = states.length > 0 && states.every(row => row.exact)
      } else if (record.kind === 'skill') {
        originalPresent = fs.existsSync(path.join(ctx.root, 'skills', record.skillId))
      }
    } catch {
      originalPresent = true
    }
    if (originalPresent && originalExact && archiveIntact) {
      record.status = 'restored'
      record.updatedAt = new Date().toISOString()
      record.restoredAt = record.updatedAt
      cleanup.push(record.id)
    } else {
      record.status = 'removed'
      record.updatedAt = new Date().toISOString()
    }
    dirty = true
  }
  if (dirty) saveRemoved(ctx.root, removed)
  for (const archiveId of cleanup) {
    try {
      fs.rmSync(archiveDirectory(ctx.root, archiveId), {recursive: true, force: true})
    } catch {}
  }
}

function cleanupOldStaging(root) {
  const staging = adminPaths(root).staging
  let entries
  try {
    entries = fs.readdirSync(staging)
  } catch {
    return
  }
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  for (const name of entries) {
    const full = path.join(staging, name)
    try {
      const stat = fs.lstatSync(full)
      if (stat.mtimeMs < cutoff) fs.rmSync(full, {recursive: true, force: true})
    } catch {}
  }
}

function executeImport(ctx, plan) {
  const operation = plan.operation
  const source = resolveInboxItem(ctx.root, operation.source.id, operation.category)
  const actualSource = hashFile(source.absolute)
  if (actualSource.size !== operation.source.size || actualSource.hash !== operation.source.hash) {
    reject('收件箱文件在计划创建后发生变化，请重新创建导入计划')
  }
  if (operation.source.size * 2 + RESERVE_BYTES > Number.MAX_SAFE_INTEGER) reject('资源文件过大')
  if (operation.category === 'base' || operation.category === 'lora') {
    validateSafetensors(source.absolute)
    const rootRow = currentRootForPlan(ctx.root, operation.category, operation.target.rootIndex)
    if (rootRow.token !== operation.target.rootToken) reject('模型目标目录配置已变化')
    if (!fs.existsSync(rootRow.absolute)) reject('目标模型目录不可访问')
    let destination = path.join(rootRow.absolute, operation.target.name)
    if (!isWithin(rootRow.absolute, destination)) reject('目标文件名超出模型目录')
    let archivedReplacement = null
    if (fs.existsSync(destination)) {
      const existing = hashFile(destination)
      if (existing.hash === operation.source.hash) {
        try {
          fs.unlinkSync(source.absolute)
        } catch {}
        return {imported: false, duplicate: true, kind: operation.category, name: operation.target.name}
      }
      if (operation.onConflict !== 'replace') reject('目标位置已存在同名文件')
      archivedReplacement = archiveTargetForOperation(ctx, {
        target: {
          kind: operation.category,
          rootIndex: operation.target.rootIndex,
          rootToken: rootRow.token,
          relativeName: operation.target.name,
          fingerprint: existing.hash,
        },
      }, 'replace', [])
    }
    try {
      copyVerifiedFile(source.absolute, destination, operation.source.hash)
      const verified = hashFile(destination)
      if (verified.hash !== operation.source.hash || verified.size !== operation.source.size) reject('导入后校验失败')
    } catch (error) {
      try {
        if (fs.existsSync(destination)) fs.unlinkSync(destination)
      } catch {}
      if (archivedReplacement) {
        try {
          restoreArchiveRecord(ctx, archivedReplacement)
          completeArchiveRestore(ctx, archivedReplacement.id)
        } catch {}
      }
      throw error
    }
    try {
      fs.unlinkSync(source.absolute)
    } catch {}
    return {
      imported: true,
      kind: operation.category,
      name: operation.target.name,
      fingerprint: operation.source.hash,
      archivedReplacement: archivedReplacement?.id || null,
    }
  }
  if (operation.category === 'workflow') {
    if (source.size <= 0 || source.size > MAX_WORKFLOW_BYTES) reject('工作流文件大小无效')
    const sourceBuffer = fs.readFileSync(source.absolute)
    const stageDirectory = path.join(adminPaths(ctx.root).staging, randomId('workflow-'))
    ensureDirectory(stageDirectory)
    let archivedReplacement = null
    const destinationDirectory = ctx.workflows
    ensureDirectory(destinationDirectory)
    try {
      const extension = fileExtension(source.baseName)
      if (extension === '.json') {
        let raw
        try {
          raw = JSON.parse(sourceBuffer.toString('utf8'))
        } catch {
          reject('工作流 JSON 无效')
        }
        if (detectFormat(raw) !== 'api') reject('工作流必须是 API 格式')
        importWorkflowValue(stageDirectory, raw, operation.target.workflowId, {overwrite: false})
      } else {
        let parsed
        try {
          parsed = parseWorkflowBundle(sourceBuffer)
        } catch {
          reject('工作流分享包无效')
        }
        commitWorkflowBundle(stageDirectory, parsed, {workflowId: operation.target.workflowId, overwrite: false})
      }
      const stagedEntry = readEntry(stageDirectory, operation.target.workflowId)
      if (!stagedEntry || stagedEntry.surface.workflowHash !== operation.target.workflowHash) {
        reject('暂存工作流校验失败')
      }
      const stagedFiles = validateWorkflowFilesInDirectory(stageDirectory, operation.target.workflowId)
      const existingWorkflow = pathsOf(destinationDirectory, operation.target.workflowId).workflow
      if (fs.existsSync(existingWorkflow)) {
        if (operation.onConflict !== 'replace') reject('目标位置已存在同名工作流')
        archivedReplacement = archiveTargetForOperation(ctx, {
          target: {
            kind: 'workflow',
            workflowId: operation.target.workflowId,
            fingerprint: existingWorkflowHash(ctx, operation.target.workflowId),
          },
        }, 'replace', [])
      }
      const moved = []
      try {
        for (const file of stagedFiles) {
          const destination = path.join(destinationDirectory, file.name)
          if (!isWithin(destinationDirectory, destination)) reject('工作流目标路径越界')
          copyVerifiedFile(file.absolute, destination, file.hash)
          moved.push(destination)
        }
        const installed = readEntry(destinationDirectory, operation.target.workflowId)
        if (!installed || installed.surface.workflowHash !== operation.target.workflowHash) reject('工作流安装后校验失败')
      } catch (error) {
        for (const destination of moved) {
          try {
            fs.unlinkSync(destination)
          } catch {}
        }
        if (archivedReplacement) {
          try {
            restoreArchiveRecord(ctx, archivedReplacement)
            completeArchiveRestore(ctx, archivedReplacement.id)
          } catch {}
        }
        throw error
      }
      try {
        fs.unlinkSync(source.absolute)
      } catch {}
      return {
        imported: true,
        kind: 'workflow',
        name: operation.target.workflowId,
        fingerprint: operation.target.workflowHash,
        archivedReplacement: archivedReplacement?.id || null,
      }
    } finally {
      try {
        fs.rmSync(stageDirectory, {recursive: true, force: true})
      } catch {}
    }
  }
  if (operation.category === 'skill') {
    const skill = readSkillSource(source.absolute, source.baseName)
    if (skill.fingerprint !== operation.target.fingerprint) reject('Skill 内容在计划创建后发生变化')
    const skillBase = path.join(ctx.root, 'skills')
    ensureDirectory(skillBase)
    const stageDirectory = path.join(adminPaths(ctx.root).staging, randomId('skill-'))
    ensureDirectory(stageDirectory)
    let archivedReplacement = null
    try {
      for (const file of skill.files) {
        const relative = sanitizeRelativeName(file.name, {allowSubdirectories: true})
        const destination = path.join(stageDirectory, ...relative.split('/'))
        if (!isWithin(stageDirectory, destination)) reject('Skill 暂存路径越界')
        ensureDirectory(path.dirname(destination))
        const expected = sha256Buffer(file.data)
        fs.writeFileSync(destination, file.data, {flag: 'wx'})
        if (hashFile(destination).hash !== expected) reject('Skill 暂存校验失败')
      }
      const stagedFiles = collectSkillFiles(stageDirectory)
      const stagedFingerprint = skillTextFingerprint(stagedFiles)
      if (stagedFingerprint !== operation.target.fingerprint) reject('Skill 暂存指纹不匹配')
      const destination = path.join(skillBase, operation.target.skillId)
      if (!isWithin(skillBase, destination)) reject('Skill 目标路径越界')
      if (fs.existsSync(destination)) {
        if (operation.onConflict !== 'replace') reject('目标位置已存在同名 Skill')
        archivedReplacement = archiveTargetForOperation(ctx, {
          target: {
            kind: 'skill',
            skillId: operation.target.skillId,
            fingerprint: existingSkillFingerprint(ctx.root, operation.target.skillId),
          },
        }, 'replace', [])
      }
      try {
        fs.renameSync(stageDirectory, destination)
      } catch (error) {
        if (archivedReplacement) {
          try {
            restoreArchiveRecord(ctx, archivedReplacement)
            completeArchiveRestore(ctx, archivedReplacement.id)
          } catch {}
        }
        throw error
      }
      if (existingSkillFingerprint(ctx.root, operation.target.skillId) !== operation.target.fingerprint) {
        try {
          fs.rmSync(destination, {recursive: true, force: true})
        } catch {}
        if (archivedReplacement) {
          try {
            restoreArchiveRecord(ctx, archivedReplacement)
            completeArchiveRestore(ctx, archivedReplacement.id)
          } catch {}
        }
        reject('Skill 安装后校验失败')
      }
      try {
        fs.unlinkSync(source.absolute)
      } catch {}
      return {
        imported: true,
        kind: 'skill',
        name: operation.target.skillId,
        fingerprint: operation.target.fingerprint,
        archivedReplacement: archivedReplacement?.id || null,
      }
    } finally {
      try {
        fs.rmSync(stageDirectory, {recursive: true, force: true})
      } catch {}
    }
  }
  reject('不支持的导入类型')
}

function executeRemove(ctx, plan, data) {
  const operation = plan.operation
  const target = operation.target
  const targetFiles = collectTargetFiles(ctx, operation)
  if (plan.confirmation?.dependencies?.length && data.acknowledgeDependencies !== true) {
    reject('该资源仍被模板引用，必须明确确认断链影响后才能继续')
  }
  const record = archiveTarget(ctx.root, targetFiles, operation.type, plan.confirmation?.dependencies || [], {
    rootIndex: target.rootIndex,
    rootToken: target.rootToken,
    relativeName: target.relativeName,
    workflowId: target.workflowId,
    skillId: target.skillId,
  })
  return {removed: true, archiveId: record.id, kind: target.kind, name: target.name, reason: operation.type}
}

function executeRestore(ctx, plan) {
  const removed = loadRemoved(ctx.root)
  const record = removed.items.find(item => item.id === plan.operation.archiveId)
  if (!record || record.status !== 'removed') reject('归档记录不可恢复')
  try {
    verifyArchiveIntegrity(ctx.root, record)
    restoreArchiveRecord(ctx, record)
    completeArchiveRestore(ctx, record.id)
    return {restored: true, archiveId: record.id, kind: record.kind, name: removedDisplayName(record)}
  } catch (error) {
    if (error instanceof AdminError) throw error
    reject('资源恢复失败，原归档仍保留')
  }
}

function executeDelete(ctx, plan, data) {
  if (data.confirmPermanent !== true || data.phrase !== '永久删除') {
    reject('永久删除必须明确勾选并输入确认短语“永久删除”')
  }
  const removed = loadRemoved(ctx.root)
  const record = removed.items.find(item => item.id === plan.operation.archiveId)
  if (!record || record.status !== 'removed') reject('归档记录不可删除')
  verifyArchiveIntegrity(ctx.root, record)
  const directory = archiveDirectory(ctx.root, record.id)
  fs.rmSync(directory, {recursive: true, force: true})
  record.status = 'deleted'
  record.updatedAt = new Date().toISOString()
  record.deletedAt = record.updatedAt
  saveRemoved(ctx.root, removed)
  return {deleted: true, archiveId: record.id, kind: record.kind, name: record.name}
}

function applyPlan(ctx, data) {
  if (typeof data.planId !== 'string' || !data.planId) reject('计划编号无效')
  if (data.confirmed !== true) reject('结构化计划必须由用户明确确认后才能执行')
  ensureAdminDirectories(adminPaths(ctx.root))
  reconcileRemovingRecords(ctx)
  const plans = loadPlans(ctx.root)
  const plan = plans.plans[data.planId]
  if (!plan) reject('未找到该计划')
  if (plan.status === 'blocked') reject('该计划存在阻塞问题，不能执行')
  if (plan.status !== 'ready') reject('该计划当前不可执行')
  if (Date.parse(plan.expiresAt) < Date.now()) {
    plan.status = 'failed'
    plan.result = {error: '计划已过期，请重新创建'}
    savePlans(ctx.root, plans)
    reject('计划已过期，请重新创建')
  }
  let result
  try {
    if (plan.kind === 'import') result = executeImport(ctx, plan)
    else if (plan.kind === 'archive' || plan.kind === 'quarantine') result = executeRemove(ctx, plan, data)
    else if (plan.kind === 'restore') result = executeRestore(ctx, plan)
    else if (plan.kind === 'delete') result = executeDelete(ctx, plan, data)
    else reject('不支持的计划类型')
  } catch (error) {
    if (error instanceof AdminError) {
      plan.status = 'failed'
      plan.result = {error: safeError(error)}
      savePlans(ctx.root, plans)
      throw error
    }
    plan.status = 'failed'
    plan.result = {error: '执行失败，已保留原件或归档供核对'}
    savePlans(ctx.root, plans)
    reject('计划执行失败，已保留原件或归档供核对')
  }
  plan.status = 'applied'
  plan.appliedAt = new Date().toISOString()
  plan.result = result
  savePlans(ctx.root, plans)
  markManifestStale(ctx.root)
  appendAudit(ctx.root, {
    action: plan.kind,
    target: plan.operation?.target?.name || plan.operation?.target?.workflowId || plan.operation?.target?.skillId || plan.operation?.archiveId || '',
    result: 'applied',
    summary: Array.isArray(plan.preview) ? plan.preview[0] : '',
  })
  return {ok: true, plan: publicPlan(plan), result, requiresScan: true}
}

function ruleSuggestion(item) {
  const baseName = path.posix.basename(String(item.name || '').replaceAll('\\', '/'))
  const extension = fileExtension(baseName)
  const stem = extension ? baseName.slice(0, baseName.length - extension.length) : baseName
  const title = safeText(stem.replace(/[_-]+/g, ' '), 120)
  const versionMatch = /(?:^|[-_. ])(v\d+(?:\.\d+)*|r\d+|beta|alpha|final)(?:$|[-_. ])/i.exec(stem)
  return {
    title,
    author: '',
    version: versionMatch ? versionMatch[1] : '',
    source: '',
    notes: '基于公开文件名与现有清单生成的本地规则建议；尚未联网核实，也未标记为本机实测。',
    triggers: Array.isArray(item.triggerWords) ? item.triggerWords.slice(0, 8) : [],
  }
}

function extractJsonObject(text) {
  if (typeof text !== 'string') return null
  const cleaned = text.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function sanitizeSuggestion(value) {
  if (!isRecord(value)) return null
  try {
    const fields = sanitizeWorkflowFields(value)
    if (!fields.title && !fields.author && !fields.version && !fields.source && !fields.notes && !fields.triggers.length) return null
    return fields
  } catch {
    return null
  }
}

function aiInputForItem(item) {
  return {
    kind: item.kind,
    name: item.name,
    family: item.family || '',
    fingerprint: item.fingerprint,
    triggerWords: Array.isArray(item.triggerWords) ? item.triggerWords.slice(0, 16) : [],
    metadata: item.metadata || null,
  }
}

function buildAdminPrompt(item) {
  return [
    '你是 Studio 的本地资源管理员资料助手。',
    '仅依据给出的公开清单字段，提出可人工确认的标题、作者、版本、公开 HTTPS 来源与说明建议。',
    '不得读取本机文件、不得执行命令、不得声称已完成本机实测、不得自动批准删除、归档或隔离。',
    '只返回一个 JSON 对象，字段为 title、author、version、source、notes、triggers（字符串数组）。',
    '清单资料：',
    JSON.stringify(aiInputForItem(item)),
  ].join('\n')
}

async function aiEnrich(ctx, data) {
  if (typeof data.id !== 'string' || !data.id) reject('资源编号无效')
  const inventory = loadManifest(ctx.root) || await buildInventory(ctx)
  const item = inventory.items.find(row => row.id === data.id)
  if (!item) reject('未找到该资源，请先扫描清单')
  const metadata = loadMetadata(ctx.root)
  const key = fingerprintKey(item)
  const existing = publicMetadata(metadata.entries[key])
  const currentItem = {...item, metadata: existing}
  const fallback = ruleSuggestion(currentItem)
  if (typeof ctx.ai !== 'function') {
    return {
      ok: true,
      available: false,
      mode: 'rules',
      suggestion: fallback,
      notice: '管理员 AI 当前不可用，已使用本地规则建议；建议不会自动写入档案。',
    }
  }
  let answer
  try {
    answer = await ctx.ai({
      role: 'admin',
      prompt: buildAdminPrompt(currentItem),
    })
  } catch {
    return {
      ok: true,
      available: false,
      mode: 'rules',
      suggestion: fallback,
      notice: '管理员 AI 调用失败，已降级为本地规则建议；建议不会自动写入档案。',
    }
  }
  const parsed = extractJsonObject(answer)
  const suggestion = sanitizeSuggestion(parsed) || fallback
  const mode = parsed && sanitizeSuggestion(parsed) ? 'ai' : 'rules'
  return {
    ok: true,
    available: mode === 'ai',
    mode,
    suggestion,
    notice: mode === 'ai'
      ? 'AI 仅提供资料建议，未自动写入、未批准任何危险操作。'
      : 'AI 返回内容无法解析为结构化资料，已使用本地规则建议；未自动写入档案。',
  }
}

function saveMetadata(ctx, data) {
  if (typeof data.id !== 'string' || !data.id) reject('资源编号无效')
  if (!isRecord(data.fields)) reject('资料字段无效')
  if (Object.keys(data.fields).some(key => !['title', 'author', 'version', 'source', 'notes', 'triggers'].includes(key))) {
    reject('资料字段包含不支持的项')
  }
  const inventory = loadManifest(ctx.root) || null
  if (!inventory) reject('请先扫描资源清单')
  const item = inventory.items.find(row => row.id === data.id)
  if (!item) reject('未找到该资源，请重新扫描')
  const fields = sanitizeWorkflowFields(data.fields)
  const metadata = loadMetadata(ctx.root)
  const key = fingerprintKey(item)
  metadata.entries[key] = {fields, updatedAt: new Date().toISOString()}
  writeJsonAtomic(adminPaths(ctx.root).metadata, metadata)
  const manifest = loadManifest(ctx.root)
  if (manifest) {
    for (const storedItem of manifest.items) {
      if (fingerprintKey(storedItem) === key) storedItem.metadata = publicMetadata(metadata.entries[key])
    }
    saveManifest(ctx.root, manifest)
  }
  appendAudit(ctx.root, {action: 'metadata', target: item.name, result: 'saved', summary: '资料已按当前内容指纹保存'})
  return {ok: true, item: publicItem({...item, metadata: publicMetadata(metadata.entries[key])})}
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_, decimal) => {
      const code = Number.parseInt(decimal, 10)
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
}

function htmlText(value) {
  return safeText(decodeHtml(String(value || '').replace(/<[^>]*>/g, ' ')), 1000)
}

function parsePublicPage(body, contentType, url) {
  const suggestion = {title: '', author: '', version: '', source: url, notes: '', triggers: []}
  let excerpt = ''
  if (contentType.includes('json')) {
    let parsed
    try {
      parsed = JSON.parse(body)
    } catch {
      return null
    }
    if (isRecord(parsed)) {
      suggestion.title = safeText(parsed.title || parsed.name || '', 160)
      suggestion.author = safeText(parsed.author || parsed.creator || parsed.owner || '', 160)
      suggestion.version = safeText(parsed.version || parsed.release || '', 120)
      suggestion.notes = safeText(parsed.description || parsed.summary || parsed.notes || '', 1000)
      excerpt = safeText(suggestion.notes, 500)
    }
  } else {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)
    if (titleMatch) suggestion.title = htmlText(titleMatch[1])
    const metas = new Map()
    const metaPattern = /<meta\b[^>]*>/gi
    let match
    while ((match = metaPattern.exec(body)) !== null) {
      const tag = match[0]
      const keyMatch = /\b(?:name|property)\s*=\s*["']([^"']+)["']/i.exec(tag)
      const valueMatch = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(tag)
      if (keyMatch && valueMatch) metas.set(keyMatch[1].toLowerCase(), valueMatch[1])
    }
    suggestion.title = safeText(suggestion.title || metas.get('og:title') || '', 160)
    suggestion.author = safeText(metas.get('author') || metas.get('article:author') || '', 160)
    suggestion.version = safeText(metas.get('version') || metas.get('release') || metas.get('og:version') || '', 120)
    suggestion.notes = htmlText(metas.get('description') || metas.get('og:description') || '')
    excerpt = suggestion.notes
  }
  if (!suggestion.title && !suggestion.author && !suggestion.version && !suggestion.notes) return null
  return {suggestion, excerpt}
}

function restrictedIpv4(host) {
  const parts = host.split('.')
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part))) return true
  const octets = parts.map(Number)
  if (octets.some(value => value < 0 || value > 255)) return true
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

function restrictedAddress(address) {
  const host = String(address || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  const family = isIP(host)
  if (family === 4) return restrictedIpv4(host)
  if (family !== 6) return true
  if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:0' || host === '0:0:0:0:0:0:0:1') return true
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice(7)
    return !mapped.includes('.') || restrictedIpv4(mapped)
  }
  const first = Number.parseInt(host.split(':')[0] || '', 16)
  if (!Number.isInteger(first)) return true
  return (first & 0xfe00) === 0xfc00
    || (first & 0xffc0) === 0xfe80
    || (first & 0xff00) === 0xff00
    || host.startsWith('2001:db8:')
}

async function resolvePublicHost(ctx, url) {
  const hostname = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isIP(hostname)) return {ok: true}
  let rows
  try {
    const resolver = typeof ctx.lookup === 'function'
      ? ctx.lookup
      : (name, options) => lookupHost(name, options)
    const result = await resolver(hostname, {all: true, verbatim: true})
    rows = Array.isArray(result) ? result : result ? [result] : []
  } catch {
    return {ok: false, error: '公开资料域名无法解析，已拒绝联网核实'}
  }
  if (!rows.length || rows.some(row => restrictedAddress(typeof row === 'string' ? row : row?.address))) {
    return {ok: false, error: '公开资料域名解析到受限地址，已拒绝联网核实'}
  }
  return {ok: true}
}

async function verifyPublic(ctx, data) {
  if (data.allowNetwork !== true) reject('公开资料联网核实需要本次运行时明确授权')
  if (typeof data.id !== 'string' || !data.id) reject('资源编号无效')
  const url = publicHttpsSource(data.url)
  if (!url) reject('仅允许核实公开 HTTPS 地址，禁止本机、内网或带凭据链接')
  const attempts = data.attempts === undefined ? 2 : data.attempts
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 3) reject('联网重试次数必须为 1 到 3')
  const inventory = loadManifest(ctx.root) || await buildInventory(ctx)
  const item = inventory.items.find(row => row.id === data.id)
  if (!item) reject('未找到该资源，请先扫描清单')
  const fetchImpl = typeof ctx.fetch === 'function' ? ctx.fetch : globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    return {ok: false, status: 'failed', attempts: 0, error: '当前运行环境不支持受控联网核实，可稍后重试'}
  }
  const resolved = await resolvePublicHost(ctx, url)
  if (!resolved.ok) {
    appendAudit(ctx.root, {action: 'verify-public', target: item.name, result: 'failed', summary: resolved.error})
    return {ok: false, status: 'failed', attempts: 0, error: resolved.error}
  }
  let lastError = ''
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        headers: {
          accept: 'text/html, application/json;q=0.9',
          'user-agent': 'Studio2-ResourceAdmin/1.0',
        },
        signal: AbortSignal.timeout(8000),
      })
      if (!response || !response.ok) {
        lastError = '公开页面返回失败状态'
        if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, 120 * attempt))
        continue
      }
      const declaredLength = Number(response.headers?.get?.('content-length') || 0)
      if (Number.isFinite(declaredLength) && declaredLength > MAX_NETWORK_BYTES) {
        lastError = '公开页面超过安全大小上限'
        break
      }
      const contentLength = typeof response.text === 'function'
        ? null
        : Number(response.headers?.get?.('content-length') || 0)
      let body
      if (typeof response.text === 'function') {
        body = await response.text()
        if (Buffer.byteLength(body, 'utf8') > MAX_NETWORK_BYTES) {
          lastError = '公开页面超过安全大小上限'
          break
        }
      } else if (typeof response.arrayBuffer === 'function') {
        const buffer = Buffer.from(await response.arrayBuffer())
        if (buffer.length > MAX_NETWORK_BYTES) {
          lastError = '公开页面超过安全大小上限'
          break
        }
        body = buffer.toString('utf8')
      } else {
        lastError = '公开页面响应不可读'
        continue
      }
      if (contentLength !== null && contentLength > MAX_NETWORK_BYTES) {
        lastError = '公开页面超过安全大小上限'
        break
      }
      const parsed = parsePublicPage(body, String(response.headers?.get?.('content-type') || ''), url)
      if (!parsed) {
        lastError = '公开页面未包含可核实的结构资料'
        continue
      }
      const metadata = loadMetadata(ctx.root)
      const key = fingerprintKey(item)
      metadata.verifications[key] = {
        status: 'verified',
        url,
        verifiedAt: new Date().toISOString(),
        excerpt: parsed.excerpt,
      }
      writeJsonAtomic(adminPaths(ctx.root).metadata, metadata)
      const manifest = loadManifest(ctx.root)
      if (manifest) {
        for (const storedItem of manifest.items) {
          if (fingerprintKey(storedItem) === key) storedItem.verification = publicVerification(metadata.verifications[key])
        }
        saveManifest(ctx.root, manifest)
      }
      appendAudit(ctx.root, {action: 'verify-public', target: item.name, result: 'verified', summary: '公开资料核实成功，结果仅绑定当前内容指纹'})
      return {
        ok: true,
        status: 'verified',
        url,
        attempts: attempt,
        suggestion: parsed.suggestion,
        excerpt: parsed.excerpt,
        notice: '公开资料核实结果仅作为建议，未自动写入档案，也不会迁移到其他版本。',
      }
    } catch {
      lastError = '公开资料联网核实失败'
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, 120 * attempt))
    }
  }
  appendAudit(ctx.root, {action: 'verify-public', target: item.name, result: 'failed', summary: lastError || '公开资料核实失败'})
  return {ok: false, status: 'failed', attempts, error: lastError || '公开资料核实失败，可稍后重试'}
}

function publicState(ctx) {
  reconcileRemovingRecords(ctx)
  const manifest = loadManifest(ctx.root)
  const plans = loadPlans(ctx.root)
  const removed = loadRemoved(ctx.root)
  const rootConfig = parseModelRoots(ctx.root)
  const activePlans = Object.values(plans.plans)
    .filter(plan => ['ready', 'blocked'].includes(plan.status))
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
    .slice(0, 40)
    .map(publicPlan)
  return {
    ok: true,
    version: STORE_VERSION,
    manifest: publicManifest(manifest),
    plans: activePlans,
    removed: removed.items.map(publicRemoved).filter(Boolean).reverse().slice(0, 200),
    inboxCount: inboxItems(ctx.root).length,
    roots: rootConfig.valid ? publicRoots(rootConfig) : {base: [], lora: []},
    issues: rootConfig.valid ? [] : [{code: 'invalid_model_roots', message: rootConfig.issue}],
    aiAvailable: typeof ctx.ai === 'function',
    audit: readAudit(ctx.root, 40),
  }
}

async function scanAction(ctx) {
  ensureAdminDirectories(adminPaths(ctx.root))
  cleanupOldStaging(ctx.root)
  reconcileRemovingRecords(ctx)
  const previous = loadManifest(ctx.root)
  const manifest = await buildInventory(ctx, previous)
  manifest.inbox = inboxItems(ctx.root)
  saveManifest(ctx.root, manifest)
  appendAudit(ctx.root, {
    action: 'scan',
    target: '资源清单',
    result: 'scanned',
    summary: `共 ${manifest.summary.total} 项，新增 ${manifest.summary.added}，缺失 ${manifest.summary.missing}`,
  })
  return {ok: true, manifest: publicManifest(manifest), requiresScan: false}
}

function assertKeys(value, allowed, label = '请求') {
  if (!isRecord(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    reject(`${label}包含不支持的字段`)
  }
}

async function dispatch(ctx, data) {
  if (!isRecord(data) || typeof data.action !== 'string') reject('资源管理员请求无效')
  switch (data.action) {
    case 'state':
      assertKeys(data, ['action'])
      return publicState(ctx)
    case 'scan':
      assertKeys(data, ['action'])
      return scanAction(ctx)
    case 'detect':
      assertKeys(data, ['action'])
      return detectChanges(ctx)
    case 'inbox':
      assertKeys(data, ['action'])
      return {ok: true, items: inboxItems(ctx.root)}
    case 'plan-import':
      assertKeys(data, ['action', 'sourceId', 'category', 'targetIndex', 'name', 'onConflict'], '导入计划')
      return planImport(ctx, data)
    case 'plan-remove':
      assertKeys(data, ['action', 'mode', 'id'], '移除计划')
      return planRemove(ctx, data)
    case 'plan-restore':
      assertKeys(data, ['action', 'archiveId'], '恢复计划')
      return planRestore(ctx, data)
    case 'plan-delete':
      assertKeys(data, ['action', 'archiveId'], '删除计划')
      return planDelete(ctx, data)
    case 'apply-plan':
      assertKeys(data, ['action', 'planId', 'confirmed', 'acknowledgeDependencies', 'confirmPermanent', 'phrase'], '计划执行请求')
      return applyPlan(ctx, data)
    case 'cancel-plan':
      assertKeys(data, ['action', 'planId'], '取消计划请求')
      return cancelPlan(ctx, data)
    case 'ai-enrich':
      assertKeys(data, ['action', 'id'], '资料补全请求')
      return aiEnrich(ctx, data)
    case 'metadata':
      assertKeys(data, ['action', 'id', 'fields'], '资料保存请求')
      return saveMetadata(ctx, data)
    case 'verify-public':
      assertKeys(data, ['action', 'id', 'url', 'allowNetwork', 'attempts'], '公开资料核实请求')
      return verifyPublic(ctx, data)
    case 'audit':
      assertKeys(data, ['action'])
      return {ok: true, audit: readAudit(ctx.root, 80)}
    default:
      reject('资源管理员操作无效')
  }
}

export function createFeature(ctx = {}) {
  if (!isRecord(ctx) || typeof ctx.root !== 'string' || !ctx.root.trim() || ctx.root.includes('\0')) {
    throw new TypeError('资源管理员需要 root 数据目录')
  }
  const root = path.resolve(ctx.root)
  const workflows = typeof ctx.workflows === 'string' && ctx.workflows.trim() && !ctx.workflows.includes('\0')
    ? path.resolve(ctx.workflows)
    : path.join(root, 'workflows')
  const normalized = {...ctx, root, workflows}
  let closed = false
  let queue = Promise.resolve()

  return {
    handle(data) {
      if (closed) return Promise.reject(new AdminError('资源管理员已关闭'))
      const task = queue.then(() => dispatch(normalized, data), () => dispatch(normalized, data))
      queue = task.catch(() => {})
      return task.catch(error => {
        throw new AdminError(safeError(error))
      })
    },
    close() {
      closed = true
    },
  }
}
