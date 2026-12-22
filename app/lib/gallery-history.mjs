import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SHA256 = /^[0-9a-f]{64}$/
const VERDICTS = new Set(['adopted', 'kept', 'rejected', 'pending'])
const HISTORY_SOURCES = new Set(['sop', 'community', 'studio'])
const META_KEYS = new Set([
  'prompt', 'negative', 'seed', 'base', 'loras', 'steps', 'cfg', 'sampler',
  'scheduler', 'denoise', 'width', 'height', 'workflow', 'workflowHash',
  'source', 'parentImageId',
])
const MIN_LORA_STRENGTH = -20
const MAX_LORA_STRENGTH = 20
const MAX_IMAGE_DIMENSION = 1_000_000
const IS_WINDOWS = process.platform === 'win32'
const CONTROL = /[\u0000-\u001f\u007f]/
const MAX_JOBS_BYTES = 64 * 1024 * 1024
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024
const MANUAL_TABLE = 'gallery_manual_verdicts'

const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function cleanRoot(root) {
  if (typeof root !== 'string' || !root.trim() || root.length > 4096
    || root.includes('\0') || CONTROL.test(root) || !path.isAbsolute(root)) {
    throw Error('作品库目录无效')
  }
  return path.resolve(root)
}

function cleanSha(value) {
  if (typeof value !== 'string') return null
  const id = value.trim().toLowerCase()
  return SHA256.test(id) ? id : null
}

function strictVerdict(value) {
  if (typeof value !== 'string') return null
  const verdict = value.trim().toLowerCase()
  return VERDICTS.has(verdict) ? verdict : null
}

function structuredVerdict(value, { review = false } = {}) {
  if (typeof value !== 'string') return null
  const verdict = value.trim().toLowerCase()
  if (VERDICTS.has(verdict)) return verdict
  if (review && (verdict === 'undo' || verdict === 'read')) return 'pending'
  if (verdict === 'evidence') return 'pending'
  if (verdict === 'selected' || verdict === 'approved') return 'kept'
  if (verdict === 'reject' || verdict === 'discarded' || verdict === 'discard' || verdict === 'deleted') {
    return 'rejected'
  }
  return null
}

function cleanProject(value) {
  if (typeof value !== 'string') return ''
  const project = value.replace(/\0/g, '').trim().normalize('NFC')
  if (!project || project.length > 200 || CONTROL.test(project)) return ''
  return project
}

function cleanMs(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return 0
  return Math.min(Math.trunc(number), Number.MAX_SAFE_INTEGER)
}

function pathKey(value, root) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return null
  const resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value)
  return IS_WINDOWS ? resolved.toLowerCase() : resolved
}

function safeDbPath(root) {
  return path.join(root, 'gallery.sqlite')
}

function existingRegularFile(file) {
  try {
    const stat = fs.lstatSync(file)
    return stat.isFile() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

function openReadOnly(file) {
  if (!existingRegularFile(file)) return null
  try {
    const db = new DatabaseSync(file, { readOnly: true })
    try { db.exec('PRAGMA busy_timeout=2000') } catch {}
    return db
  } catch {
    return null
  }
}

function tableExists(db, table) {
  try {
    return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table))
  } catch {
    return false
  }
}

function cloneBounded(value, depth = 0) {
  if (depth > 6) return undefined
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    if (value.length > 200) return undefined
    const result = []
    for (const item of value) {
      const cloned = cloneBounded(item, depth + 1)
      if (cloned !== undefined) result.push(cloned)
    }
    return result
  }
  if (!isRecord(value)) return undefined
  const result = {}
  for (const [key, item] of Object.entries(value)) {
    if (!key || key.length > 128) continue
    const cloned = cloneBounded(item, depth + 1)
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
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!/^-?\d+$/.test(text) || text.length > 128) return undefined
  const number = Number(text)
  return Number.isSafeInteger(number) ? number : text
}

function safeModelName(value) {
  if (typeof value !== 'string') return null
  const normalized = value.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalized || CONTROL.test(normalized)) return null
  const parts = normalized.split('/')
  const base = parts[parts.length - 1]
  if (!base || /^(?:none|null|undefined)$/i.test(base)) return null
  return base.slice(0, 256)
}

function cleanMetaToken(value, maxLength = 256) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > maxLength || CONTROL.test(text)) return null
  if (/^(?:none|null|undefined)$/i.test(text) || /[\\/]/.test(text) || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    return null
  }
  return text
}

