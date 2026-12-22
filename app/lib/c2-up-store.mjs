import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { sourceKey } from './c2-up-image.mjs'

const STATE_VERSION = 1
const MAX_STATE_BYTES = 16 * 1024 * 1024
const VERSION_ID = /^upv-[0-9a-f-]{36}$/
const SHA256 = /^[0-9a-f]{64}$/i
const MIME = new Set(['image/png', 'image/jpeg', 'image/webp'])
const KINDS = new Set(['studio', 'gallery'])

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function cleanSha(value) {
  if (typeof value !== 'string') return ''
  const digest = value.trim().toLowerCase()
  return SHA256.test(digest) ? digest : ''
}

function aliasFromOriginal(original) {
  if (!isRecord(original) || !KINDS.has(original.kind)
    || typeof original.id !== 'string' || !original.id) {
    return null
  }
  return {
    kind: original.kind,
    id: original.id,
    src: typeof original.src === 'string' ? original.src : '',
    width: original.width,
    height: original.height,
    mime: typeof original.mime === 'string' ? original.mime : '',
  }
}

function putAlias(source, alias) {
  if (!alias || !KINDS.has(alias.kind) || typeof alias.id !== 'string' || !alias.id) return null
  const key = sourceKey(alias.kind, alias.id)
  const normalized = {
    kind: alias.kind,
    id: alias.id,
    src: typeof alias.src === 'string' ? alias.src : '',
    width: alias.width,
    height: alias.height,
    mime: typeof alias.mime === 'string' ? alias.mime : '',
  }
  source.aliases[key] = normalized
  return normalized
}

