import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const IMAGE_EXT = /\.(?:png|jpe?g|webp)$/i
const SOURCES = new Set(['comfy', 'studio', 'experiment', 'legacy'])
const SECTIONS = new Set(['daily', 'experiment'])
const HISTORY_SOURCES = new Set(['community', 'sop', 'studio'])
const CONTROL = /[\u0000-\u001f\u007f]/
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i
const EXCLUDED_SEGMENTS = new Set([
  'uploads', 'references', 'trash', '$recycle.bin', 'recycler',
  'system volume information', '回收站',
  'qa', 'qa-crops', 'qa-crops-final', 'qa-metrics', 'qa-metrics-final',
  'qa_crops', 'crops', 'inspect', 'backup_old', '_pick', '_tmp',
])
const QA_CROP_SEGMENT_RE = /^(?:qa[-_]|crops[-_]|check[-_])/i
const QA_CROP_FILE_RE = /(?:^|[_-])tmp\.(?:png|jpe?g|webp)$|(?:^|[-_])(?:紧裁|并排放大)(?:[-_.]|$)|^crop[-_]/i
const EXPERIMENT_SEGMENTS = new Set([
  'studiobatch1219', '_lora_probe', 'sop-smoke-test', 'riotests',
  'keyed_test', '_probes', 'probe2', 'ab-tests', 'p6-iteration', 'p7-reports',
])

const LIMITS = Object.freeze({
  prompt: 16000,
  negative: 8000,
  label: 256,
  workflow: 256,
  sampler: 128,
  note: 800,
  loras: 16,
  imageId: 256,
  json: 4 * 1024 * 1024,
  jobs: 64 * 1024 * 1024,
  state: 32 * 1024 * 1024,
  config: 1024 * 1024,
  path: 4096,
})

const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function pathKey(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function within(base, target) {
  const from = process.platform === 'win32' ? path.resolve(base).toLowerCase() : path.resolve(base)
  const to = process.platform === 'win32' ? path.resolve(target).toLowerCase() : path.resolve(target)
  const relative = path.relative(from, to)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function isExcludedSegment(value) {
  if (typeof value !== 'string' || !value) return false
  if (value === '.' || value === '..') return false
  if (value.startsWith('.')) return true
  const lower = value.toLowerCase()
  return EXCLUDED_SEGMENTS.has(lower) || QA_CROP_SEGMENT_RE.test(lower)
}

function isExcludedPath(value, base = null) {
  let raw = path.resolve(value)
  if (base && within(base, raw)) raw = path.relative(base, raw)
  const segments = raw.split(/[\\/]+/).filter(Boolean)
  if (segments.some(isExcludedSegment)) return true
  const last = segments.at(-1)
  return Boolean(last && IMAGE_EXT.test(last) && QA_CROP_FILE_RE.test(last))
}

function cleanPrompt(value, max) {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/\0/g, '')
  return cleaned ? cleaned.slice(0, max) : undefined
}

function cleanNote(value) {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/\0/g, '').trim().slice(0, LIMITS.note)
  return cleaned || undefined
}

function cleanLabel(value, max = LIMITS.label) {
  if (typeof value !== 'string') return undefined
  let textValue = value.replace(/\0/g, '').trim()
  if (!textValue || URL_LIKE.test(textValue)) return undefined
  textValue = textValue.split(/[\\/]+/).filter(Boolean).at(-1) ?? ''
  if (!textValue || textValue === '..' || /^[a-z]:/i.test(textValue)) return undefined
  textValue = textValue.slice(0, max)
  return textValue || undefined
}

function cleanImageId(value) {
  if (typeof value !== 'string') return undefined
  const textValue = value.trim()
  if (!textValue || textValue.length > LIMITS.imageId || CONTROL.test(textValue)
    || /[\\/]/.test(textValue) || textValue === '.' || textValue === '..' || textValue.includes('..')) {
    return undefined
  }
  return textValue
}

function finiteNumber(value, { integer = false, min = -Infinity, max = Infinity } = {}) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number) || number < min || number > max) return undefined
  if (integer && !Number.isSafeInteger(number)) return undefined
  return number === 0 ? 0 : number
}

function normalizeStrength(value) {
  return finiteNumber(value, { min: -100, max: 100 })
}