function sanitizeLoras(value) {
  if (!Array.isArray(value)) return undefined
  const loras = []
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
    loras.push({ name, strength })
    if (loras.length >= 64) break
  }
  return loras.length ? loras : undefined
}

function sanitizeMeta(value) {
  if (!isRecord(value)) return {}
  const output = {}
  for (const key of META_KEYS) {
    if (!own(value, key) || value[key] === undefined) continue
    const item = value[key]
    if (key === 'loras') {
      const loras = sanitizeLoras(item)
      if (loras) output.loras = loras
      continue
    }
    if (key === 'base') {
      if (item === null) output.base = null
      else {
        const base = safeModelName(item)
        if (base) output.base = base
      }
      continue
    }
    if (key === 'prompt' || key === 'negative' || key === 'sampler' || key === 'scheduler') {
      if (typeof item === 'string') output[key] = item.slice(0, key === 'prompt' ? 16000 : key === 'negative' ? 8000 : 256)
      else if (item === null) output[key] = null
      continue
    }
    if (key === 'seed') {
      if (item === null) output.seed = null
      else {
        const seed = cleanSeed(item)
        if (seed !== undefined) output.seed = seed
      }
      continue
    }
    if (key === 'steps' || key === 'cfg' || key === 'denoise') {
      if (typeof item === 'number' && Number.isFinite(item)) output[key] = item
      else if (typeof item === 'string' && item.length <= 64) output[key] = item
      else if (item === null) output[key] = null
      continue
    }
    if (key === 'width' || key === 'height') {
      if (item === null) output[key] = null
      else {
        const dimension = cleanDimension(item)
        if (dimension !== undefined) output[key] = dimension
      }
      continue
    }
    if (key === 'workflowHash' || key === 'source' || key === 'parentImageId') {
      if (item === null) output[key] = null
      else {
        const token = cleanMetaToken(item, key === 'parentImageId' ? 512 : 256)
        if (token) output[key] = token
      }
      continue
    }
    if (key === 'workflow') {
      if (typeof item === 'string') output.workflow = item.slice(0, 256)
      else if (item === null) output.workflow = null
      else {
        const cloned = cloneBounded(item)
        if (cloned !== undefined) output.workflow = cloned
      }
    }
  }
  return output
}

function parseJson(value) {
  if (typeof value !== 'string' || !value) return null
  try { return JSON.parse(value) } catch { return null }
}

function addSet(map, key, value) {
  if (!key || !value) return
  let set = map.get(key)
  if (!set) {
    set = new Set()
    map.set(key, set)
  }
  set.add(value)
}

function pairKey(jobId, imageId) {
  return `${jobId}\0${imageId}`
}

function readManualRows(db) {
  const map = new Map()
  if (!db || !tableExists(db, MANUAL_TABLE)) return map
  try {
    for (const row of db.prepare(`SELECT id, verdict FROM ${MANUAL_TABLE}`).all()) {
      const id = cleanSha(row.id)
      const verdict = strictVerdict(row.verdict)
      if (id && verdict) map.set(id, verdict)
    }
  } catch {}
  return map
}

function readGallery(db, root) {
  if (!db || !tableExists(db, 'gallery_images') || !tableExists(db, 'gallery_aliases')) return null
  let imageRows
  try {
    imageRows = db.prepare(`
      SELECT i.id, i.section, i.created_at, i.meta, i.image_id, i.job_id
      FROM gallery_images i
      WHERE EXISTS (
        SELECT 1 FROM gallery_aliases a WHERE a.image_id=i.id AND a.active=1
      )
      ORDER BY i.created_at DESC, i.id ASC
    `).all()
  } catch {
    return null
  }
  let aliasRows
  try {
    aliasRows = db.prepare(`
      SELECT path_key, path, image_id, active, source_image_id, job_id
      FROM gallery_aliases
    `).all()
  } catch {
    try {
      aliasRows = db.prepare('SELECT path_key, path, image_id, active FROM gallery_aliases').all()
    } catch {
      return null
    }
  }

  const images = new Map()
  const sourceIds = new Map()
  const inferredSourceIds = new Map()
  const jobPairs = new Map()
  const paths = new Map()
  for (const row of imageRows) {
    const id = cleanSha(row.id)
    if (!id) continue
    images.set(id, {
      id,
      section: row.section === 'experiment' ? 'experiment' : 'daily',
      createdAt: cleanMs(row.created_at),
      meta: sanitizeMeta(parseJson(row.meta)),
    })
    if (typeof row.image_id === 'string' && row.image_id && row.image_id.length <= 512) {
      addSet(sourceIds, row.image_id, id)
      if (typeof row.job_id === 'string' && row.job_id && row.job_id.length <= 512) {
        addSet(jobPairs, pairKey(row.job_id, row.image_id), id)
      }
    }
  }
  for (const row of aliasRows) {
    const id = cleanSha(row.image_id)
    if (!id || !images.has(id)) continue
    if (typeof row.path_key === 'string' && row.path_key) {
      const key = IS_WINDOWS ? row.path_key.toLowerCase() : row.path_key
      addSet(paths, key, id)
    }
    if (typeof row.path === 'string' && row.path) {
      const key = pathKey(row.path, root)
      if (key) addSet(paths, key, id)
    }
    if (typeof row.source_image_id === 'string' && row.source_image_id && row.source_image_id.length <= 512) {
      addSet(sourceIds, row.source_image_id, id)
      if (typeof row.job_id === 'string' && row.job_id && row.job_id.length <= 512) {
        addSet(jobPairs, pairKey(row.job_id, row.source_image_id), id)
      }
    }
  }
  return { imageRows, images, sourceIds, inferredSourceIds, jobPairs, paths }
}