function isWithin(base, target) {
  const relative = path.relative(path.resolve(base), path.resolve(target))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function ensureRealDirectory(dir) {
  try {
    const stat = fs.lstatSync(dir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('超分数据目录不是安全目录')
    return
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  fs.mkdirSync(dir, {recursive: true})
  const stat = fs.lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('超分数据目录不是安全目录')
}

function emptyState() {
  return { version: STATE_VERSION, sources: {}, jobs: {} }
}

function normalizeState(value) {
  if (!isRecord(value) || value.version !== STATE_VERSION
    || !isRecord(value.sources) || !isRecord(value.jobs)) {
    throw Error('超分元数据损坏，已停止读取')
  }
  const now = new Date().toISOString()
  for (const [jobId, job] of Object.entries(value.jobs)) {
    if (!isRecord(job) || typeof job.sourceKey !== 'string'
      || !['running', 'done', 'error', 'cancelled'].includes(job.status)) {
      throw Error('超分任务元数据损坏，已停止读取')
    }
    job.jobId = jobId
    if (job.status === 'running') {
      job.status = 'error'
      job.error = '服务重启，任务已中断，请重新提交'
      job.updatedAt = now
    }
  }
  const sources = {}
  for (const [key, source] of Object.entries(value.sources)) {
    if (!isRecord(source) || !isRecord(source.original) || !Array.isArray(source.versions)) {
      throw Error('超分来源元数据损坏，已停止读取')
    }
    const sha256 = cleanSha(source.original.sha256)
    const canonicalKey = sha256 || key
    let target = sources[canonicalKey]
    if (!target) {
      target = {
        key: canonicalKey,
        original: {
          ...source.original,
          ...(sha256 ? {sha256} : {}),
        },
        aliases: {},
        versions: [],
        coverId: typeof source.coverId === 'string' && source.coverId ? source.coverId : null,
        createdAt: typeof source.createdAt === 'string' && source.createdAt
          ? source.createdAt
          : now,
      }
      sources[canonicalKey] = target
    } else {
      if (target.original.kind !== 'studio' && source.original.kind === 'studio') {
        target.original = {
          ...source.original,
          ...(sha256 ? {sha256} : {}),
        }
      }
      if (!target.coverId && typeof source.coverId === 'string' && source.coverId) {
        target.coverId = source.coverId
      }
    }
    putAlias(target, aliasFromOriginal(source.original))
    if (isRecord(source.aliases)) {
      for (const alias of Object.values(source.aliases)) {
        if (isRecord(alias)) putAlias(target, alias)
      }
    }
    const seen = new Set(target.versions
      .filter(version => isRecord(version) && typeof version.id === 'string')
      .map(version => version.id))
    for (const version of source.versions) {
      if (isRecord(version) && typeof version.id === 'string') {
        if (seen.has(version.id)) continue
        seen.add(version.id)
      }
      target.versions.push(version)
    }
  }
  for (const source of Object.values(sources)) {
    source.versions.sort((left, right) => {
      const leftTime = isRecord(left) && typeof left.createdAt === 'string' ? left.createdAt : ''
      const rightTime = isRecord(right) && typeof right.createdAt === 'string' ? right.createdAt : ''
      return rightTime.localeCompare(leftTime)
    })
    if (source.coverId !== null && typeof source.coverId !== 'string') source.coverId = null
    if (source.coverId === '') source.coverId = null
  }
  value.sources = sources
  return value
}

export function createUpscaleStore(root) {
  const baseDir = path.join(root, '.c2-upscale')
  const filesDir = path.join(baseDir, 'files')
  const stateFile = path.join(baseDir, 'state.json')
  let loaded = null
  let aliases = new Map()
  let bySha256 = new Map()

  function rebuildIndexes() {
    aliases = new Map()
    bySha256 = new Map()
    if (!loaded) return
    for (const [key, source] of Object.entries(loaded.sources)) {
      const digest = cleanSha(source.original?.sha256)
      if (digest) bySha256.set(digest, key)
      if (!isRecord(source.aliases)) continue
      for (const [aliasKey, alias] of Object.entries(source.aliases)) {
        if (isRecord(alias)) aliases.set(aliasKey, key)
      }
    }
  }

  function prepareBase() {
    ensureRealDirectory(baseDir)
  }

  function prepareFiles() {
    prepareBase()
    ensureRealDirectory(filesDir)
  }

  function load() {
    if (loaded) return loaded
    if (!fs.existsSync(stateFile)) {
      loaded = emptyState()
      rebuildIndexes()
      return loaded
    }
    const stat = fs.lstatSync(stateFile)
    if (stat.isSymbolicLink() || !stat.isFile()) throw Error('超分元数据不是受信文件')
    if (stat.size < 1 || stat.size > MAX_STATE_BYTES) throw Error('超分元数据大小异常')
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    } catch {
      throw Error('超分元数据损坏，已停止读取')
    }
    loaded = normalizeState(parsed)
    rebuildIndexes()
    return loaded
  }

  function persist() {
    const state = load()
    prepareBase()
    const tmp = `${stateFile}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, stateFile)
  }

  function writeVersionFile(filename, bytes) {
    if (typeof filename !== 'string' || path.basename(filename) !== filename
      || filename === '.' || filename === '..' || /[\\/]/.test(filename)) {
      throw Error('超分文件名无效')
    }
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw Error('超分结果为空')
    prepareFiles()
    const target = path.join(filesDir, filename)
    if (!isWithin(filesDir, target)) throw Error('超分文件路径越界')
    const tmp = path.join(filesDir, `.${filename}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`)
    fs.writeFileSync(tmp, bytes)
    fs.renameSync(tmp, target)
    return target
  }

  function findVersion(id) {
    if (typeof id !== 'string' || !VERSION_ID.test(id)) return null
    const state = load()
    for (const source of Object.values(state.sources)) {
      const version = source.versions.find(item => isRecord(item) && item.id === id)
      if (version) return { source, version }
    }
    return null
  }

  function findSource(kind, id) {
    if (!KINDS.has(kind) || typeof id !== 'string' || !id) return null
    const state = load()
    const key = sourceKey(kind, id)
    const canonicalKey = aliases.get(key)
    if (!canonicalKey) return null
    const source = state.sources[canonicalKey]
    const original = source?.aliases?.[key]
    if (!isRecord(source) || !isRecord(original)) return null
    return { source, original }
  }

  function findBySha256(value) {
    const digest = cleanSha(value)
    if (!digest) return null
    const state = load()
    const key = bySha256.get(digest) || (state.sources[digest] ? digest : '')
    return key ? state.sources[key] ?? null : null
  }

  function aliasMetadata(value, fallback = {}) {
    return {
      src: typeof value?.src === 'string' && value.src
        ? value.src
        : typeof fallback.src === 'string' ? fallback.src : '',
      width: Number.isSafeInteger(value?.width) ? value.width : fallback.width,
      height: Number.isSafeInteger(value?.height) ? value.height : fallback.height,
      mime: typeof value?.mime === 'string' && value.mime
        ? value.mime
        : typeof fallback.mime === 'string' ? fallback.mime : '',
    }
  }

  function putStoredAlias(source, kind, id, metadata, fallback = source.original) {
    const key = sourceKey(kind, id)
    const previous = source.aliases[key]
    const next = {
      kind,
      id,
      ...aliasMetadata(metadata, fallback),
    }
    const changed = !isRecord(previous)
      || previous.kind !== next.kind
      || previous.id !== next.id
      || previous.src !== next.src
      || previous.width !== next.width
      || previous.height !== next.height
      || previous.mime !== next.mime
    if (changed) source.aliases[key] = next
    return { key, alias: changed ? next : previous, changed }
  }

  function linkAlias({ kind, id, sha256, src, width, height, mime } = {}) {
    if (!KINDS.has(kind) || typeof id !== 'string' || !id) return null
    const digest = cleanSha(sha256)
    if (!digest) return null
    const state = load()
    const source = findBySha256(digest)
    if (!source) return null
    const existing = findSource(kind, id)
    if (existing && existing.source !== source) {
      throw Error('原图内容已变化，请刷新后重试')
    }
    const added = putStoredAlias(source, kind, id, {src, width, height, mime}, source.original)
    if (added.changed) {
      aliases.set(added.key, source.key)
      persist()
    }
    return { source, original: added.alias }
  }

  function registerSource(resolved) {
    if (!isRecord(resolved) || !KINDS.has(resolved.kind)
      || typeof resolved.id !== 'string' || !resolved.id) {
      throw Error('原图来源无效')
    }
    const digest = cleanSha(resolved.sha256)
    if (!digest) throw Error('原图摘要无效')
    const state = load()
    const existing = findSource(resolved.kind, resolved.id)
    if (existing) {
      const knownSha = cleanSha(existing.source.original.sha256)
      if (knownSha && knownSha !== digest) {
        throw Error('原图内容已变化，请刷新后重试')
      }
      let changed = false
      if (!knownSha) {
        existing.source.original.sha256 = digest
        bySha256.set(digest, existing.source.key)
        changed = true
      }
      if (existing.source.original.kind === resolved.kind
        && existing.source.original.id === resolved.id) {
        const nextOriginal = aliasMetadata(resolved, existing.source.original)
        for (const field of ['src', 'width', 'height', 'mime']) {
          if (existing.source.original[field] !== nextOriginal[field]) {
            existing.source.original[field] = nextOriginal[field]
            changed = true
          }
        }
      }
      const added = putStoredAlias(
        existing.source,
        resolved.kind,
        resolved.id,
        resolved,
        existing.source.original,
      )
      if (added.changed) {
        aliases.set(added.key, existing.source.key)
        changed = true
      }
      if (changed) persist()
      return { source: existing.source, original: added.alias }
    }
    let source = findBySha256(digest)
    if (!source) {
      source = {
        key: digest,
        original: {
          kind: resolved.kind,
          id: resolved.id,
          ...aliasMetadata(resolved),
          sha256: digest,
        },
        aliases: {},
        versions: [],
        coverId: null,
        createdAt: new Date().toISOString(),
      }
      state.sources[digest] = source
      bySha256.set(digest, digest)
    } else if (source.original.kind !== 'studio' && resolved.kind === 'studio') {
      source.original = {
        kind: resolved.kind,
        id: resolved.id,
        ...aliasMetadata(resolved),
        sha256: digest,
      }
    }
    const added = putStoredAlias(source, resolved.kind, resolved.id, resolved, source.original)
    aliases.set(added.key, source.key)
    persist()
    return { source, original: added.alias }
  }

  function image(id) {
    const found = findVersion(id)
    if (!found || typeof found.version.filename !== 'string') return null
    const filename = found.version.filename
    if (path.basename(filename) !== filename || /[\\/]/.test(filename)) return null
    const target = path.join(filesDir, filename)
    if (!isWithin(filesDir, target)) return null
    try {
      const stat = fs.lstatSync(target)
      if (stat.isSymbolicLink() || !stat.isFile()) return null
      const realFiles = fs.realpathSync(filesDir)
      const realTarget = fs.realpathSync(target)
      if (!isWithin(realFiles, realTarget)) return null
      const mime = found.version.mime
      if (!MIME.has(mime)) return null
      return { path: realTarget, mime }
    } catch {
      return null
    }
  }

  return {
    baseDir,
    filesDir,
    stateFile,
    load,
    persist,
    writeVersionFile,
    findVersion,
    findSource,
    findBySha256,
    linkAlias,
    registerSource,
    image,
  }
}

export { STATE_VERSION }