function normalizeLoras(value) {
  let rows
  if (Array.isArray(value)) rows = value
  else if (isRecord(value)) rows = Object.values(value)
  else return undefined
  const loras = []
  for (const row of rows) {
    let name
    let strength
    if (typeof row === 'string') {
      name = cleanLabel(row)
    } else if (isRecord(row)) {
      name = cleanLabel(row.name ?? row.lora_name ?? row.lora ?? row.file ?? row.id)
      strength = normalizeStrength(row.strength ?? row.weight ?? row.strengthModel ?? row.strength_model)
    }
    if (!name) continue
    loras.push({ name, strength: strength === undefined ? null : strength })
    if (loras.length >= LIMITS.loras) break
  }
  return loras.length ? loras : undefined
}

function lorasFromVars(vars) {
  if (!isRecord(vars)) return undefined
  const loras = []
  const entries = Object.entries(vars)
  for (const [key, value] of entries) {
    const match = /(?:^|[._])(?:lora_name|lora)(?:_(\d+))?$/i.exec(key)
    if (!match || typeof value !== 'string') continue
    const suffix = match[1] ? `_${match[1]}` : ''
    const strengthKey = entries.find(([candidate]) => {
      const normalized = candidate.match(/(?:strength_model|strength_model_|strength)(?:_(\d+))?$/i)
      if (!normalized) return false
      return (normalized[1] ? `_${normalized[1]}` : '') === suffix
    })?.[0]
    const strength = strengthKey === undefined ? undefined : normalizeStrength(vars[strengthKey])
    const name = cleanLabel(value)
    if (name) loras.push({ name, strength: strength === undefined ? null : strength })
    if (loras.length >= LIMITS.loras) break
  }
  return loras.length ? loras : undefined
}

function compactMeta(meta) {
  const output = {}
  if (meta.prompt !== undefined) output.prompt = meta.prompt
  if (meta.negative !== undefined) output.negative = meta.negative
  if (meta.seed !== undefined) output.seed = meta.seed
  if (meta.base !== undefined) output.base = meta.base
  if (meta.loras !== undefined && meta.loras.length) output.loras = meta.loras
  if (meta.steps !== undefined) output.steps = meta.steps
  if (meta.cfg !== undefined) output.cfg = meta.cfg
  if (meta.sampler !== undefined) output.sampler = meta.sampler
  if (meta.workflow !== undefined) output.workflow = meta.workflow
  return output
}

function mergeMeta(...metas) {
  const output = {}
  for (const meta of metas) {
    if (!isRecord(meta)) continue
    for (const [key, value] of Object.entries(meta)) {
      if (value === undefined) continue
      if (output[key] !== undefined) continue
      if (key === 'loras') {
        if (Array.isArray(value) && value.length) output.loras = value.map(row => ({ ...row }))
      } else {
        output[key] = value
      }
    }
  }
  return compactMeta(output)
}

function metaFromSidecar(sidecar) {
  if (!isRecord(sidecar)) return {}
  const generation = isRecord(sidecar.sop?.generation) ? sidecar.sop.generation : null
  const vars = isRecord(sidecar.vars) ? sidecar.vars
    : isRecord(generation?.effective_vars) ? generation.effective_vars : {}
  const loras = normalizeLoras(sidecar.loras)
    ?? normalizeLoras(vars.loras)
    ?? lorasFromVars(vars)
  return compactMeta({
    prompt: cleanPrompt(sidecar.prompt, LIMITS.prompt)
      ?? cleanPrompt(generation?.prompt, LIMITS.prompt)
      ?? cleanPrompt(vars.prompt, LIMITS.prompt),
    negative: cleanPrompt(sidecar.negative, LIMITS.negative)
      ?? cleanPrompt(sidecar.negativePrompt, LIMITS.negative)
      ?? cleanPrompt(vars.negative, LIMITS.negative)
      ?? cleanPrompt(vars.negative_prompt, LIMITS.negative),
    seed: finiteNumber(sidecar.seed, { integer: true, min: 0 })
      ?? finiteNumber(generation?.seed, { integer: true, min: 0 })
      ?? finiteNumber(vars.seed, { integer: true, min: 0 })
      ?? finiteNumber(vars.noise_seed, { integer: true, min: 0 }),
    base: cleanLabel(sidecar.base ?? sidecar.baseModel ?? vars.base ?? vars.base_model
      ?? vars.ckpt_name ?? vars.unet_name),
    loras,
    steps: finiteNumber(sidecar.steps, { integer: true, min: 1, max: 100000 })
      ?? finiteNumber(vars.steps, { integer: true, min: 1, max: 100000 })
      ?? finiteNumber(vars.ks_steps, { integer: true, min: 1, max: 100000 }),
    cfg: finiteNumber(sidecar.cfg, { min: 0, max: 1000 })
      ?? finiteNumber(vars.cfg, { min: 0, max: 1000 })
      ?? finiteNumber(vars.cfg_scale, { min: 0, max: 1000 }),
    sampler: cleanLabel(sidecar.sampler ?? vars.sampler_name ?? vars.sampler, LIMITS.sampler),
    workflow: cleanLabel(
      sidecar.workflowId
      ?? sidecar.workflow?.id
      ?? (typeof sidecar.workflow === 'string' ? sidecar.workflow : undefined),
      LIMITS.workflow,
    ),
  })
}