function singleSetValue(set) {
  return set && set.size === 1 ? set.values().next().value : null
}

function resolveByToken(token, gallery, jobId = '') {
  if (typeof token !== 'string' || !token || token.length > 512) return null
  if (jobId) {
    const exact = singleSetValue(gallery.jobPairs.get(pairKey(jobId, token)))
    if (exact) return exact
  }
  const digest = cleanSha(token)
  if (digest && gallery.images.has(digest)) return digest
  const direct = gallery.sourceIds.get(token)
  const inferred = gallery.inferredSourceIds.get(token)
  const candidates = direct && inferred
    ? new Set([...direct, ...inferred])
    : direct || inferred
  return singleSetValue(candidates)
}

function inferHistorySourceId(gallery, row, payload, id) {
  const candidates = []
  if (typeof payload.imageId === 'string' && payload.imageId.trim()) {
    candidates.push(payload.imageId.trim())
  }
  if (row.source === 'studio' && typeof row.sourceId === 'string' && row.sourceId.trim()) {
    candidates.push(row.sourceId.trim())
  }
  for (const token of candidates) {
    if (!token || token.length > 512 || CONTROL.test(token)) continue
    addSet(gallery.inferredSourceIds, token, id)
  }
}

function resolveHistoryRow(row, gallery) {
  let payload
  try {
    if (typeof row.payload !== 'string' || row.payload.length > MAX_PAYLOAD_BYTES) return null
    payload = JSON.parse(row.payload)
  } catch {
    return null
  }
  if (!isRecord(payload) || payload.available === false || payload.requiresCheck === true) return null

  const rowDigest = cleanSha(row.digest)
  const payloadDigest = cleanSha(payload.digest)
  const digest = rowDigest || payloadDigest
  if (digest) {
    return gallery.images.has(digest) ? { id: digest, payload } : null
  }

  if (typeof payload.path === 'string' && payload.path && !payload.path.includes('\0')) {
    const key = pathKey(payload.path, row.root || '')
    if (key) {
      const byPath = singleSetValue(gallery.paths.get(key))
      if (byPath) return { id: byPath, payload }
    }
  }

  const token = typeof payload.imageId === 'string' && payload.imageId.trim()
    ? payload.imageId.trim()
    : row.source === 'studio' && typeof row.sourceId === 'string'
      ? row.sourceId
      : ''
  const byToken = resolveByToken(token, gallery, isRecord(payload) && typeof payload.jobId === 'string' ? payload.jobId : '')
  return byToken ? { id: byToken, payload } : null
}

function addProject(projects, id, value) {
  const project = cleanProject(value)
  if (!project) return
  let set = projects.get(id)
  if (!set) {
    set = new Set()
    projects.set(id, set)
  }
  set.add(project)
}

