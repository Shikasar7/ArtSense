import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { sanitizePng } from './online-review.mjs'

const TOPICS = Object.freeze([
  'portrait',
  'fashion',
  'film',
  'anime',
  'landscape',
  'still-life',
  'general',
])
const TOPIC_SET = new Set(TOPICS)
const RUBRICS = Object.freeze([
  'daily',
  'standard',
  'portrait',
  'fashion',
  'film',
  'anime',
  'landscape',
  'still-life',
  'general',
])
const EXPOSURES = new Set(['dark', 'balanced', 'bright'])
const TERMINAL = new Set(['completed', 'failed'])
const MAX_SEED = 4294967292
const TUNING_WINDOW = 0.2
const TUNING_SCALE = 1000
const TUNING_EPSILON = 1e-9
const MAX_TUNING_AVOID = 32
const MAX_TUNING_HISTORY = 32
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const STATE_FILE = 'studio-daily-state.json'
const EXPERIENCE_FILE = 'studio-daily-experience.json'
const LOCK_FILE = '.studio-daily.lock'
const RUNNING = new Map()
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const clone = value => value === undefined ? undefined : structuredClone(value)

function sleepSync(milliseconds) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, milliseconds)
}

function sleep(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

function cleanText(value, name, { max = 256, optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return undefined
    throw Error(`${name}不能为空`)
  }
  if (typeof value !== 'string') throw Error(`${name}必须是字符串`)
  const text = value.trim().normalize('NFC')
  if (!text || text.length > max || text.includes('\0') || CONTROL.test(text)) {
    throw Error(`${name}无效`)
  }
  return text
}

function cleanReason(value, max = 500) {
  if (typeof value !== 'string') return ''
  let text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
  text = text
    .replace(/[A-Za-z]:[\\/][^\s"'<>]*/g, '[已隐去]')
    .replace(/\\\\[^\s"'<>]+/g, '[已隐去]')
    .replace(/(^|[\s"'(\[:：,，;；=])\/[^\s"'<>]*/g, '$1[已隐去]')
  if (text.length > max) text = text.slice(0, max)
  return text.trim()
}

function hashText(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function deterministicSeed(value) {
  const digest = crypto.createHash('sha256').update(value).digest()
  return digest.readUInt32BE(0) % (MAX_SEED + 1)
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`,
  )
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

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
}

function withFileLock(root, fn, { timeoutMs = 5000 } = {}) {
  fs.mkdirSync(root, { recursive: true })
  const lock = path.join(root, LOCK_FILE)
  const deadline = Date.now() + timeoutMs
  let descriptor
  while (descriptor === undefined) {
    try {
      descriptor = fs.openSync(lock, 'wx', 0o600)
      fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8')
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let stale = false
      let info
      try {
        info = fs.statSync(lock)
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue
        throw statError
      }
      stale = Date.now() - info.mtimeMs > 15000
      if (!stale) {
        try {
          const owner = JSON.parse(fs.readFileSync(lock, 'utf8'))
          if (Number.isInteger(owner?.pid) && !isPidAlive(owner.pid)) stale = true
        } catch {}
      }
      if (stale) {
        try { fs.unlinkSync(lock) } catch {}
        continue
      }
      if (Date.now() >= deadline) throw Error('日常任务状态正忙，请稍后重试')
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

function normalizeState(raw) {
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.tasks) || !isRecord(raw.idempotency)) {
    throw Error('日常任务状态文件损坏')
  }
  return raw
}

function normalizeTopicValue(value, prompt) {
  if (value === undefined || value === null || value === '') return inferTopic(prompt)
  if (typeof value !== 'string' || !TOPIC_SET.has(value)) {
    throw Error('topic 必须是受支持的题材枚举')
  }
  return value
}

function normalizeRubricValue(value, config, topic) {
  const allowed = new Set([
    ...RUBRICS,
    ...(isRecord(config.rubrics) ? Object.keys(config.rubrics) : []),
  ])
  const fallback = config.defaultRubric ?? (RUBRICS.includes(topic) ? topic : 'daily')
  if (!allowed.has(fallback)) throw Error('默认 rubric 配置无效')
  const rubric = value === undefined || value === null || value === '' ? fallback : value
  if (typeof rubric !== 'string' || !allowed.has(rubric)) {
    throw Error('rubric 必须使用受支持的量表枚举，不能自由填写')
  }
  return rubric
}

function normalizeMaxImages(value, config) {
  const configuredCap = Number.isSafeInteger(config.maxImagesCap) && config.maxImagesCap > 0
    ? config.maxImagesCap
    : Number.isSafeInteger(config.maxImages) && config.maxImages > 0
      ? config.maxImages
      : 2
  const cap = Math.min(2, configuredCap)
  const requested = value === undefined ? cap : value
  if (!Number.isSafeInteger(requested) || requested < 1) {
    throw Error('maxImages 必须是正整数')
  }
  if (requested > 2) throw Error('maxImages 最多为 2')
  return Math.min(requested, cap)
}

function requestFingerprint(request) {
  return hashText(JSON.stringify({
    sessionId: request.sessionId,
    planId: request.planId,
    projectId: request.projectId ?? '',
    workflowId: request.workflowId ?? '',
    topic: request.topic ?? '',
    rubric: request.rubric ?? '',
    autoOptimize: request.autoOptimize === true,
    maxImages: request.maxImages === undefined ? 2 : request.maxImages,
    ignoreMemory: request.ignoreMemory === true,
  }))
}

function publicRound(round) {
  return {
    index: round.index,
    imageId: round.imageId ?? null,
    jobId: round.jobId ?? null,
    status: round.status,
    reviewStatus: round.reviewStatus ?? 'none',
    score: Number.isFinite(round.score) ? round.score : null,
    hardPass: typeof round.hardPass === 'boolean' ? round.hardPass : null,
    exposure: EXPOSURES.has(round.exposure) ? round.exposure : null,
    reason: round.reason ?? '',
    seed: Number.isSafeInteger(round.seed) ? round.seed : null,
    parentImageId: round.parentImageId ?? null,
    parameterChange: round.parameterChange ? clone(round.parameterChange) : null,
    adjustment: round.adjustment ? clone(round.adjustment) : null,
    createdAt: round.createdAt ?? null,
    finishedAt: round.finishedAt ?? null,
  }
}

function publicTask(task) {
  return {
    taskId: task.taskId,
    status: task.status,
    reason: task.reason ?? '',
    projectId: task.projectId,
    workflowId: task.workflowId,
    topic: task.topic,
    rubric: task.rubric,
    autoOptimize: task.autoOptimize,
    maxImages: task.maxImages,
    attempts: task.attempts ?? 0,
    imagesUsed: task.imagesUsed ?? 0,
    stopRequested: task.stopRequested === true,
    best: task.best ? clone(task.best) : null,
    currentCandidate: task.currentCandidate ? clone(task.currentCandidate) : null,
    rounds: Array.isArray(task.rounds) ? task.rounds.map(publicRound) : [],
    createdAt: task.createdAt ?? null,
    updatedAt: task.updatedAt ?? null,
  }
}

function rawAdjustment(value) {
  if (!isRecord(value)) return null
  const output = {}
  for (const key of ['action', 'strength', 'reason']) {
    if (own(value, key)) output[key] = value[key]
  }
  return Object.keys(output).length ? output : null
}

function validateScoredReceipt(receipt) {
  if (!isRecord(receipt) || receipt.status !== 'scored') return null
  if (typeof receipt.score !== 'number' || !Number.isFinite(receipt.score)
    || receipt.score < 0 || receipt.score > 100) return null
  if (typeof receipt.hardPass !== 'boolean') return null
  if (!EXPOSURES.has(receipt.exposure)) return null
  if (receipt.reason !== undefined && typeof receipt.reason !== 'string') return null
  return {
    status: 'scored',
    score: receipt.score,
    hardPass: receipt.hardPass,
    exposure: receipt.exposure,
    reason: cleanReason(receipt.reason ?? '', 200),
    ...(own(receipt, 'adjustment') ? { adjustment: rawAdjustment(receipt.adjustment) } : {}),
  }
}

function normalizeReceipt(receipt) {
  if (!isRecord(receipt)) return { status: 'missing' }
  if (receipt.status === 'scored') {
    const scored = validateScoredReceipt(receipt)
    return scored ?? { status: 'invalid' }
  }
  if (['pending', 'timeout', 'error', 'duplicate'].includes(receipt.status)) {
    return { status: receipt.status }
  }
  return { status: 'invalid' }
}

function normalizeExperienceRecord(row) {
  if (!isRecord(row)) return null
  if (row.version !== 1 || row.verified !== true || row.source !== 'studio_daily') return null
  if (row.hardPass !== true || typeof row.score !== 'number' || !Number.isFinite(row.score)
    || row.score < 0 || row.score > 100 || !EXPOSURES.has(row.exposure)) return null
  if (typeof row.projectId !== 'string' || !row.projectId.trim()
    || typeof row.workflowId !== 'string' || !row.workflowId.trim()
    || !TOPIC_SET.has(row.topic)) return null
  const rubric = typeof row.rubric === 'string' && row.rubric ? row.rubric : 'daily'
  const parameterChange = row.parameterChange === null || row.parameterChange === undefined
    ? null
    : isRecord(row.parameterChange)
      ? {
          parameter: String(row.parameterChange.parameter ?? ''),
          target: String(row.parameterChange.target ?? ''),
          from: Number.isFinite(row.parameterChange.from) ? row.parameterChange.from : null,
          to: Number.isFinite(row.parameterChange.to) ? row.parameterChange.to : null,
          min: Number.isFinite(row.parameterChange.min) ? row.parameterChange.min : null,
          max: Number.isFinite(row.parameterChange.max) ? row.parameterChange.max : null,
          reason: String(row.parameterChange.reason ?? ''),
        }
      : null
  return {
    id: typeof row.id === 'string' && row.id ? row.id : hashText(JSON.stringify(row)).slice(0, 32),
    version: 1,
    verified: true,
    source: 'studio_daily',
    projectId: row.projectId,
    workflowId: row.workflowId,
    topic: row.topic,
    rubric,
    score: row.score,
    hardPass: true,
    exposure: row.exposure,
    reason: typeof row.reason === 'string' ? cleanReason(row.reason, 200) : '',
    parameterChange,
    round: Number.isSafeInteger(row.round) ? row.round : 0,
    createdAt: Number.isFinite(row.createdAt) ? row.createdAt : 0,
  }
}

function topicSimilarity(left, right) {
  return left === right ? 1 : 0
}

export function recallDaily({ root, projectId, workflowId, topic, ignoreMemory = false } = {}) {
  if (ignoreMemory === true) return []
  if (typeof root !== 'string' || !root.trim() || root.includes('\0')) {
    throw Error('root 必须是有效目录')
  }
  if (typeof projectId !== 'string' || !projectId.trim()) throw Error('projectId 无效')
  if (typeof workflowId !== 'string' || !workflowId.trim()) throw Error('workflowId 无效')
  if (!TOPIC_SET.has(topic)) throw Error('topic 必须是受支持的题材枚举')
  const file = path.join(path.resolve(root), EXPERIENCE_FILE)
  let rows
  try {
    rows = readJson(file, [])
  } catch {
    return []
  }
  if (!Array.isArray(rows)) return []
  const normalizedProject = projectId.trim().normalize('NFC')
  const normalizedWorkflow = workflowId.trim().normalize('NFC')
  return rows
    .map(normalizeExperienceRecord)
    .filter(Boolean)
    .filter(row => row.projectId === normalizedProject
      && row.workflowId === normalizedWorkflow
      && topicSimilarity(row.topic, topic) > 0)
    .sort((left, right) => right.score - left.score || right.createdAt - left.createdAt)
    .slice(0, 50)
    .map(clone)
}

function builtInExperienceStore(root) {
  const file = path.join(root, EXPERIENCE_FILE)
  return {
    recall({ projectId, workflowId, topic }) {
      return recallDaily({ root, projectId, workflowId, topic })
    },
    remember(record) {
      const normalized = normalizeExperienceRecord(record)
      if (!normalized) throw Error('经验记录未通过验证')
      return withFileLock(root, () => {
        let rows
        try {
          rows = readJson(file, [])
        } catch {
          throw Error('经验文件损坏')
        }
        if (!Array.isArray(rows)) throw Error('经验文件损坏')
        const cleaned = rows.map(normalizeExperienceRecord).filter(Boolean)
        const next = cleaned.filter(row => row.id !== normalized.id)
        next.push(normalized)
        atomicWriteJson(file, next)
        return clone(normalized)
      })
    },
  }
}

export function inferTopic(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) return 'general'
  const patterns = [
    ['anime', 3, /动漫|二次元|漫画|插画|\banime\b|\bmanga\b|\bchibi\b|\bcel[\s-]?shad(?:ed|ing)\b/giu],
    ['fashion', 2.6, /时尚|穿搭|服饰|服装|造型|走秀|\bfashion\b|\boutfit\b|\bcouture\b|\brunway\b|\beditorial\b/giu],
    ['film', 2.6, /胶片|电影|银幕|叙事感|故事感|\bfilm\b|\bcinematic\b|\bmovie\b|\b35mm\b/giu],
    ['still-life', 2.5, /静物|产品摄影|商品图|美食|食物|\bstill[\s-]?life\b|\bproduct\b|\bfood\b/giu],
    ['portrait', 2.2, /人像|肖像|人物|写真|模特|头像|半身照|\bportrait\b|\bheadshot\b|\bselfie\b/giu],
    ['landscape', 2, /风景|风光|山水|自然景观|海景|森林|雪山|草原|沙漠|日出|日落|\blandscape\b|\bscenery\b|\bmountain\b|\bforest\b|\bbeach\b|\bsunset\b/giu],
  ]
  let best = 'general'
  let bestScore = 0
  for (const [topic, weight, pattern] of patterns) {
    pattern.lastIndex = 0
    let count = 0
    while (pattern.exec(prompt) !== null && count < 8) count++
    const score = count * weight
    if (score > bestScore) {
      best = topic
      bestScore = score
    }
  }
  return best
}

function imageBufferFromAsset(asset) {
  if (Buffer.isBuffer(asset)) return asset
  if (isRecord(asset)) {
    if (Buffer.isBuffer(asset.buffer)) return asset.buffer
    if (Buffer.isBuffer(asset.png)) return asset.png
    if (Buffer.isBuffer(asset.bytes)) return asset.bytes
    if (typeof asset.path === 'string' && asset.path) return fs.readFileSync(asset.path)
  }
  throw Error('作品图片不可读取')
}

function imageIdOf(image) {
  if (!isRecord(image)) return null
  const value = image.image_id ?? image.imageId ?? image.id
  return typeof value === 'string' && value ? value : null
}

function isLoraLocked(task, index, row) {
  if (row?.locked === true || row?.manual === true) return true
  if (task.planSnapshot?.manual === true || task.planSnapshot?.manualSelection === true) return true
  const locks = task.planSnapshot?.locks ?? task.planSnapshot?.locked
  if (locks === true) return true
  if (Array.isArray(locks)) {
    return locks.some(item => ['all', 'loras', 'loraStrength', `lora[${index}]`, `lora${index}`, `lora[${index}].strength`].includes(item))
  }
  if (isRecord(locks)) {
    return locks.all === true || locks.loras === true || locks.loraStrength === true
      || locks[`lora${index}`] === true || locks[`lora[${index}]`] === true
      || locks[`lora[${index}].strength`] === true
  }
  return false
}

function explicitSafeRange(task, index) {
  const config = task.configSnapshot
  const candidateKeys = [
    `lora[${index}].strength`,
    `lora_${index}_strength`,
    `lora${index}`,
    'loraStrength',
    'strength',
  ]
  const containers = [config.safeRanges, config.ranges, config.adjustableParameters]
  for (const container of containers) {
    if (isRecord(container)) {
      for (const key of candidateKeys) {
        const value = container[key]
        if (isRecord(value) && Number.isFinite(value.min) && Number.isFinite(value.max)
          && value.min < value.max) {
          return { min: value.min, max: value.max, step: value.step }
        }
      }
    }
    if (Array.isArray(container)) {
      const match = container.find(item => isRecord(item)
        && (item.index === index || item.target === candidateKeys[0] || item.target === `lora[${index}].strength`))
      if (match && Number.isFinite(match.min) && Number.isFinite(match.max) && match.min < match.max) {
        return { min: match.min, max: match.max, step: match.step }
      }
    }
  }
  if (isRecord(config.adjustableParameter)) {
    const item = config.adjustableParameter
    if ((item.index === undefined || item.index === index)
      && Number.isFinite(item.min) && Number.isFinite(item.max) && item.min < item.max) {
      return { min: item.min, max: item.max, step: item.step }
    }
  }
  return null
}

function loraSafeRange(task, index, row, current) {
  let min = Number.isFinite(row?.min) ? row.min : -20
  let max = Number.isFinite(row?.max) ? row.max : 20
  min = Math.max(min, -20)
  max = Math.min(max, 20)
  const explicit = explicitSafeRange(task, index)
  if (explicit) {
    min = Math.max(min, explicit.min)
    max = Math.min(max, explicit.max)
  } else {
    const defaultMin = Number.isFinite(task.configSnapshot.defaultStrengthMin)
      ? task.configSnapshot.defaultStrengthMin : -1
    const defaultMax = Number.isFinite(task.configSnapshot.defaultStrengthMax)
      ? task.configSnapshot.defaultStrengthMax : 2
    min = Math.max(min, defaultMin)
    max = Math.min(max, defaultMax)
  }
  if (min >= max) return null
  const step = Number.isFinite(explicit?.step) && explicit.step > 0
    ? explicit.step
    : Number.isFinite(task.configSnapshot.loraStep) && task.configSnapshot.loraStep > 0
      ? task.configSnapshot.loraStep
      : 0.1
  return { min, max, step, current }
}

function roundSix(value) {
  return Number(value.toFixed(6))
}

function normalizeNumberZero(value) {
  return value === 0 ? 0 : value
}

function normalizeDailyLearning(value) {
  if (!isRecord(value) || typeof value.strength !== 'number' || !Number.isFinite(value.strength)
    || value.strength < -20 || value.strength > 20) return null
  if (!Array.isArray(value.avoid) || !Array.isArray(value.history)) return null
  const avoid = []
  for (const item of value.avoid) {
    if (typeof item !== 'number' || !Number.isFinite(item) || item < -20 || item > 20) return null
    avoid.push(normalizeNumberZero(item))
  }
  const history = []
  for (const row of value.history) {
    if (!isRecord(row) || typeof row.strength !== 'number' || !Number.isFinite(row.strength)
      || row.strength < -20 || row.strength > 20
      || typeof row.score !== 'number' || !Number.isFinite(row.score)
      || row.score < 0 || row.score > 100
      || typeof row.hardPass !== 'boolean') return null
    history.push({
      strength: normalizeNumberZero(row.strength),
      score: row.score,
      hardPass: row.hardPass,
    })
  }
  return { strength: normalizeNumberZero(value.strength), avoid, history }
}

function normalizeSharedLearning(value) {
  const normalized = normalizeDailyLearning(value)
  if (!normalized) return null
  if (normalized.avoid.some(item => Math.abs(item - normalized.strength) <= TUNING_EPSILON)) return null
  return normalized
}

function normalizeTuning(value) {
  if (!isRecord(value)
    || typeof value.current !== 'number' || !Number.isFinite(value.current)
    || typeof value.min !== 'number' || !Number.isFinite(value.min)
    || typeof value.max !== 'number' || !Number.isFinite(value.max)
    || !(value.min < value.max)
    || !Array.isArray(value.avoid) || !Array.isArray(value.history)) return null
  const avoid = []
  for (const item of value.avoid) {
    if (typeof item !== 'number' || !Number.isFinite(item) || item < -20 || item > 20) return null
    avoid.push(normalizeNumberZero(item))
  }
  const history = []
  for (const row of value.history) {
    if (!isRecord(row) || typeof row.strength !== 'number' || !Number.isFinite(row.strength)
      || row.strength < -20 || row.strength > 20
      || typeof row.score !== 'number' || !Number.isFinite(row.score)
      || row.score < 0 || row.score > 100
      || typeof row.hardPass !== 'boolean') return null
    history.push({
      strength: normalizeNumberZero(row.strength),
      score: row.score,
      hardPass: row.hardPass,
    })
  }
  return {
    current: normalizeNumberZero(value.current),
    min: normalizeNumberZero(value.min),
    max: normalizeNumberZero(value.max),
    avoid,
    history,
  }
}

function adjustableModelLoras(task, baseSpec) {
  if (!isRecord(baseSpec) || baseSpec.modelSelectionPresent !== true
    || !isRecord(baseSpec.modelSelection)
    || !Array.isArray(baseSpec.modelSelection.loras)) return []
  const slots = Array.isArray(baseSpec.loras) ? baseSpec.loras : []
  const adjustable = []
  baseSpec.modelSelection.loras.forEach((row, index) => {
    const slot = slots[index] ?? {}
    if (!isRecord(row) || typeof row.id !== 'string' || !row.id) return
    if (typeof row.strength !== 'number' || !Number.isFinite(row.strength)) return
    if (isLoraLocked(task, index, row) || isLoraLocked(task, index, slot)) return
    const range = loraSafeRange(task, index, { ...slot, ...row }, row.strength)
    if (!range) return
    adjustable.push({
      index,
      current: normalizeNumberZero(row.strength),
      target: `lora[${index}].strength`,
      range,
    })
  })
  return adjustable
}

function tuningForRound(task, round) {
  if (task.autoOptimize !== true || task.reviewerMode !== 'dsh' || round?.index !== 0) return null
  if (!Number.isSafeInteger(task.maxImages) || task.maxImages < 2) return null
  const roundsUsed = Array.isArray(task.rounds) ? task.rounds.length : 0
  const imagesUsed = Number.isSafeInteger(task.imagesUsed) ? task.imagesUsed : 0
  if (roundsUsed >= task.maxImages || imagesUsed >= task.maxImages) return null
  const spec = isRecord(round.generationSpec)
    ? round.generationSpec
    : generationSpecFromPlan(task.planSnapshot, round.seed)
  const adjustable = adjustableModelLoras(task, spec)
  if (adjustable.length !== 1) return null
  const item = adjustable[0]
  if (item.current < item.range.min || item.current > item.range.max) return null
  let min = roundSix(Math.max(item.range.min, item.current - TUNING_WINDOW))
  let max = roundSix(Math.min(item.range.max, item.current + TUNING_WINDOW))
  if (min > item.current) min = item.current
  if (max < item.current) max = item.current
  if (!(min < max)) return null
  const memoryDisabled = task.ignoreMemory === true
    || task.planSnapshot?.ignoreMemory === true
    || task.planSnapshot?.manual === true
    || task.planSnapshot?.manualSelection === true
  const localLearning = memoryDisabled
    ? null
    : normalizeDailyLearning(task.planSnapshot?.dailyLearning)
  const learning = localLearning
    ?? (memoryDisabled ? null : normalizeSharedLearning(task.planSnapshot?.sharedLearning))
  let avoid = []
  let history = []
  if (learning && Math.abs(learning.strength - item.current) <= TUNING_EPSILON) {
    avoid = learning.avoid.slice(0, MAX_TUNING_AVOID).map(clone)
    history = learning.history.slice(0, MAX_TUNING_HISTORY).map(clone)
  }
  return {
    current: item.current,
    min: normalizeNumberZero(min),
    max: normalizeNumberZero(max),
    avoid,
    history,
  }
}

function validateTuningAdjustment(tuning, raw) {
  if (raw === undefined || raw === null) return { ok: false, kind: 'missing' }
  if (!isRecord(raw)) return { ok: false, kind: 'invalid' }
  const { action, strength, reason } = raw
  if ((action !== 'set' && action !== 'keep')
    || typeof strength !== 'number' || !Number.isFinite(strength)
    || typeof reason !== 'string') return { ok: false, kind: 'invalid' }
  const cleanedReason = cleanReason(reason, 200)
  if (action === 'keep') {
    if (strength !== tuning.current) return { ok: false, kind: 'invalid' }
    return { ok: true, action: 'keep', strength: tuning.current, reason: cleanedReason }
  }
  if (!cleanedReason) return { ok: false, kind: 'invalid' }
  const scaled = strength * TUNING_SCALE
  if (Math.abs(scaled - Math.round(scaled)) > TUNING_EPSILON) return { ok: false, kind: 'invalid' }
  if (strength < tuning.min || strength > tuning.max) return { ok: false, kind: 'invalid' }
  if (Math.abs(strength - tuning.current) <= TUNING_EPSILON) return { ok: false, kind: 'invalid' }
  if (tuning.avoid.some(value => Math.abs(value - strength) <= TUNING_EPSILON)) {
    return { ok: false, kind: 'invalid' }
  }
  return {
    ok: true,
    action: 'set',
    strength: normalizeNumberZero(Number(strength.toFixed(3))),
    reason: cleanedReason,
  }
}

function tunedCandidateFor(task, baseSpec, tuning, decision) {
  if (decision.action !== 'set'
    || decision.strength < tuning.min || decision.strength > tuning.max) return null
  const adjustable = adjustableModelLoras(task, baseSpec)
  if (adjustable.length !== 1) return null
  const target = adjustable[0]
  if (Math.abs(target.current - tuning.current) > TUNING_EPSILON) return null
  const nextSpec = clone(baseSpec)
  const row = nextSpec?.modelSelection?.loras?.[target.index]
  if (!isRecord(row) || typeof row.strength !== 'number' || !Number.isFinite(row.strength)
    || Math.abs(row.strength - target.current) > TUNING_EPSILON) return null
  row.strength = decision.strength
  return {
    spec: nextSpec,
    change: {
      parameter: 'lora_strength',
      target: target.target,
      index: target.index,
      from: target.current,
      to: decision.strength,
      min: tuning.min,
      max: tuning.max,
      direction: decision.strength > target.current ? 1 : -1,
      reason: decision.reason,
    },
  }
}

function chooseAdjustedLora(task, baseSpec, receipt, round) {
  const previous = task.lastAdjustment
  const modelSelection = baseSpec.modelSelection
  const modelLoras = baseSpec.modelSelectionPresent && Array.isArray(modelSelection?.loras)
    ? modelSelection.loras : null
  if (baseSpec.modelSelectionPresent && !modelLoras) return null
  const slotLoras = Array.isArray(baseSpec.loras) ? baseSpec.loras : []
  const count = modelLoras ? modelLoras.length : slotLoras.length
  for (let index = 0; index < count; index++) {
    const slot = slotLoras[index] ?? {}
    const row = modelLoras ? modelLoras[index] : slotLoras[index]
    if (!isRecord(row)) continue
    if (!modelLoras && (row.enabled === false || row.name === 'None')) continue
    const current = row.strength
    if (typeof current !== 'number' || !Number.isFinite(current)) continue
    if (isLoraLocked(task, index, row) || isLoraLocked(task, index, slot)) continue
    const range = loraSafeRange(task, index, { ...slot, ...row }, current)
    if (!range) continue
    const target = `lora[${index}].strength`
    let direction = 1
    if (receipt.exposure === 'dark') {
      direction = Number.isFinite(task.configSnapshot.darkDirection)
        ? Math.sign(task.configSnapshot.darkDirection) || -1 : -1
    } else if (receipt.exposure === 'bright') {
      direction = Number.isFinite(task.configSnapshot.brightDirection)
        ? Math.sign(task.configSnapshot.brightDirection) || 1 : 1
    } else if (previous?.target === target) {
      const previousDirection = Math.sign(previous.direction) || 1
      const previousImproved = previous.round === round.index - 1
        && previous.score !== null && receipt.score > previous.score
      direction = previousImproved ? previousDirection : -previousDirection
    }
    const tryDirection = sign => {
      const raw = current + sign * range.step
      const clamped = roundSix(Math.min(range.max, Math.max(range.min, raw)))
      return clamped === current ? null : clamped
    }
    const next = tryDirection(direction)
    if (next === null) continue
    const nextSpec = clone(baseSpec)
    if (modelLoras) {
      nextSpec.modelSelection.loras[index].strength = next
    } else {
      nextSpec.loras[index].strength = next
    }
    return {
      spec: nextSpec,
      change: {
        parameter: 'lora_strength',
        target,
        index,
        from: current,
        to: next,
        min: range.min,
        max: range.max,
        direction: Math.sign(next - current),
        reason: receipt.exposure === 'balanced' ? 'score_iteration' : `exposure_${receipt.exposure}`,
      },
    }
  }
  return null
}

function seedFallback(task, baseSpec, round, reason) {
  let seed = Number.isSafeInteger(baseSpec.seed) ? baseSpec.seed : deterministicSeed(task.taskId)
  const used = new Set((task.rounds || [])
    .map(item => item.seed)
    .filter(value => Number.isSafeInteger(value)))
  let next = seed
  for (let attempt = 0; attempt < 16; attempt++) {
    next = (next + 1 + round.index) % (MAX_SEED + 1)
    if (!used.has(next)) break
  }
  return {
    spec: { ...clone(baseSpec), seed: next },
    change: {
      parameter: 'seed',
      target: 'seed',
      from: seed,
      to: next,
      min: 0,
      max: MAX_SEED,
      direction: 1,
      reason,
    },
  }
}

function nextCandidateFor(task, baseSpec, receipt, round) {
  if (receipt.hardPass === false) {
    return seedFallback(task, baseSpec, round, 'structural_issue')
  }
  const adjusted = chooseAdjustedLora(task, baseSpec, receipt, round)
  if (adjusted) return adjusted
  return seedFallback(task, baseSpec, round, 'no_safe_parameter')
}

function buildRawRequest(task, roundIndex, candidate) {
  const snapshot = task.planSnapshot
  const request = {
    id: snapshot.workflowId,
    hash: snapshot.hash,
    prompt: snapshot.effectivePrompt ?? snapshot.prompt,
    count: 1,
    seed: candidate.seed,
    project: task.projectId,
    session: task.sessionId,
    requestId: `studio-daily-${task.taskId.replace(/[^A-Za-z0-9_-]/g, '_')}-r${roundIndex}`,
    ignoreMemory: task.ignoreMemory === true || snapshot.ignoreMemory === true,
  }
  if (snapshot.negative !== undefined && snapshot.negative !== null && snapshot.negative !== '') {
    request.negative = snapshot.negative
  }
  if (candidate.modelSelectionPresent) request.modelSelection = clone(candidate.modelSelection)
  else if (Array.isArray(candidate.loras)) request.loras = clone(candidate.loras)
  return request
}

function buildPlanRequest(task) {
  return {
    planId: task.planId,
    session: task.sessionId,
    project: task.projectId,
  }
}

function generationSpecFromPlan(snapshot, seed) {
  return {
    seed: Number.isSafeInteger(seed) ? seed : (Number.isSafeInteger(snapshot.seed) ? snapshot.seed : deterministicSeed(snapshot.planId)),
    modelSelectionPresent: snapshot.modelSelectionPresent,
    modelSelection: snapshot.modelSelectionPresent ? clone(snapshot.modelSelection) : undefined,
    loras: clone(snapshot.loras ?? []),
  }
}

function verifiedBest(best) {
  return isRecord(best)
    && best.hardPass === true
    && typeof best.score === 'number' && Number.isFinite(best.score)
    && best.score >= 0 && best.score <= 100
    && EXPOSURES.has(best.exposure)
    && typeof best.imageId === 'string' && best.imageId.length > 0
}

function publicConfigSnapshot(config) {
  const safe = {}
  for (const key of [
    'safeRanges', 'ranges', 'adjustableParameters', 'adjustableParameter',
    'defaultStrengthMin', 'defaultStrengthMax', 'loraStep',
    'darkDirection', 'brightDirection', 'rubrics',
  ]) {
    if (own(config, key)) safe[key] = clone(config[key])
  }
  return safe
}

function scrubTerminalTask(task) {
  if (!TERMINAL.has(task.status)) return
  if (isRecord(task.planSnapshot)) {
    delete task.planSnapshot.prompt
    delete task.planSnapshot.effectivePrompt
    delete task.planSnapshot.negative
  }
  if (Array.isArray(task.rounds)) {
    for (const round of task.rounds) {
      if (!isRecord(round?.request)) continue
      delete round.request.prompt
      delete round.request.effectivePrompt
      delete round.request.negative
    }
  }
}

export function createStudioDaily({
  root,
  studioApi,
  reviewer,
  config = {},
  experienceStore,
} = {}) {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0')) {
    throw Error('root 必须是有效目录')
  }
  if (!isRecord(studioApi)
    || typeof studioApi.start !== 'function'
    || typeof studioApi.state !== 'function'
    || typeof studioApi.image !== 'function'
    || typeof studioApi.preflight !== 'function') {
    throw Error('studioApi 缺少 start、state、image 或 preflight')
  }
  if (!isRecord(config)) throw Error('config 必须是对象')
  const rootDir = path.resolve(root)
  const stateFile = path.join(rootDir, STATE_FILE)
  const store = experienceStore ?? config.experienceStore ?? builtInExperienceStore(rootDir)
  if (!isRecord(store) || typeof store.remember !== 'function' || typeof store.recall !== 'function') {
    throw Error('experienceStore 缺少 recall 或 remember')
  }
  const activeReviewer = reviewer ?? config.reviewer ?? null
  const now = typeof config.now === 'function' ? config.now : Date.now
  const pollMs = Number.isFinite(config.pollIntervalMs) && config.pollIntervalMs > 0
    ? config.pollIntervalMs
    : Number.isFinite(config.pollMs) && config.pollMs > 0 ? config.pollMs : 25
  const reviewTimeoutMs = Number.isFinite(config.reviewTimeoutMs) && config.reviewTimeoutMs > 0
    ? config.reviewTimeoutMs
    : Number.isFinite(config.reviewerTimeoutMs) && config.reviewerTimeoutMs > 0
      ? config.reviewerTimeoutMs : 300000
  const reviewCallTimeoutMs = Number.isFinite(config.reviewCallTimeoutMs) && config.reviewCallTimeoutMs > 0
    ? config.reviewCallTimeoutMs : reviewTimeoutMs + 100
  const generationTimeoutMs = Number.isFinite(config.generationTimeoutMs) && config.generationTimeoutMs > 0
    ? config.generationTimeoutMs
    : Number.isFinite(config.jobTimeoutMs) && config.jobTimeoutMs > 0
      ? config.jobTimeoutMs : 1800000
  const leaseTtlMs = Number.isFinite(config.leaseTtlMs) && config.leaseTtlMs > 0
    ? config.leaseTtlMs : 30000
  const owner = `${process.pid}-${crypto.randomUUID()}`
  const configSnapshot = publicConfigSnapshot(config)

  fs.mkdirSync(rootDir, { recursive: true })
  normalizeState(readJson(stateFile, { version: 1, tasks: {}, idempotency: {} }))

  function readState() {
    return normalizeState(readJson(stateFile, { version: 1, tasks: {}, idempotency: {} }))
  }

  function transact(fn, { write = true } = {}) {
    return withFileLock(rootDir, () => {
      const state = readState()
      const result = fn(state)
      if (write) {
        for (const task of Object.values(state.tasks)) {
          if (isRecord(task)) scrubTerminalTask(task)
        }
        atomicWriteJson(stateFile, state)
      }
      return result
    })
  }

  function ownedTask(state, sessionId, taskId) {
    const task = state.tasks[taskId]
    if (!task || task.sessionId !== sessionId) throw Error('任务不存在或不属于当前会话')
    return task
  }

  function currentTask(taskId) {
    const state = readState()
    return state.tasks[taskId] ?? null
  }

  function isTerminalStatus(status) {
    return status === 'completed' || status === 'failed'
  }

  function leaseAlive(task, at) {
    return isRecord(task.lease) && task.lease.owner !== owner
      && task.lease.expiresAt > at && isPidAlive(task.lease.pid)
  }

  function acquireLease(taskId) {
    return transact(state => {
      const task = state.tasks[taskId]
      if (!task || isTerminalStatus(task.status)) return false
      const at = now()
      if (leaseAlive(task, at)) return false
      task.lease = { owner, pid: process.pid, expiresAt: at + leaseTtlMs }
      task.updatedAt = at
      return true
    })
  }

  function touchLease(taskId, force = false) {
    const snapshot = currentTask(taskId)
    if (!force && snapshot?.lease?.owner === owner
      && snapshot.lease.expiresAt - now() > leaseTtlMs / 2) return true
    return transact(state => {
      const task = state.tasks[taskId]
      if (!task) return false
      const at = now()
      if (isRecord(task.lease) && task.lease.owner !== owner) return false
      if (!force && isRecord(task.lease) && task.lease.expiresAt - at > leaseTtlMs / 2) return true
      task.lease = { owner, pid: process.pid, expiresAt: at + leaseTtlMs }
      task.updatedAt = at
      return true
    })
  }

  function releaseLease(taskId) {
    try {
      transact(state => {
        const task = state.tasks[taskId]
        if (task?.lease?.owner === owner) {
          delete task.lease
          task.updatedAt = now()
        }
      })
    } catch {}
  }

  function resolvePlan(request, planId, sessionId) {
    if (typeof studioApi.resolvePlan === 'function') {
      const resolved = studioApi.resolvePlan({ planId, session: sessionId })
      if (resolved && typeof resolved.then === 'function') {
        throw Error('resolvePlan 必须同步返回计划记录')
      }
      if (!isRecord(resolved)) throw Error('当前会话没有此计划')
      return { resolved, preliminary: null }
    }
    const preflight = studioApi.preflight({
      planId,
      session: sessionId,
      ...(request.projectId ? { project: request.projectId } : {}),
    })
    if (preflight && typeof preflight.then === 'function') {
      throw Error('预检必须同步返回结果')
    }
    if (!isRecord(preflight)) throw Error('计划预检失败')
    const decision = isRecord(preflight.decision) ? preflight.decision : {}
    return {
      resolved: {
      ...decision,
      workflow: decision.workflow ?? preflight.id,
      hash: decision.hash ?? preflight.hash,
      prompt: decision.prompt ?? preflight.args?.prompt ?? preflight.prompt,
      count: decision.count ?? preflight.count,
      project: decision.project ?? preflight.project,
      },
      preliminary: preflight,
    }
  }

  function validatePlanAndPreflight(request, planId, sessionId) {
    const resolvedPlan = resolvePlan(request, planId, sessionId)
    const resolved = resolvedPlan.resolved
    const preliminary = resolvedPlan.preliminary ?? studioApi.preflight({
        planId,
        session: sessionId,
        ...(request.projectId ? { project: request.projectId } : {}),
      })
    if (preliminary && typeof preliminary.then === 'function') {
      throw Error('预检必须同步返回结果')
    }
    if (!isRecord(preliminary)) throw Error('计划预检失败')
    const decision = isRecord(preliminary.decision) ? preliminary.decision : {}
    const planCount = resolved.count ?? decision.count ?? preliminary.count
    if (planCount !== 1) {
      if (Number.isSafeInteger(planCount) && planCount > 1) {
        throw Error('该方案包含多张图片，studio_daily 仅接受单图方案，不能截取第一张')
      }
      throw Error('无法确认方案为单图方案，已拒绝启动')
    }
    const preflightCount = preliminary.count ?? decision.count
    if (preflightCount !== undefined && preflightCount !== 1) {
      throw Error('预检结果为多图方案，studio_daily 已拒绝')
    }
    if (resolved.planId && resolved.planId !== planId) throw Error('计划编号与当前会话不匹配')
    if (decision.planId && decision.planId !== planId) throw Error('预检计划编号与当前会话不匹配')
    const planProject = resolved.project ?? decision.project ?? preliminary.project
    const projectId = request.projectId === undefined
      ? planProject
      : cleanText(request.projectId, 'projectId', { max: 96 })
    if (typeof projectId !== 'string' || !projectId) throw Error('projectId 无效')
    if (planProject && projectId !== planProject) throw Error('计划不属于该项目')
    const planWorkflow = resolved.workflow ?? decision.workflow ?? preliminary.id
    const workflowId = request.workflowId === undefined
      ? planWorkflow
      : cleanText(request.workflowId, 'workflowId')
    if (typeof workflowId !== 'string' || !workflowId) throw Error('workflowId 无效')
    if (planWorkflow && workflowId !== planWorkflow) throw Error('workflowId 与当前计划不一致')
    const prompt = resolved.prompt ?? decision.prompt ?? preliminary.prompt ?? preliminary.args?.prompt
    if (typeof prompt !== 'string' || !prompt.trim()) throw Error('计划缺少有效提示词')
    let effectivePrompt
    if (resolved.effectivePrompt !== undefined) {
      if (typeof resolved.effectivePrompt !== 'string' || resolved.effectivePrompt.length <= prompt.length
        || resolved.effectivePrompt.length > 16000 || !resolved.effectivePrompt.startsWith(prompt)
        || resolved.effectivePrompt.includes('\0')) {
        throw Error('计划中的实际提示词无效')
      }
      effectivePrompt = resolved.effectivePrompt
      const preflightPrompt = preliminary.args?.prompt
      if (typeof preflightPrompt === 'string' && preflightPrompt !== effectivePrompt.trim()) {
        throw Error('预检实际提示词与计划不一致，已拒绝')
      }
    } else {
      const preflightPrompt = preliminary.args?.prompt
      if (typeof preflightPrompt === 'string' && preflightPrompt.trim() !== prompt.trim()) {
        if (preflightPrompt.length <= prompt.length || preflightPrompt.length > 16000
          || !preflightPrompt.startsWith(prompt) || preflightPrompt.includes('\0')) {
          throw Error('预检实际提示词与计划不一致，已拒绝')
        }
        effectivePrompt = preflightPrompt
      }
    }
    const hash = resolved.hash ?? decision.hash ?? preliminary.hash
    if (typeof hash !== 'string' || !hash) throw Error('计划缺少工作流哈希')
    const resolvedHasSelection = own(resolved, 'modelSelection') && resolved.modelSelection !== undefined
    const preliminaryHasSelection = own(preliminary, 'modelSelection') && preliminary.modelSelection !== undefined
    const modelSelectionPresent = resolvedHasSelection || preliminaryHasSelection
    const modelSelection = modelSelectionPresent
      ? clone(resolvedHasSelection ? resolved.modelSelection : preliminary.modelSelection)
      : undefined
    const loras = Array.isArray(preliminary.loras) ? clone(preliminary.loras) : []
    const seed = Number.isSafeInteger(resolved.seed) ? resolved.seed
      : Number.isSafeInteger(preliminary.args?.seed) ? preliminary.args.seed : null
    const reasons = [
      ...(Array.isArray(resolved.modelReasons) ? resolved.modelReasons : []),
      ...(Array.isArray(preliminary.modelReasons) ? preliminary.modelReasons : []),
    ]
    const explicitManual = [resolved.manualSelection, preliminary.manualSelection]
      .filter(value => typeof value === 'boolean')
    const legacyManual = resolved.manual === true || preliminary.manual === true
    const manualSelection = explicitManual.length
      ? explicitManual.some(Boolean) || legacyManual
      : legacyManual || reasons.some(reason => typeof reason === 'string' && /显式锁定选择|调用方显式/.test(reason))
    const ignoreMemory = resolved.ignoreMemory === true
      || preliminary.ignoreMemory === true
      || request.ignoreMemory === true
    const memoryDisabled = ignoreMemory || legacyManual || manualSelection
    const dailyLearning = memoryDisabled ? null : normalizeDailyLearning(resolved.dailyLearning)
    const sharedLearning = memoryDisabled || dailyLearning
      ? null
      : normalizeSharedLearning(resolved.sharedLearning ?? preliminary.sharedLearning)
    return {
      planId,
      projectId,
      workflowId,
      hash,
      prompt,
      ...(effectivePrompt !== undefined ? { effectivePrompt } : {}),
      negative: resolved.negative ?? preliminary.negative ?? '',
      seed,
      modelSelectionPresent,
      modelSelection,
      loras,
      ignoreMemory,
      locks: clone(resolved.locks ?? resolved.locked ?? preliminary.locks ?? preliminary.locked ?? null),
      manual: legacyManual || manualSelection,
      manualSelection,
      dailyLearning,
      sharedLearning,
    }
  }

  function publicSnapshotFromState(state, sessionId, taskId) {
    return publicTask(ownedTask(state, sessionId, taskId))
  }

  function start(input) {
    if (!isRecord(input)) throw Error('启动请求无效')
    const sessionId = cleanText(input.sessionId, 'sessionId')
    const planId = cleanText(input.planId, 'planId')
    const effectiveMaxImages = normalizeMaxImages(input.maxImages, config)
    const fingerprint = requestFingerprint({
      ...input,
      sessionId,
      planId,
      maxImages: effectiveMaxImages,
    })
    const idempotencyKey = hashText(`${sessionId}\0${planId}`)
    const existing = transact(state => {
      const taskId = state.idempotency[idempotencyKey]
      if (!taskId) return null
      const task = state.tasks[taskId]
      if (!task) return null
      if (task.fingerprint && task.fingerprint !== fingerprint) {
        throw Error('同一会话和方案已存在不同参数的日常任务，请为新参数重新规划')
      }
      return publicTask(task)
    }, { write: false })
    if (existing) return existing

    const validated = validatePlanAndPreflight(input, planId, sessionId)
    const autoOptimize = input.autoOptimize === true
    const maxImages = effectiveMaxImages
    const topic = normalizeTopicValue(input.topic, validated.prompt)
    const rubric = normalizeRubricValue(input.rubric, config, topic)
    let inspection = null
    if (autoOptimize) {
      if (!isRecord(activeReviewer)
        || typeof activeReviewer.inspect !== 'function'
        || typeof activeReviewer.review !== 'function') {
        throw Error('评审器未就绪，拒绝启动自动优化任务')
      }
      try {
        inspection = activeReviewer.inspect()
      } catch {
        throw Error('评审器未就绪，拒绝启动自动优化任务')
      }
      if (inspection && typeof inspection.then === 'function') {
        throw Error('评审器 inspect 必须同步返回就绪状态')
      }
      if (!isRecord(inspection) || inspection.ready !== true) {
        throw Error('评审器未就绪，拒绝启动自动优化任务')
      }
    }
    const createdAt = now()
    const reserved = transact(state => {
      const previousId = state.idempotency[idempotencyKey]
      if (previousId && state.tasks[previousId]) {
        const previous = state.tasks[previousId]
        if (previous.fingerprint && previous.fingerprint !== fingerprint) {
          throw Error('同一会话和方案已存在不同参数的日常任务，请为新参数重新规划')
        }
        return { task: publicTask(previous), created: false }
      }
      const taskId = `daily-${crypto.randomUUID()}`
      const task = {
        taskId,
        idempotencyKey,
        fingerprint,
        sessionId,
        planId,
        projectId: validated.projectId,
        workflowId: validated.workflowId,
        topic,
        rubric,
        autoOptimize,
        maxImages,
        ignoreMemory: input.ignoreMemory === true || validated.ignoreMemory,
        status: 'pending',
        reason: 'queued',
        phase: 'new',
        attempts: 0,
        imagesUsed: 0,
        currentRound: null,
        currentCandidate: null,
        best: null,
        rounds: [],
        nextCandidate: null,
        lastAdjustment: null,
        stopRequested: false,
        experienceSaved: false,
        planSnapshot: validated,
        configSnapshot,
        reviewerMode: autoOptimize && typeof inspection?.mode === 'string'
          ? inspection.mode.trim().toLowerCase()
          : '',
        createdAt,
        updatedAt: createdAt,
      }
      state.tasks[taskId] = task
      state.idempotency[idempotencyKey] = taskId
      return { task: publicTask(task), created: true }
    })
    if (reserved.created) scheduleRun(reserved.task.taskId)
    return reserved.task
  }

  function taskState(input) {
    if (!isRecord(input)) throw Error('查询请求无效')
    const sessionId = cleanText(input.sessionId, 'sessionId')
    const taskId = cleanText(input.taskId, 'taskId')
    return publicSnapshotFromState(readState(), sessionId, taskId)
  }

  function image(input) {
    if (!isRecord(input)) throw Error('图片请求无效')
    const sessionId = cleanText(input.sessionId, 'sessionId')
    const taskId = cleanText(input.taskId, 'taskId')
    const task = ownedTask(readState(), sessionId, taskId)
    const imageId = task.best?.imageId
      ?? [...(task.rounds ?? [])].reverse().find(round => round.imageId)?.imageId
    if (!imageId) throw Error('任务尚无可返回的作品')
    return studioApi.image(imageId)
  }

  function stop(input) {
    if (!isRecord(input)) throw Error('停止请求无效')
    const sessionId = cleanText(input.sessionId, 'sessionId')
    const taskId = cleanText(input.taskId, 'taskId')
    return transact(state => {
      const task = ownedTask(state, sessionId, taskId)
      if (isTerminalStatus(task.status)) return publicTask(task)
      task.stopRequested = true
      task.status = 'stopped'
      task.reason = 'stopped'
      task.updatedAt = now()
      return publicTask(task)
    })
  }

  function scheduleRun(taskId) {
    const key = `${rootDir}\0${taskId}`
    const existing = RUNNING.get(key)
    if (existing) {
      existing.finally(() => {
        const task = currentTask(taskId)
        if (task && task.status === 'pending' && task.stopRequested !== true) scheduleRun(taskId)
      })
      return
    }
    setImmediate(() => {
      void runTask(taskId)
    })
  }

  function resume(input) {
    if (!isRecord(input)) throw Error('恢复请求无效')
    const sessionId = cleanText(input.sessionId, 'sessionId')
    const taskId = cleanText(input.taskId, 'taskId')
    const result = transact(state => {
      const task = ownedTask(state, sessionId, taskId)
      if (task.status === 'completed' || task.status === 'failed') return { task: publicTask(task), run: false }
      if (task.status === 'stopped') {
        const round = task.rounds?.[task.currentRound]
        if (round && ['submitting', 'waiting_generation'].includes(task.phase)) {
          round.startedAt = now()
        }
      }
      task.stopRequested = false
      task.status = 'pending'
      task.reason = 'resuming'
      task.updatedAt = now()
      return { task: publicTask(task), run: true }
    })
    if (result.run) scheduleRun(taskId)
    return result.task
  }

  function failTask(taskId, reason, roundIndex = null) {
    transact(state => {
      const task = state.tasks[taskId]
      if (!task) return
      if (task.stopRequested || task.status === 'stopped') return
      if (roundIndex !== null && task.rounds[roundIndex]) {
        task.rounds[roundIndex].status = 'failed'
        task.rounds[roundIndex].finishedAt = now()
      }
      task.status = 'failed'
      task.reason = reason
      task.phase = 'finished'
      task.updatedAt = now()
    })
  }

  function stopTask(taskId) {
    transact(state => {
      const task = state.tasks[taskId]
      if (!task) return
      if (!isTerminalStatus(task.status)) {
        task.stopRequested = true
        task.status = 'stopped'
        task.reason = 'stopped'
        task.updatedAt = now()
      }
    })
  }

  function reserveRound(taskId) {
    return transact(state => {
      const task = state.tasks[taskId]
      if (!task) return 'stop'
      if (isTerminalStatus(task.status)) return 'terminal'
      if (task.stopRequested) return 'stop'
      if (!['new', 'ready_next'].includes(task.phase)) return 'continue'
      const index = task.rounds.length
      const limit = task.autoOptimize ? task.maxImages : 1
      if (index >= limit || task.imagesUsed >= limit) {
        task.status = 'completed'
        task.reason = task.autoOptimize ? 'max_images' : 'completed'
        task.phase = 'finished'
        task.updatedAt = now()
        return 'terminal'
      }
      let candidate
      if (index === 0) {
        const snapshot = task.planSnapshot
        candidate = {
          mode: 'plan',
          seed: snapshot.seed,
          modelSelectionPresent: snapshot.modelSelectionPresent,
          modelSelection: clone(snapshot.modelSelection),
          loras: clone(snapshot.loras),
          parameterChange: null,
          parentImageId: null,
        }
      } else {
        candidate = clone(task.nextCandidate)
      }
      if (!isRecord(candidate)) {
        task.status = 'failed'
        task.reason = 'candidate_missing'
        task.phase = 'finished'
        task.updatedAt = now()
        return 'terminal'
      }
      const request = index === 0
        ? buildPlanRequest(task)
        : buildRawRequest(task, index, candidate)
      const at = now()
      const round = {
        index,
        status: 'submitting',
        reviewStatus: 'none',
        imageId: null,
        jobId: null,
        score: null,
        hardPass: null,
        exposure: null,
        reason: '',
        seed: Number.isSafeInteger(candidate.seed) ? candidate.seed : null,
        parentImageId: candidate.parentImageId ?? null,
        parameterChange: candidate.parameterChange ? clone(candidate.parameterChange) : null,
        request,
        generationSpec: index === 0 ? null : {
          seed: candidate.seed,
          modelSelectionPresent: candidate.modelSelectionPresent === true,
          modelSelection: clone(candidate.modelSelection),
          loras: clone(candidate.loras),
        },
        reviewId: crypto.randomBytes(16).toString('hex'),
        reviewAttempts: 0,
        createdAt: at,
        startedAt: at,
        finishedAt: null,
      }
      task.rounds.push(round)
      task.currentRound = index
      task.attempts += 1
      task.imagesUsed += 1
      task.nextCandidate = null
      task.currentCandidate = {
        round: index,
        imageId: null,
        seed: round.seed,
        parameterChange: round.parameterChange ? clone(round.parameterChange) : null,
      }
      task.phase = 'submitting'
      task.status = 'pending'
      task.reason = 'generating'
      task.updatedAt = at
      return 'submit'
    })
  }

  async function submitRound(taskId) {
    let task = currentTask(taskId)
    if (!task || task.stopRequested || isTerminalStatus(task.status)) return 'stop'
    const index = task.currentRound
    const round = task.rounds[index]
    if (!round) return 'continue'
    if (round.jobId) return 'continue'
    if (now() - round.startedAt > generationTimeoutMs) {
      transact(state => {
        const current = state.tasks[taskId]
        if (!current || current.stopRequested) return
        current.status = 'stopped'
        current.reason = 'generation_timeout'
        current.updatedAt = now()
      })
      return 'pause'
    }
    if (index > 0) {
      let prepared
      try {
        prepared = await Promise.resolve(studioApi.preflight(round.request))
      } catch {
        failTask(taskId, 'generation_preflight', index)
        return 'terminal'
      }
      if (!isRecord(prepared)) {
        failTask(taskId, 'generation_preflight', index)
        return 'terminal'
      }
      const count = prepared.count ?? prepared.decision?.count
      if (count !== undefined && count !== 1) {
        failTask(taskId, 'generation_preflight', index)
        return 'terminal'
      }
    }
    task = currentTask(taskId)
    if (!task || task.stopRequested || isTerminalStatus(task.status)) return 'stop'
    let job
    try {
      job = await Promise.resolve(studioApi.start(round.request))
    } catch (error) {
      const message = typeof error?.message === 'string' ? error.message : ''
      if (/当前任务尚未结束|busy/i.test(message)) {
        const retry = transact(state => {
          const current = state.tasks[taskId]
          if (!current || current.stopRequested || isTerminalStatus(current.status)) return false
          current.status = 'pending'
          current.reason = 'studio_busy'
          current.updatedAt = now()
          return true
        })
        if (!retry) return 'stop'
        if (now() - round.startedAt > generationTimeoutMs) {
          transact(state => {
            const current = state.tasks[taskId]
            if (!current || current.stopRequested) return
            current.status = 'stopped'
            current.reason = 'generation_timeout'
            current.updatedAt = now()
          })
          return 'pause'
        }
        touchLease(taskId, true)
        await sleep(pollMs)
        return 'continue'
      }
      failTask(taskId, 'generation_error', index)
      return 'terminal'
    }
    const jobId = typeof job === 'string' ? job : job?.id
    if (typeof jobId !== 'string' || !jobId) {
      failTask(taskId, 'generation_receipt_invalid', index)
      return 'terminal'
    }
    transact(state => {
      const current = state.tasks[taskId]
      if (!current) return
      const currentRound = current.rounds[index]
      if (!currentRound) return
      currentRound.jobId = jobId
      currentRound.status = 'generated_pending'
      current.phase = 'waiting_generation'
      if (!current.stopRequested && !isTerminalStatus(current.status)) {
        current.reason = 'generating'
      }
      current.updatedAt = now()
    })
    return 'continue'
  }

  async function waitGeneration(taskId) {
    for (;;) {
      if (!touchLease(taskId)) return 'pause'
      const task = currentTask(taskId)
      if (!task) return 'stop'
      if (task.stopRequested || task.status === 'stopped') return 'pause'
      if (isTerminalStatus(task.status)) return 'terminal'
      const index = task.currentRound
      const round = task.rounds[index]
      if (!round) return 'continue'
      if (!round.jobId) return 'continue'
      if (now() - round.startedAt > generationTimeoutMs) {
        transact(state => {
          const current = state.tasks[taskId]
          if (!current || current.stopRequested) return
          current.status = 'stopped'
          current.reason = 'generation_timeout'
          current.updatedAt = now()
        })
        return 'pause'
      }
      let native
      try {
        native = await Promise.resolve(studioApi.state())
      } catch {
        await sleep(pollMs)
        continue
      }
      const jobs = Array.isArray(native) ? native : native?.jobs
      const job = Array.isArray(jobs) ? jobs.find(item => item?.id === round.jobId) : null
      if (!job) {
        await sleep(pollMs)
        continue
      }
      if (!job.end) {
        await sleep(pollMs)
        continue
      }
      const at = now()
      const outcome = transact(state => {
        const current = state.tasks[taskId]
        if (!current) return 'stop'
        const currentRound = current.rounds[index]
        if (!currentRound) return 'stop'
        const images = Array.isArray(job.images) ? job.images : []
        if (job.error || job.uncertain === true || images.length !== 1) {
          currentRound.status = 'failed'
          currentRound.finishedAt = at
          if (!current.stopRequested) {
            current.status = 'failed'
            current.reason = images.length > 1 ? 'multiple_images_returned' : 'generation_failed'
            current.phase = 'finished'
          }
          current.updatedAt = at
          return current.stopRequested ? 'pause' : 'terminal'
        }
        const imageId = imageIdOf(images[0])
        if (!imageId) {
          currentRound.status = 'failed'
          currentRound.finishedAt = at
          if (!current.stopRequested) {
            current.status = 'failed'
            current.reason = 'generation_receipt_invalid'
            current.phase = 'finished'
          }
          current.updatedAt = at
          return current.stopRequested ? 'pause' : 'terminal'
        }
        const actualSeed = Number.isSafeInteger(images[0].seed) ? images[0].seed
          : Number.isSafeInteger(job.seed) ? job.seed
            : Number.isSafeInteger(currentRound.seed) ? currentRound.seed
              : generationSpecFromPlan(current.planSnapshot, null).seed
        currentRound.imageId = imageId
        currentRound.seed = actualSeed
        currentRound.status = 'generated'
        currentRound.finishedAt = at
        currentRound.generationSpec = index === 0
          ? generationSpecFromPlan(current.planSnapshot, actualSeed)
          : { ...clone(currentRound.generationSpec), seed: actualSeed }
        current.currentCandidate = {
          round: index,
          imageId,
          seed: actualSeed,
          parameterChange: currentRound.parameterChange ? clone(currentRound.parameterChange) : null,
        }
        if (!current.autoOptimize) {
          current.best = {
            imageId,
            score: null,
            hardPass: null,
            exposure: null,
            reason: '',
            round: index,
            seed: actualSeed,
            parameterChange: currentRound.parameterChange ? clone(currentRound.parameterChange) : null,
          }
          current.status = current.stopRequested ? 'stopped' : 'completed'
          current.reason = current.stopRequested ? 'stopped' : 'completed'
          current.phase = 'finished'
          current.updatedAt = at
          return current.stopRequested ? 'pause' : 'terminal'
        }
        current.phase = 'review_waiting'
        current.status = current.stopRequested ? 'stopped' : 'pending'
        current.reason = current.stopRequested ? 'stopped' : 'review_waiting'
        current.updatedAt = at
        return current.stopRequested ? 'pause' : 'continue'
      })
      if (outcome === 'continue') return 'continue'
      if (outcome === 'terminal' || outcome === 'pause' || outcome === 'stop') return outcome
    }
  }

  async function callReviewer(payload) {
    let timer
    try {
      const reviewPromise = Promise.resolve(activeReviewer.review(payload))
      const timeoutPromise = new Promise(resolve => {
        timer = setTimeout(() => resolve({ status: 'timeout' }), reviewCallTimeoutMs)
        timer.unref?.()
      })
      return await Promise.race([reviewPromise, timeoutPromise])
    } catch {
      return { status: 'error' }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async function performReview(taskId) {
    const prepared = transact(state => {
      const task = state.tasks[taskId]
      if (!task) return { action: 'stop' }
      if (task.stopRequested || task.status === 'stopped') return { action: 'stop' }
      if (isTerminalStatus(task.status)) return { action: 'terminal' }
      if (!['review_waiting', 'reviewing'].includes(task.phase)) return { action: 'continue' }
      const index = task.currentRound
      const round = task.rounds[index]
      if (!round?.imageId) return { action: 'fail', index, reason: 'review_image_missing' }
      if (round.reviewStatus === 'scored') {
        task.phase = 'after_review'
        return { action: 'continue' }
      }
      const tuning = normalizeTuning(round.tuning) ?? tuningForRound(task, round)
      if (tuning) round.tuning = clone(tuning)
      task.phase = 'reviewing'
      task.status = 'pending'
      task.reason = 'reviewing'
      round.reviewAttempts = (round.reviewAttempts ?? 0) + 1
      task.updatedAt = now()
      return {
        action: 'review',
        imageId: round.imageId,
        reviewId: round.reviewId,
        topic: task.topic,
        rubric: task.rubric,
        ...(tuning ? { tuning: clone(tuning) } : {}),
      }
    })
    if (prepared.action === 'stop') return 'stop'
    if (prepared.action === 'terminal') return 'terminal'
    if (prepared.action === 'fail') {
      failTask(taskId, prepared.reason, prepared.index)
      return 'terminal'
    }
    if (prepared.action !== 'review') return prepared.action

    let sanitized
    try {
      const asset = await Promise.resolve(studioApi.image(prepared.imageId))
      sanitized = sanitizePng(imageBufferFromAsset(asset))
    } catch {
      failTask(taskId, 'review_image_invalid', currentTask(taskId)?.currentRound ?? null)
      return 'terminal'
    }
    const before = transact(state => {
      const task = state.tasks[taskId]
      if (!task || task.stopRequested || task.status === 'stopped') return false
      if (isTerminalStatus(task.status)) return false
      task.lease = {
        owner,
        pid: process.pid,
        expiresAt: now() + leaseTtlMs + reviewTimeoutMs + reviewCallTimeoutMs,
      }
      task.updatedAt = now()
      return true
    })
    if (!before) return 'stop'

    const payload = {
      reviewId: prepared.reviewId,
      taskId,
      png: Buffer.from(sanitized),
      topic: prepared.topic,
      rubric: prepared.rubric,
      timeoutMs: reviewTimeoutMs,
      ...(prepared.tuning ? { tuning: clone(prepared.tuning) } : {}),
    }
    const receipt = normalizeReceipt(await callReviewer(payload))
    const at = now()
    return transact(state => {
      const task = state.tasks[taskId]
      if (!task) return 'stop'
      const index = task.currentRound
      const round = task.rounds[index]
      if (!round) return 'stop'
      round.reviewStatus = receipt.status
      if (receipt.status === 'scored') {
        round.score = receipt.score
        round.hardPass = receipt.hardPass
        round.exposure = receipt.exposure
        round.reason = receipt.reason
        if (round.tuning) {
          round.adjustment = receipt.adjustment === undefined ? null : clone(receipt.adjustment)
        }
        round.finishedAt = at
        task.phase = 'after_review'
        if (task.stopRequested || task.status === 'stopped') {
          task.status = 'stopped'
          task.reason = 'stopped'
          task.updatedAt = at
          return 'stop'
        }
        task.status = 'pending'
        task.reason = 'reviewed'
        task.updatedAt = at
        return 'continue'
      }
      round.score = null
      round.hardPass = null
      round.exposure = null
      round.reason = receipt.status === 'pending' ? 'review_pending'
        : receipt.status === 'timeout' ? 'review_timeout'
          : receipt.status === 'duplicate' ? 'review_duplicate'
            : receipt.status === 'error' ? 'review_error' : 'review_invalid'
      if (task.stopRequested || task.status === 'stopped') {
        task.updatedAt = at
        return 'stop'
      }
      if (receipt.status === 'pending') {
        task.phase = 'review_waiting'
        task.status = 'pending'
        task.reason = 'review_pending'
      } else if (receipt.status === 'timeout') {
        task.phase = 'review_waiting'
        task.status = 'stopped'
        task.reason = 'review_timeout'
      } else if (receipt.status === 'error') {
        task.phase = 'finished'
        task.status = 'failed'
        task.reason = 'review_error'
      } else if (receipt.status === 'duplicate') {
        task.phase = 'finished'
        task.status = 'failed'
        task.reason = 'review_duplicate'
      } else {
        task.phase = 'finished'
        task.status = 'failed'
        task.reason = receipt.status === 'missing' ? 'review_missing' : 'review_invalid'
      }
      task.updatedAt = at
      return task.status === 'pending' ? 'pause' : 'terminal'
    })
  }

  function decideNext(taskId) {
    return transact(state => {
      const task = state.tasks[taskId]
      if (!task) return 'stop'
      if (task.stopRequested || task.status === 'stopped') return 'stop'
      if (isTerminalStatus(task.status)) return 'terminal'
      if (task.phase !== 'after_review') return 'continue'
      const index = task.currentRound
      const round = task.rounds[index]
      if (!round || round.reviewStatus !== 'scored') {
        task.status = 'failed'
        task.reason = 'review_incomplete'
        task.phase = 'finished'
        task.updatedAt = now()
        return 'terminal'
      }
      if (round.hardPass === true && (!task.best || round.score > task.best.score)) {
        task.best = {
          imageId: round.imageId,
          score: round.score,
          hardPass: true,
          exposure: round.exposure,
          reason: round.reason,
          round: index,
          seed: round.seed,
          parameterChange: round.parameterChange ? clone(round.parameterChange) : null,
        }
      }
      if (task.imagesUsed >= task.maxImages || task.rounds.length >= task.maxImages) {
        task.status = 'completed'
        task.reason = 'max_images'
        task.phase = 'finished'
        task.updatedAt = now()
        return 'terminal'
      }
      const baseSpec = clone(round.generationSpec)
      const tuning = normalizeTuning(round.tuning)
      if (tuning) {
        const decision = validateTuningAdjustment(tuning, round.adjustment)
        const next = decision.ok && decision.action === 'set'
          ? tunedCandidateFor(task, baseSpec, tuning, decision)
          : null
        if (!next) {
          task.status = 'completed'
          task.reason = decision.ok && decision.action === 'keep'
            ? 'daily_tuning_keep'
            : !decision.ok && decision.kind === 'missing'
              ? 'daily_tuning_missing'
              : !decision.ok && decision.kind === 'invalid'
                ? 'daily_tuning_invalid'
                : 'daily_tuning_target_unavailable'
          task.phase = 'finished'
          task.nextCandidate = null
          task.updatedAt = now()
          return 'terminal'
        }
        const improved = task.best?.round === index
        task.lastAdjustment = {
          ...clone(next.change),
          round: index,
          score: round.score,
          improved,
        }
        task.nextCandidate = {
          mode: 'raw',
          seed: next.spec.seed,
          modelSelectionPresent: next.spec.modelSelectionPresent === true,
          modelSelection: clone(next.spec.modelSelection),
          loras: clone(next.spec.loras),
          parameterChange: clone(next.change),
          parentImageId: round.imageId,
        }
        task.phase = 'ready_next'
        task.status = 'pending'
        task.reason = 'optimizing'
        task.updatedAt = now()
        return 'continue'
      }
      const receipt = {
        status: 'scored',
        score: round.score,
        hardPass: round.hardPass,
        exposure: round.exposure,
        reason: round.reason,
      }
      const next = nextCandidateFor(task, baseSpec, receipt, round)
      const improved = task.best?.round === index
      task.lastAdjustment = {
        ...clone(next.change),
        round: index,
        score: round.score,
        improved,
      }
      task.nextCandidate = {
        mode: 'raw',
        seed: next.spec.seed,
        modelSelectionPresent: next.spec.modelSelectionPresent === true,
        modelSelection: clone(next.spec.modelSelection),
        loras: clone(next.spec.loras),
        parameterChange: clone(next.change),
        parentImageId: round.imageId,
      }
      task.phase = 'ready_next'
      task.status = 'pending'
      task.reason = 'optimizing'
      task.updatedAt = now()
      return 'continue'
    })
  }

  async function maybeRemember(taskId) {
    let record = null
    let bestKey = null
    transact(state => {
      const task = state.tasks[taskId]
      if (!task) return
      if (!verifiedBest(task.best)) return
      bestKey = `${task.best.round}:${task.best.imageId}`
      if (task.experienceSavedFor === bestKey) return
      if (task.experienceSaved === true && !task.experienceSavedFor) return
      const id = `daily-${hashText(`${task.taskId}:${task.best.round}:${task.best.imageId}`).slice(0, 32)}`
      record = {
        id,
        version: 1,
        verified: true,
        source: 'studio_daily',
        projectId: task.projectId,
        workflowId: task.workflowId,
        topic: task.topic,
        rubric: task.rubric,
        score: task.best.score,
        hardPass: true,
        exposure: task.best.exposure,
        reason: task.best.reason ?? '',
        parameterChange: task.best.parameterChange ? clone(task.best.parameterChange) : null,
        round: task.best.round,
        createdAt: now(),
      }
    }, { write: false })
    if (!record) return
    try {
      await Promise.resolve(store.remember(record))
      transact(state => {
        const task = state.tasks[taskId]
        if (task) {
          task.experienceSaved = true
          task.experienceSavedFor = bestKey
          task.updatedAt = now()
        }
      })
    } catch {}
  }

  async function runTask(taskId) {
    const key = `${rootDir}\0${taskId}`
    if (RUNNING.has(key)) return RUNNING.get(key)
    const promise = (async () => {
      if (!acquireLease(taskId)) return
      try {
        for (;;) {
          if (!touchLease(taskId)) break
          const task = currentTask(taskId)
          if (!task) break
          if (task.stopRequested || task.status === 'stopped') break
          if (isTerminalStatus(task.status)) break
          let outcome
          if (task.phase === 'new' || task.phase === 'ready_next') {
            outcome = reserveRound(taskId)
            if (outcome === 'submit') outcome = await submitRound(taskId)
          } else if (task.phase === 'submitting') {
            outcome = await submitRound(taskId)
          } else if (task.phase === 'waiting_generation') {
            outcome = await waitGeneration(taskId)
          } else if (task.phase === 'review_waiting' || task.phase === 'reviewing') {
            outcome = await performReview(taskId)
          } else if (task.phase === 'after_review') {
            outcome = decideNext(taskId)
          } else {
            failTask(taskId, 'invalid_phase')
            break
          }
          if (outcome === 'pause' || outcome === 'stop' || outcome === 'terminal') break
        }
        const finalTask = currentTask(taskId)
        if (finalTask && ['completed', 'stopped'].includes(finalTask.status)) {
          await maybeRemember(taskId)
        }
      } catch {
        const current = currentTask(taskId)
        if (current && !current.stopRequested) failTask(taskId, 'internal_error')
      } finally {
        releaseLease(taskId)
      }
    })()
    RUNNING.set(key, promise)
    try {
      await promise
    } finally {
      if (RUNNING.get(key) === promise) RUNNING.delete(key)
    }
  }

  return {
    start,
    state: taskState,
    image,
    stop,
    resume,
  }
}

export const STUDIO_DAILY_TOPICS = TOPICS
export const STUDIO_DAILY_RUBRICS = RUBRICS