function selectionMeta(selection) {
  if (!isRecord(selection)) return {}
  return compactMeta({
    base: cleanLabel(selection.baseName ?? selection.base ?? selection.baseId),
    loras: normalizeLoras(selection.loras),
  })
}

function metaFromJob(job, image) {
  if (!isRecord(job)) return {}
  return mergeMeta(
    selectionMeta(job.modelSelection),
    compactMeta({
      prompt: cleanPrompt(job.prompt, LIMITS.prompt),
      negative: cleanPrompt(job.negative, LIMITS.negative),
      seed: finiteNumber(image?.seed, { integer: true, min: 0 })
        ?? finiteNumber(job.seed, { integer: true, min: 0 })
        ?? finiteNumber(job.args?.seed, { integer: true, min: 0 }),
      loras: normalizeLoras(job.loras),
      steps: finiteNumber(job.steps, { integer: true, min: 1, max: 100000 })
        ?? finiteNumber(job.args?.steps, { integer: true, min: 1, max: 100000 }),
      cfg: finiteNumber(job.cfg, { min: 0, max: 1000 })
        ?? finiteNumber(job.args?.cfg, { min: 0, max: 1000 }),
      sampler: cleanLabel(job.sampler ?? job.args?.sampler_name ?? job.args?.sampler, LIMITS.sampler),
      workflow: cleanLabel(job.template ?? job.workflowId, LIMITS.workflow),
    }),
  )
}

function metaFromHistory(row) {
  if (!isRecord(row)) return {}
  const params = isRecord(row.params) ? row.params : {}
  return compactMeta({
    prompt: cleanPrompt(row.prompt, LIMITS.prompt) ?? cleanPrompt(params.prompt, LIMITS.prompt),
    negative: cleanPrompt(row.negative, LIMITS.negative)
      ?? cleanPrompt(params.negative, LIMITS.negative)
      ?? cleanPrompt(params.negative_prompt, LIMITS.negative),
    seed: finiteNumber(row.seed, { integer: true, min: 0 })
      ?? finiteNumber(params.seed, { integer: true, min: 0 })
      ?? finiteNumber(params.noise_seed, { integer: true, min: 0 }),
    base: cleanLabel(params.base ?? params.base_model ?? params.ckpt_name ?? params.unet_name),
    loras: normalizeLoras(params.loras) ?? normalizeLoras(params.lora),
    steps: finiteNumber(params.steps, { integer: true, min: 1, max: 100000 })
      ?? finiteNumber(params.ks_steps, { integer: true, min: 1, max: 100000 }),
    cfg: finiteNumber(params.cfg, { min: 0, max: 1000 })
      ?? finiteNumber(params.cfg_scale, { min: 0, max: 1000 }),
    sampler: cleanLabel(params.sampler_name ?? params.sampler, LIMITS.sampler),
    workflow: cleanLabel(row.workflow, LIMITS.workflow),
  })
}

function metaFromSelection(selection, extra = {}) {
  if (!isRecord(selection)) return {}
  return mergeMeta(
    selectionMeta(selection),
    compactMeta({
      prompt: cleanPrompt(extra.prompt, LIMITS.prompt),
      negative: cleanPrompt(extra.negative, LIMITS.negative),
      seed: finiteNumber(extra.seed, { integer: true, min: 0 }),
      workflow: cleanLabel(extra.workflow, LIMITS.workflow),
    }),
  )
}

function normalizeVerdict(value) {
  if (typeof value !== 'string') return undefined
  const verdict = value.trim().toLowerCase()
  if (['adopted', 'kept', 'pending', 'rejected'].includes(verdict)) return verdict
  if (['selected', 'approved'].includes(verdict)) return 'kept'
  if (['reject', 'discarded', 'discard', 'deleted'].includes(verdict)) return 'rejected'
  return undefined
}