function readStudio(db, gallery, projects, root) {
  const history = new Map()
  const reviews = new Map()
  if (!db) return { history, reviews }

  if (tableExists(db, 'history')) {
    let rows = []
    try {
      rows = db.prepare('SELECT rowid AS seq, source, sourceId, project, digest, payload FROM history ORDER BY rowid ASC').all()
    } catch {
      try {
        rows = db.prepare('SELECT source, sourceId, project, digest, payload FROM history').all()
      } catch {
        rows = []
      }
    }
    for (const row of rows) {
      if (!HISTORY_SOURCES.has(row.source)) continue
      const match = resolveHistoryRow({ ...row, root }, gallery)
      if (!match) continue
      const { id, payload } = match
      inferHistorySourceId(gallery, row, payload, id)
      addProject(projects, id, row.project)
      addProject(projects, id, payload.project)
      const verdict = structuredVerdict(payload.verdict)
      if (!verdict) continue
      history.set(id, {
        verdict,
        seq: Number.isSafeInteger(Number(row.seq)) ? Number(row.seq) : history.size,
      })
    }
  }

  if (tableExists(db, 'reviews')) {
    let rows = []
    try {
      rows = db.prepare(`
        SELECT r.imageId, r.project, r.verdict, r.rev, r.at
        FROM reviews r
        JOIN (
          SELECT imageId, MAX(rev) AS max_rev FROM reviews GROUP BY imageId
        ) latest ON r.imageId=latest.imageId AND r.rev=latest.max_rev
      `).all()
    } catch {
      rows = []
    }
    for (const row of rows) {
      const id = resolveByToken(row.imageId, gallery)
      if (!id) continue
      addProject(projects, id, row.project)
      const verdict = structuredVerdict(row.verdict, { review: true })
      if (!verdict) continue
      const previous = reviews.get(id)
      const rank = Number(row.rev)
      if (!previous || (Number.isFinite(rank) && rank > previous.rev)) {
        reviews.set(id, {
          verdict,
          rev: Number.isFinite(rank) ? rank : 0,
          project: cleanProject(row.project),
        })
      }
    }
  }
  return { history, reviews }
}

function readJobs(root, gallery, projects, links) {
  const jobs = new Map()
  const renderCandidates = new Map()
  const file = path.join(root, 'jobs.json')
  let raw
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_JOBS_BYTES) {
      return { verdicts: jobs, renderMeta: new Map() }
    }
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return { verdicts: jobs, renderMeta: new Map() }
  }
  let parsed
  try { parsed = JSON.parse(raw) } catch { return { verdicts: jobs, renderMeta: new Map() } }
  const list = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.jobs) ? parsed.jobs : []
  let order = 0
  for (const job of list) {
    if (!isRecord(job) || !Array.isArray(job.images)) continue
    const jobId = typeof job.id === 'string' ? job.id : ''
    const jobProject = cleanProject(job.project) || cleanProject(job.project_slug)
    const render = sanitizeMeta(job.renderRecord)
    delete render.seed
    for (const image of job.images) {
      if (!isRecord(image) || typeof image.image_id !== 'string' || !image.image_id.trim()) continue
      const token = image.image_id.trim()
      const id = resolveByToken(token, gallery, jobId)
      if (!id) continue
      if (links instanceof Map) {
        // Never assign ambiguous duplicate file content to an arbitrary job.
        if (!links.has(id)) links.set(id, token)
        else if (links.get(id) !== token) links.set(id, null)
      }
      const imageProject = jobProject || cleanProject(image.project)
      if (imageProject) addProject(projects, id, imageProject)
      const candidate = { ...render }
      const seed = cleanSeed(image.seed)
      if (seed !== undefined) candidate.seed = seed
      if (Object.keys(candidate).length) {
        let fields = renderCandidates.get(id)
        if (!fields) {
          fields = new Map()
          renderCandidates.set(id, fields)
        }
        for (const [key, value] of Object.entries(candidate)) {
          let seen = fields.get(key)
          if (!seen) {
            seen = new Map()
            fields.set(key, seen)
          }
          seen.set(JSON.stringify(value), value)
        }
      }
      const explicit = structuredVerdict(image.verdict) ?? structuredVerdict(job.verdict)
      const verdict = explicit ?? (image.selected === true || job.selected === true ? 'adopted' : null)
      if (!verdict) continue
      const rank = Number.isFinite(Number(image.at)) ? Number(image.at)
        : Number.isFinite(Number(job.end)) ? Number(job.end)
          : Number.isFinite(Number(job.start)) ? Number(job.start)
            : order
      const previous = jobs.get(id)
      if (!previous || rank >= previous.rank) {
        jobs.set(id, { verdict, rank, order: order++ })
      }
    }
  }
  const renderMeta = new Map()
  for (const [id, fields] of renderCandidates) {
    const meta = {}
    for (const [key, seen] of fields) {
      if (seen.size === 1) meta[key] = seen.values().next().value
    }
    if (Object.keys(meta).length) renderMeta.set(id, meta)
  }
  return { verdicts: jobs, renderMeta }
}