function feedbackFrom({ job, image, history } = {}) {
  const explicit = normalizeVerdict(image?.verdict ?? job?.verdict ?? history?.verdict)
  const selected = image?.selected === true || job?.selected === true
  const verdict = explicit ?? (selected ? 'adopted' : undefined)
  const note = cleanNote(job?.notes ?? job?.note ?? image?.notes ?? image?.note)
    ?? cleanNote(history?.note)
  if (!verdict && !note) return undefined
  if (verdict === 'pending' && !note) return undefined
  if (!verdict) return note
  return note ? `${verdict}: ${note}` : verdict
}

/**
 * 作品目录的唯一裁决入口。
 *
 * 策略：**拒绝符号链接 / junction**，并给出明确原因。理由与安全属性：
 * 旧代码里设置页自检用 `statSync`（跟随链接）判 `ok:true`，而扫描用 `lstatSync`
 * 直接否决，于是「添加 junction 作品目录」在设置页显示正常、实际扫出 0 张图。
 * 两边改为同一条规则后不会再出现这种自相矛盾。
 *
 * 选「拒绝」而不是「跟随但校验真实路径」是因为扫描侧还要枚举子目录、读 sidecar、
 * 按 root 归属分类；允许链接会让「一个文件属于哪个 root」依赖真实路径归并，
 * 配置根一旦是链接，`roots` 里的 dir 与实际文件路径不再同源，`configuredSpecFor`
 * 的归属判断会漂移。拒绝链接让「配置里的 dir == 实际扫描的 dir」始终成立，
 * 链接因此无法把扫描带出任何已配置根（no path escape）。
 */
export function galleryDirectoryStatus(directory) {
  if (typeof directory !== 'string' || !directory || directory.includes('\0') || CONTROL.test(directory)) {
    return { ok: false, reason: '目录路径为空或含非法字符' }
  }
  const lexical = path.resolve(directory)
  if (lexical.length > LIMITS.path) return { ok: false, reason: '目录路径过长' }
  if (isExcludedPath(lexical)) return { ok: false, reason: '该目录属于排除项（隐藏目录、回收站或临时目录）' }
  try {
    const stat = fs.lstatSync(lexical)
    if (stat.isSymbolicLink() || isLinkedPath(lexical)) {
      return { ok: false, reason: '不支持符号链接或 junction 作品目录，请改为直接选择真实目录' }
    }
    if (!stat.isDirectory()) return { ok: false, reason: '不是文件夹' }
    return { ok: true, dir: lexical }
  } catch {
    return { ok: false, reason: '目录不存在或无法访问' }
  }
}

// Windows 的 junction 在 Node 里 `lstat` 表现为符号链接；上面的判断已覆盖。
// 这里保留一个显式入口，方便自检与扫描共用同一套判定。
function isLinkedPath(target) {
  try {
    const stat = fs.lstatSync(target)
    return stat.isSymbolicLink()
  } catch {
    return false
  }
}

function safeBase(directory) {
  const status = galleryDirectoryStatus(directory)
  if (!status.ok) return null
  const lexical = status.dir
  try {
    return { lexical, real: fs.realpathSync.native(lexical) }
  } catch {
    return null
  }
}

function safeDirectory(base, directory) {
  if (!base || typeof directory !== 'string' || !directory || directory.includes('\0') || CONTROL.test(directory)) return null
  const lexical = path.resolve(directory)
  if (!within(base.lexical, lexical) || isExcludedPath(lexical, base.lexical)) return null
  try {
    const stat = fs.lstatSync(lexical)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null
    const relative = path.relative(base.lexical, lexical)
    let cursor = base.lexical
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, segment)
      const item = fs.lstatSync(cursor)
      if (item.isSymbolicLink() || !item.isDirectory()) return null
    }
    const real = fs.realpathSync.native(lexical)
    if (!within(base.real, real)) return null
    return { lexical, real }
  } catch {
    return null
  }
}

function safeFile(base, file, { extendable = false } = {}) {
  if (!base || typeof file !== 'string' || !file || file.includes('\0') || CONTROL.test(file)) return null
  const lexical = path.resolve(file)
  if (!extendable && !IMAGE_EXT.test(lexical)) return null
  if (!within(base.lexical, lexical) || isExcludedPath(lexical, base.lexical)) return null
  try {
    const stat = fs.lstatSync(lexical)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    const relative = path.relative(base.lexical, lexical)
    let cursor = base.lexical
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, segment)
      const item = fs.lstatSync(cursor)
      if (item.isSymbolicLink()) return null
    }
    const real = fs.realpathSync.native(lexical)
    if (!within(base.real, real)) return null
    return { lexical, real, size: stat.size }
  } catch {
    return null
  }
}

function readJsonFile(base, file, maxBytes = LIMITS.json, options = {}) {
  const safe = safeFile(base, file, { extendable: true, ...options })
  if (!safe || safe.size > maxBytes) return null
  try {
    return JSON.parse(fs.readFileSync(safe.lexical, 'utf8'))
  } catch {
    return null
  }
}

function readConfig(rootBase, studioRoot) {
  const data = readJsonFile(rootBase, path.join(rootBase.lexical, 'gallery-roots.json'), LIMITS.config)
  if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.roots)) return []
  const roots = []
  const seen = new Set()
  for (const entry of data.roots) {
    if (!isRecord(entry) || typeof entry.dir !== 'string' || !entry.dir.trim()
      || entry.dir.length > LIMITS.path || entry.dir.includes('\0') || CONTROL.test(entry.dir)
      || URL_LIKE.test(entry.dir) || !SOURCES.has(entry.source) || !SECTIONS.has(entry.section)) {
      continue
    }
    const lexical = path.isAbsolute(entry.dir)
      ? path.normalize(entry.dir)
      : path.resolve(studioRoot, entry.dir)
    if (isExcludedPath(lexical)) continue
    const base = safeBase(lexical)
    if (!base) continue
    const key = `${pathKey(base.lexical)}\0${entry.source}\0${entry.section}`
    if (seen.has(key)) continue
    seen.add(key)
    roots.push({ dir: base.lexical, source: entry.source, section: entry.section, base })
  }
  return roots
}

function isExperimentSegment(segment) {
  if (typeof segment !== 'string' || !segment) return false
  const lower = segment.toLowerCase()
  if (EXPERIMENT_SEGMENTS.has(lower)) return true
  if (segment.startsWith('风格实验室-')) return true
  return /(?:试验|验证|对照)/.test(segment)
}

function requestIdIsExperiment(value) {
  return typeof value === 'string' && (value.startsWith('p6-') || value.startsWith('p7-'))
}

export function classifyGalleryFile(filePath, rootSpec = {}) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) return 'daily'
  const spec = typeof rootSpec === 'string' ? { dir: rootSpec } : isRecord(rootSpec) ? rootSpec : {}
  if (spec.job?.experiment === true || spec.section === 'experiment' || spec.source === 'experiment') return 'experiment'
  for (const candidate of [spec.requestId, spec.jobRequestId, spec.job?.requestId, spec.meta?.requestId]) {
    if (requestIdIsExperiment(candidate)) return 'experiment'
  }
  const target = path.resolve(filePath)
  let relative = target
  if (typeof spec.dir === 'string' && spec.dir && !spec.dir.includes('\0')) {
    const base = path.resolve(spec.dir)
    if (within(base, target)) relative = path.relative(base, target)
  }
  const segments = relative.split(/[\\/]+/).filter(Boolean)
  return segments.some(isExperimentSegment) ? 'experiment' : 'daily'
}

function parseJobs(data) {
  if (Array.isArray(data)) return data
  if (isRecord(data) && Array.isArray(data.jobs)) return data.jobs
  return []
}

function safeJobId(value) {
  if (typeof value !== 'string' || !value || value.length > 160 || CONTROL.test(value)) return ''
  if (path.isAbsolute(value) || path.basename(value) !== value || value === '.' || value === '..'
    || isExcludedSegment(value)) {
    return ''
  }
  return value
}

function matchesImageName(name, image) {
  if (!IMAGE_EXT.test(name)) return false
  const stem = name.replace(/\.[^.]+$/, '')
  const imageId = cleanImageId(image?.image_id)
  if (!imageId) return false
  if (stem === imageId) return true
  const batchId = typeof image.batch_id === 'string' && image.batch_id ? image.batch_id : ''
  const tail = imageId.split('-').at(-1)
  return Boolean(batchId && tail && stem.startsWith(`${batchId}_`) && stem.endsWith(`_${tail.padStart(2, '0')}`))
}