function mergeMissingMeta(existing, supplement) {
  if (!isRecord(existing) || !isRecord(supplement)) return existing
  let merged = null
  for (const key of META_KEYS) {
    if (own(existing, key) || !own(supplement, key) || supplement[key] === undefined || supplement[key] === null) continue
    const value = supplement[key]
    if ((Array.isArray(value) && value.length === 0)
      || (isRecord(value) && Object.keys(value).length === 0)) continue
    if (!merged) merged = { ...existing }
    merged[key] = value
  }
  return merged || existing
}

function projectFor(id, projects) {
  const set = projects.get(id)
  if (!set || !set.size) return ''
  if (set.size > 1) return ''
  return set.values().next().value
}

function effectiveVerdict(id, manual, studio, jobs) {
  if (manual.has(id)) return manual.get(id)
  if (studio.reviews.has(id)) return studio.reviews.get(id).verdict
  const history = studio.history.get(id)
  if (history && history.verdict !== 'pending') return history.verdict
  if (jobs.has(id)) return jobs.get(id).verdict
  if (history) return history.verdict
  return 'pending'
}

export function galleryHistory(root, links) {
  const resolvedRoot = cleanRoot(root)
  const galleryDb = openReadOnly(safeDbPath(resolvedRoot))
  if (!galleryDb) return []
  let gallery
  try {
    gallery = readGallery(galleryDb, resolvedRoot)
  } finally {
    try { galleryDb.close() } catch {}
  }
  if (!gallery) return []

  const studioDb = openReadOnly(path.join(resolvedRoot, 'studio.sqlite'))
  const projects = new Map()
  let studio
  try {
    studio = readStudio(studioDb, gallery, projects, resolvedRoot)
  } finally {
    try { studioDb?.close() } catch {}
  }
  const jobData = readJobs(resolvedRoot, gallery, projects, links)

  const manualDb = openReadOnly(safeDbPath(resolvedRoot))
  let manual = new Map()
  try {
    manual = readManualRows(manualDb)
  } finally {
    try { manualDb?.close() } catch {}
  }

  return gallery.imageRows.flatMap(row => {
    const id = cleanSha(row.id)
    if (!id || !gallery.images.has(id)) return []
    const image = gallery.images.get(id)
    const meta = mergeMissingMeta(image.meta, jobData.renderMeta.get(id))
    return [{
      id,
      section: image.section,
      createdAt: image.createdAt,
      meta,
      verdict: effectiveVerdict(id, manual, studio, jobData.verdicts),
      project: projectFor(id, projects),
    }]
  })
}

export function setGalleryVerdict(root, id, verdict) {
  const resolvedRoot = cleanRoot(root)
  const imageId = cleanSha(id)
  if (!imageId) throw Error('作品编号无效')
  const nextVerdict = strictVerdict(verdict)
  if (!nextVerdict) throw Error('作品评价无效')
  const file = safeDbPath(resolvedRoot)
  if (!existingRegularFile(file)) throw Error('作品库未建立')
  let db
  try {
    db = new DatabaseSync(file)
    db.exec('PRAGMA busy_timeout=4000')
    if (!tableExists(db, 'gallery_images')) throw Error('作品库未建立')
    if (!db.prepare('SELECT 1 FROM gallery_images WHERE id=?').get(imageId)) throw Error('作品未登记')
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ${MANUAL_TABLE}(
          id TEXT PRIMARY KEY,
          verdict TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `)
      db.prepare(`
        INSERT INTO ${MANUAL_TABLE}(id, verdict, updated_at) VALUES(?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET verdict=excluded.verdict, updated_at=excluded.updated_at
      `).run(imageId, nextVerdict, Date.now())
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    }
  } catch (error) {
    if (error?.message === '作品未登记' || error?.message === '作品库未建立') throw error
    throw Error('作品评价保存失败')
  } finally {
    try { db?.close() } catch {}
  }
}

export function galleryVerdicts(root, ids) {
  const resolvedRoot = cleanRoot(root)
  if (!Array.isArray(ids)) return {}
  const wanted = [...new Set(ids.map(cleanSha).filter(Boolean))]
  if (!wanted.length) return {}
  const db = openReadOnly(safeDbPath(resolvedRoot))
  if (!db) return {}
  const result = {}
  try {
    if (!tableExists(db, MANUAL_TABLE)) return result
    const statement = db.prepare(`SELECT verdict FROM ${MANUAL_TABLE} WHERE id=?`)
    for (const id of wanted) {
      const row = statement.get(id)
      const verdict = strictVerdict(row?.verdict)
      if (verdict) result[id] = verdict
    }
  } catch {
    return {}
  } finally {
    try { db.close() } catch {}
  }
  return result
}