function addEnrichment(map, imageId, meta, { experiment = false, jobId } = {}) {
  const id = cleanImageId(imageId)
  if (!id) return
  const previous = map.get(id)
  const next = {
    experiment: previous?.experiment === true || experiment,
    meta: mergeMeta(meta, previous?.meta),
  }
  if (previous?.jobId) next.jobId = previous.jobId
  else {
    const safeId = safeJobId(jobId)
    if (safeId) next.jobId = safeId
  }
  map.set(id, next)
}

function loadP7Records(rootBase, enrichments) {
  const reportsDir = safeDirectory(rootBase, path.join(rootBase.lexical, 'p7-reports'))
  if (reportsDir) {
    let entries = []
    try {
      entries = fs.readdirSync(reportsDir.lexical, { withFileTypes: true })
    } catch {}
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.toLowerCase().endsWith('.json')
        || isExcludedSegment(entry.name)) {
        continue
      }
      const report = readJsonFile(rootBase, path.join(reportsDir.lexical, entry.name))
      if (!isRecord(report) || !Array.isArray(report.rounds)) continue
      for (const round of report.rounds) {
        if (!isRecord(round)) continue
        const meta = compactMeta({
          seed: finiteNumber(report.seed, { integer: true, min: 0 }),
          base: cleanLabel(report.baseId),
          loras: cleanLabel(report.loraId)
            ? [{ name: cleanLabel(report.loraId), strength: normalizeStrength(round.strength) ?? null }]
            : undefined,
          workflow: cleanLabel(report.workflow, LIMITS.workflow),
        })
        addEnrichment(enrichments, round.artifactId, meta, { experiment: true })
      }
    }
  }
  const experience = readJsonFile(rootBase, path.join(rootBase.lexical, 'p7-experience.json'))
  if (Array.isArray(experience)) {
    for (const row of experience) {
      if (!isRecord(row)) continue
      const meta = compactMeta({
        base: cleanLabel(row.baseId),
        loras: cleanLabel(row.loraId)
          ? [{ name: cleanLabel(row.loraId), strength: normalizeStrength(row.strength) ?? null }]
          : undefined,
        workflow: cleanLabel(row.workflow, LIMITS.workflow),
      })
      addEnrichment(enrichments, row.artifactId, meta, { experiment: true })
    }
  }
}

function loadDailyRecords(rootBase, enrichments) {
  const state = readJsonFile(rootBase, path.join(rootBase.lexical, 'studio-daily-state.json'), LIMITS.state)
  if (!isRecord(state) || !isRecord(state.tasks)) return
  for (const task of Object.values(state.tasks)) {
    if (!isRecord(task) || !Array.isArray(task.rounds)) continue
    const snapshot = isRecord(task.planSnapshot) ? task.planSnapshot : {}
    for (const round of task.rounds) {
      if (!isRecord(round)) continue
      const selection = round.generationSpec?.modelSelection ?? snapshot.modelSelection
      const meta = metaFromSelection(selection, {
        prompt: snapshot.prompt,
        negative: snapshot.negative,
        seed: round.seed ?? round.generationSpec?.seed,
        workflow: task.workflowId ?? snapshot.workflowId ?? snapshot.workflow,
      })
      // Daily auto-optimization remains daily even when a round records a parameter change.
      addEnrichment(enrichments, round.imageId, meta, { experiment: false, jobId: round.jobId })
    }
  }
}

function loadP6Records(rootBase, enrichments) {
  const dbPath = path.join(rootBase.lexical, 'p6-iteration', 'p6-loop.sqlite')
  const checked = safeFile(rootBase, dbPath, { extendable: true })
  if (!checked) return
  let db
  try {
    db = new DatabaseSync(checked.lexical, { readOnly: true })
    db.exec('PRAGMA busy_timeout=1000')
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
    if (!tables.has('tasks') || !tables.has('rounds')) return
    const rows = db.prepare(`
      SELECT r.artifact_id, r.recipe
      FROM rounds r
      WHERE r.artifact_id IS NOT NULL
    `).all()
    for (const row of rows) {
      if (typeof row.recipe !== 'string' || row.recipe.length > LIMITS.json) continue
      let recipe
      try { recipe = JSON.parse(row.recipe) } catch { continue }
      if (!isRecord(recipe)) continue
      const meta = metaFromSelection(recipe.modelSelection, {
        prompt: recipe.prompt,
        negative: recipe.negative,
        seed: recipe.seed,
        workflow: recipe.workflow,
      })
      addEnrichment(enrichments, row.artifact_id, meta, { experiment: true })
    }
  } catch {
    // A missing, locked, or legacy ledger is not fatal to gallery indexing.
  } finally {
    try { db?.close() } catch {}
  }
}

function readHistory(rootBase) {
  const dbPath = path.join(rootBase.lexical, 'studio.sqlite')
  const checked = safeFile(rootBase, dbPath, { extendable: true })
  if (!checked) return []
  let db
  const rows = []
  try {
    db = new DatabaseSync(checked.lexical, { readOnly: true })
    db.exec('PRAGMA busy_timeout=1000')
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='history'").get()
    if (!table) return []
    for (const row of db.prepare('SELECT source, sourceId, payload FROM history').all()) {
      if (!HISTORY_SOURCES.has(row.source) || typeof row.payload !== 'string'
        || row.payload.length > LIMITS.json) {
        continue
      }
      let payload
      try { payload = JSON.parse(row.payload) } catch { continue }
      if (!isRecord(payload) || payload.available === false || payload.requiresCheck === true) continue
      rows.push({
        source: row.source,
        sourceId: typeof row.sourceId === 'string' ? row.sourceId : '',
        payload,
      })
    }
  } catch {
    return []
  } finally {
    try { db?.close() } catch {}
  }
  return rows
}

function configuredSpecFor(file, configRoots) {
  let chosen = null
  for (const root of configRoots) {
    if (!within(root.base.lexical, file)) continue
    if (!chosen || root.dir.length > chosen.dir.length) chosen = root
  }
  return chosen
}

function historySource(source) {
  if (source === 'community') return 'comfy'
  if (source === 'sop') return 'legacy'
  return 'studio'
}

function mergeEntry(map, next) {
  const key = pathKey(next.path)
  const previous = map.get(key)
  if (!previous) {
    map.set(key, next)
    return
  }
  const merged = {
    path: previous.path,
    source: previous.source || next.source,
    section: previous.section === 'experiment' || next.section === 'experiment' ? 'experiment' : 'daily',
  }
  const jobId = previous.jobId ?? next.jobId
  const imageId = previous.imageId ?? next.imageId
  if (jobId) merged.jobId = jobId
  if (imageId) merged.imageId = imageId
  const meta = mergeMeta(previous.meta, next.meta)
  if (Object.keys(meta).length) merged.meta = meta
  const feedback = previous.feedback ?? next.feedback
  if (feedback) merged.feedback = feedback
  map.set(key, merged)
}

export function gallerySources(root) {
  if (typeof root !== 'string' || !root.trim() || root.length > LIMITS.path
    || root.includes('\0') || CONTROL.test(root) || !path.isAbsolute(root)) {
    throw Error('作品库根目录必须是绝对路径')
  }
  const studioRoot = path.resolve(root)
  let rootStat
  try {
    rootStat = fs.lstatSync(studioRoot)
  } catch (error) {
    if (error?.code === 'ENOENT') return { roots: [], files: [] }
    throw Error('作品库根目录不可用')
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || isExcludedPath(studioRoot)) {
    throw Error('作品库根目录不可用')
  }
  const rootBase = { lexical: studioRoot, real: fs.realpathSync.native(studioRoot) }
  const configured = readConfig(rootBase, studioRoot)
  const configRoots = configured.map(({ base, ...spec }) => ({ ...spec, base }))
  const rendersDir = safeDirectory(rootBase, path.join(studioRoot, 'renders'))

  const enrichments = new Map()
  loadDailyRecords(rootBase, enrichments)
  loadP7Records(rootBase, enrichments)
  loadP6Records(rootBase, enrichments)

  const jobsData = readJsonFile(rootBase, path.join(studioRoot, 'jobs.json'), LIMITS.jobs)
  const jobs = parseJobs(jobsData)
  const entries = new Map()
  const jobByImage = new Map()

  for (const job of jobs) {
    if (!isRecord(job) || !Array.isArray(job.images)) continue
    const jobId = safeJobId(job.id)
    if (!jobId || !rendersDir) continue
    const renderDir = safeDirectory(rootBase, path.join(rendersDir.lexical, jobId))
    if (!renderDir) continue
    let directoryEntries = []
    try {
      directoryEntries = fs.readdirSync(renderDir.lexical, { withFileTypes: true })
    } catch {}
    const candidates = directoryEntries
      .filter(entry => entry.isFile() && !entry.isSymbolicLink() && !isExcludedSegment(entry.name)
        && IMAGE_EXT.test(entry.name))
      .map(entry => entry.name)
      .sort()
    for (const image of job.images) {
      if (!isRecord(image)) continue
      const imageId = cleanImageId(image.image_id)
      if (!imageId) continue
      const matches = candidates.filter(name => matchesImageName(name, image))
      if (!matches.length) continue
      let chosen = matches.length === 1 ? matches[0] : null
      if (!chosen) {
        const exact = matches.filter(name => name.replace(/\.[^.]+$/, '') === imageId)
        if (exact.length === 1) chosen = exact[0]
      }
      if (!chosen) {
        const bySidecar = []
        for (const name of matches) {
          const candidatePath = path.join(renderDir.lexical, name)
          const sidecar = readJsonFile(rootBase, `${candidatePath}.json`)
          if (isRecord(sidecar) && sidecar.sop?.image_id === imageId) bySidecar.push(name)
        }
        if (bySidecar.length === 1) chosen = bySidecar[0]
      }
      if (!chosen) continue
      const imagePath = path.join(renderDir.lexical, chosen)
      const safeImage = safeFile(rootBase, imagePath)
      if (!safeImage) continue
      const sidecar = readJsonFile(rootBase, `${safeImage.lexical}.json`)
      const enrichment = enrichments.get(imageId)
      const configuredRoot = configuredSpecFor(safeImage.lexical, configRoots)
      const rootSpec = configuredRoot ?? {
        dir: rendersDir.lexical,
        source: 'studio',
        section: 'daily',
      }
      const section = enrichment?.experiment === true
        ? 'experiment'
        : classifyGalleryFile(safeImage.lexical, { ...rootSpec, job, requestId: job.requestId })
      const meta = mergeMeta(
        metaFromSidecar(sidecar),
        enrichment?.meta,
        metaFromJob(job, image),
      )
      const entry = {
        path: safeImage.lexical,
        source: rootSpec.source,
        section,
        jobId: enrichment?.jobId ?? jobId,
        imageId,
      }
      if (Object.keys(meta).length) entry.meta = meta
      const feedback = feedbackFrom({ job, image })
      if (feedback) entry.feedback = feedback
      mergeEntry(entries, entry)
      if (!jobByImage.has(imageId)) jobByImage.set(imageId, { jobId, path: safeImage.lexical })
    }
  }

  for (const row of readHistory(rootBase)) {
    const payload = row.payload
    if (typeof payload.path !== 'string' || !payload.path || payload.path.includes('\0')
      || !IMAGE_EXT.test(payload.path)) {
      continue
    }
    const filePath = path.resolve(studioRoot, payload.path)
    const configuredRoot = configuredSpecFor(filePath, configRoots)
    let spec = configuredRoot
    if (!spec && rendersDir && within(rendersDir.lexical, filePath)) {
      const checked = safeFile(rendersDir, filePath)
      if (checked) {
        spec = { dir: rendersDir.lexical, source: historySource(row.source), section: 'daily', fallback: true }
      }
    }
    if (!spec) continue
    const base = spec.base ?? (spec.fallback ? rendersDir : rootBase)
    const checked = safeFile(base, filePath)
    if (!checked) continue
    const imageId = cleanImageId(payload.imageId)
      ?? (row.source === 'studio' ? cleanImageId(row.sourceId) : undefined)
    const enrichment = imageId ? enrichments.get(imageId) : undefined
    const job = imageId ? jobByImage.get(imageId) : undefined
    const section = enrichment?.experiment === true
      ? 'experiment'
      : classifyGalleryFile(checked.lexical, { ...spec, requestId: payload.requestId })
    const entry = {
      path: checked.lexical,
      source: spec.source,
      section,
    }
    const jobId = job?.jobId ?? enrichment?.jobId ?? (safeJobId(payload.jobId) || undefined)
    if (jobId) entry.jobId = jobId
    if (imageId) entry.imageId = imageId
    const meta = mergeMeta(metaFromHistory(payload), enrichment?.meta)
    if (Object.keys(meta).length) entry.meta = meta
    const feedback = feedbackFrom({ history: payload })
    if (feedback) entry.feedback = feedback
    mergeEntry(entries, entry)
  }

  const files = [...entries.values()].sort((left, right) => {
    const a = process.platform === 'win32' ? left.path.toLowerCase() : left.path
    const b = process.platform === 'win32' ? right.path.toLowerCase() : right.path
    return a.localeCompare(b)
  })
  return {
    roots: configured.map(({ dir, source, section }) => ({ dir, source, section })),
    files,
  }
}
