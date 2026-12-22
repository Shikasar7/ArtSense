import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { openLedger } from './p4-ledger.mjs'

export const PENDING_ASSESSMENT = Object.freeze({
 status: 'pending_manual', source: 'none', scores: {}, observations: []
})

const ACTIONS = new Set(['plan', 'enqueue', 'list', 'detail', 'pause', 'resume', 'cancel', 'tick'])
const SPEC_KEYS = new Set(['action', 'project', 'requestId', 'hypothesis', 'workflow', 'hash', 'prompt', 'baseId', 'loraId', 'weights', 'seeds', 'budget'])
const HASH = /^[0-9a-f]{64}$/
const REQUEST_ID = /^[\x21-\x7e]{1,128}$/
const SCORE_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const UNSAFE_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
const PATH_IN_TEXT = /(?:[a-z]:[\\/]|(?:^|[\s"'(])(?:\\\\|\/)(?:[^\s/]+\/)+|[a-z][a-z0-9+.-]*:\/\/)/i

class LabError extends Error {
 constructor(code, message) {
  super(message)
  this.name = 'LabError'
  this.code = code
 }
}

function invalid(message, code = 'invalid_input') {
 return new LabError(code, message)
}

function record(value) {
 return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(value, allowed, label = '参数') {
 for (const key of Object.keys(value)) {
  if (!allowed.has(key)) throw invalid(`${label}包含不允许的字段`)
 }
}

function text(value, label, maxLength, { trim = true, multiline = true } = {}) {
 if (typeof value !== 'string' || value.includes('\0') || (!multiline && /[\r\n\t]/.test(value))) {
  throw invalid(`${label}必须是有效字符串`)
 }
 const result = trim ? value.trim() : value
 if (!result) throw invalid(`${label}不能为空`)
 if (result.length > maxLength) throw invalid(`${label}过长`)
 if (UNSAFE_TEXT.test(result) || (!multiline && /[\x09-\x0d]/i.test(result))) throw invalid(`${label}包含控制字符`)
 return result
}

function normalizeProject(value) {
 return text(value, 'project', 96, { multiline: false }).normalize('NFC')
}

function normalizeRequestId(value, required) {
 if (value === undefined && !required) return null
 if (typeof value !== 'string' || !REQUEST_ID.test(value) || /[\\/]/.test(value)) {
  throw invalid('requestId 必须是 1 至 128 位不含空白、斜杠或控制字符的标识')
 }
 return value
}

function normalizeId(value) {
 if (typeof value !== 'string' || !REQUEST_ID.test(value) || /[\\/]/.test(value)) throw invalid('实验 id 无效')
 return value
}

function normalizeSpec(data, enqueue) {
 exactKeys(data, SPEC_KEYS, '实验参数')
 const project = normalizeProject(data.project)
 const requestId = normalizeRequestId(data.requestId, enqueue)
 const hypothesis = text(data.hypothesis, 'hypothesis', 4000)
 const workflow = text(data.workflow, 'workflow', 256, { multiline: false })
 if (typeof data.hash !== 'string' || !HASH.test(data.hash)) throw invalid('hash 必须是 64 位小写 SHA-256')
 const prompt = text(data.prompt, 'prompt', 20000)
 if (typeof data.baseId !== 'string' || !HASH.test(data.baseId)) throw invalid('baseId 必须是 64 位小写 SHA-256')
 if (typeof data.loraId !== 'string' || !HASH.test(data.loraId)) throw invalid('loraId 必须是 64 位小写 SHA-256')
 if (data.baseId === data.loraId) throw invalid('baseId 与 loraId 不能相同')
 if (!Array.isArray(data.weights) || data.weights.length < 1 || data.weights.length > 5) {
  throw invalid('weights 必须包含 1 至 5 个有限非零权重')
 }
 const weights = data.weights.map(weight => {
  if (typeof weight !== 'number' || !Number.isFinite(weight) || weight === 0 || weight < -20 || weight > 20) {
   throw invalid('weights 必须包含 1 至 5 个有限非零权重 [-20,20]')
  }
  return weight
 })
 if (!Array.isArray(data.seeds) || data.seeds.length < 1 || data.seeds.length > 5) {
  throw invalid('seeds 必须包含 1 至 5 个非负整数')
 }
 const seeds = data.seeds.map(seed => {
  if (!Number.isSafeInteger(seed) || seed < 0) throw invalid('seeds 必须包含 1 至 5 个非负整数')
  return seed
 })
 if (!record(data.budget)) throw invalid('budget 必须包含 maxImages、maxSeconds、maxBytes')
 exactKeys(data.budget, new Set(['maxImages', 'maxSeconds', 'maxBytes']), 'budget')
 const budget = {}
 for (const key of ['maxImages', 'maxSeconds', 'maxBytes']) {
  const value = data.budget[key]
  if (!Number.isSafeInteger(value) || value <= 0) throw invalid('budget 的三项预算必须是正整数')
  budget[key] = value
 }
 return { project, requestId, hypothesis, workflow, hash: data.hash, prompt, baseId: data.baseId, loraId: data.loraId, weights, seeds, budget }
}

function pendingManual() {
 return { status: 'pending_manual', source: 'none', scores: {}, observations: [] }
}

function makeId(prefix) {
 return `${prefix}-${randomUUID()}`
}

function addTimestamps(value, stamp) {
 return { ...value, createdAt: stamp, updatedAt: stamp }
}

function makeSteps(seeds, weights, idFactory) {
 const steps = []
 for (const seed of seeds) {
  for (const weight of [0, ...weights]) {
   const index = steps.length
   steps.push({
    index,
    seed,
    weight,
    status: 'pending',
    reason: '',
    imageId: null,
    jobId: null,
    assessment: pendingManual(),
    requestId: idFactory(index)
   })
  }
 }
 return steps
}

function fingerprint(spec) {
 return createHash('sha256').update(JSON.stringify({
  project: spec.project,
  hypothesis: spec.hypothesis,
  workflow: spec.workflow,
  hash: spec.hash,
  prompt: spec.prompt,
  baseId: spec.baseId,
  loraId: spec.loraId,
  weights: spec.weights,
  seeds: spec.seeds,
  budget: spec.budget
 })).digest('hex')
}

function inspectFailure(report) {
 if (!record(report)) return { reason: 'inspection_failed' }
 const requirements = [
  ['authorized', 'unauthorized'],
  ['inWindow', 'outside_window'],
  ['idle', 'not_idle'],
  ['queueClear', 'queue_busy'],
  ['gpuReady', 'gpu_not_ready'],
  ['diskReady', 'disk_not_ready'],
  ['versionsMatch', 'version_mismatch']
 ]
 try {
  for (const [field, reason] of requirements) {
   if (report[field] !== true) return { reason }
  }
  const estimate = report.estimate
  if (!record(estimate)) return { reason: 'estimate_unavailable' }
  const seconds = estimate.seconds
  const bytes = estimate.bytes
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return { reason: 'estimate_unavailable' }
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return { reason: 'estimate_unavailable' }
  return { reason: null, seconds, bytes }
 } catch {
  return { reason: 'inspection_failed' }
 }
}

function safeRef(value, label) {
 if (typeof value !== 'string') return null
 const result = value.trim()
 if (!result || result.length > 512 || UNSAFE_TEXT.test(result)) return null
 if (/^[a-z]:/i.test(result) || result.startsWith('/') || result.startsWith('\\') || result.includes('\\')) return null
 if (/[a-z][a-z0-9+.-]*:/i.test(result) || result.includes('//')) return null
 if (result.split('/').some(part => !part || part === '.' || part === '..')) return null
 if (PATH_IN_TEXT.test(result)) return null
 return result
}

function normalizeAssessment(value) {
 if (!record(value) || value.status !== 'evaluated' || value.source !== 'local') return pendingManual()
 if (!record(value.scores)) return pendingManual()
 const entries = Object.entries(value.scores)
 if (entries.length < 1 || entries.length > 64) return pendingManual()
 const scores = {}
 for (const [key, score] of entries) {
  if (!SCORE_KEY.test(key) || typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) return pendingManual()
  scores[key] = score
 }
 if (!Array.isArray(value.observations) || value.observations.length > 256) return pendingManual()
 const observations = []
 for (const observation of value.observations) {
  if (typeof observation !== 'string' || observation.length > 4000 || observation.includes('\0')) return pendingManual()
  if (PATH_IN_TEXT.test(observation) || observation.includes('\\')) return pendingManual()
  observations.push(observation)
 }
 return { status: 'evaluated', source: value.source, scores, observations }
}

function normalizeDispatch(value) {
 if (!record(value)) return { ok: false }
 const imageId = safeRef(value.imageId, 'imageId')
 const jobId = safeRef(value.jobId, 'jobId')
 if (!imageId || !jobId) return { ok: false }
 if (typeof value.seconds !== 'number' || !Number.isFinite(value.seconds) || value.seconds < 0 || value.seconds > 1e15) return { ok: false }
 if (!Number.isSafeInteger(value.bytes) || value.bytes < 0) return { ok: false }
 return {
  ok: true,
  imageId,
  jobId,
  seconds: value.seconds,
  bytes: value.bytes,
  assessment: normalizeAssessment(value.assessment)
 }
}

function classifyDispatchError(error) {
 let code = null
 try { code = record(error) ? error.code : null } catch {}
 if (code === 'DISPATCH_FAILED') return { status: 'failed', reason: 'dispatch_failed' }
 if (code === 'DISPATCH_TIMEOUT') return { status: 'uncertain', reason: 'dispatch_timeout' }
 if (code === 'DISPATCH_CANCELLED') return { status: 'uncertain', reason: 'dispatch_cancelled' }
 return { status: 'uncertain', reason: 'dispatch_unknown' }
}

function pathFreeError() {
 return invalid('实验队列存储暂不可用', 'storage_unavailable')
}

export function createLab({ root, inspect = null, dispatch = null, now = Date.now } = {}) {
 if (typeof root !== 'string' || !root.trim() || root.includes('\0')) throw invalid('root 必须是实验数据目录')
 if (inspect !== null && inspect !== undefined && typeof inspect !== 'function') throw invalid('inspect 必须是可信注入函数')
 if (dispatch !== null && dispatch !== undefined && typeof dispatch !== 'function') throw invalid('dispatch 必须是可信注入函数')
 if (typeof now !== 'function') throw invalid('now 必须是函数')
 const directory = path.resolve(root)
 let ledger
 try {
  fs.mkdirSync(directory, { recursive: true })
  ledger = openLedger({ file: path.join(directory, 'p4-lab.sqlite'), now })
 } catch {
  throw pathFreeError()
 }
 let closed = false

 function stamp() {
  const value = Number(now())
  return Number.isFinite(value) ? Math.trunc(value) : Date.now()
 }

 async function run(data) {
  if (closed) throw invalid('实验队列已关闭', 'closed')
  if (!record(data)) throw invalid('请求内容无效')
  const action = data.action
  if (typeof action !== 'string' || !ACTIONS.has(action)) throw invalid('research action 无效')
  try {
   if (action === 'plan') {
    exactKeys(data, SPEC_KEYS, '计划参数')
    const spec = normalizeSpec(data, false)
    const id = makeId('plan')
    const createdAt = stamp()
    const steps = makeSteps(spec.seeds, spec.weights, index => `${id}-${String(index + 1).padStart(2, '0')}`)
    return addTimestamps({
     id, ...spec, status: 'draft', reason: 'plan_only',
     used: { images: 0, seconds: 0, bytes: 0 }, steps, total: steps.length
    }, createdAt)
   }

   if (action === 'enqueue') {
    exactKeys(data, SPEC_KEYS, '入队参数')
    const spec = normalizeSpec(data, true)
    const id = makeId('exp')
    const createdAt = stamp()
    const steps = makeSteps(spec.seeds, spec.weights, index => `p4-${id}-${String(index + 1).padStart(2, '0')}-${randomUUID()}`)
    const result = ledger.createExperiment({
     id, ...spec, fingerprint: fingerprint(spec), steps
    }, createdAt)
    if (result.conflict) throw invalid('requestId 已用于不同实验', 'request_conflict')
    return result.experiment
   }

   if (action === 'list') {
    exactKeys(data, new Set(['action', 'project']))
    const project = data.project === undefined ? undefined : normalizeProject(data.project)
    return { items: ledger.list(project) }
   }

   exactKeys(data, new Set(['action', 'project', 'id']), `${action} 参数`)
   const project = normalizeProject(data.project)
   const id = normalizeId(data.id)

   if (action === 'detail') {
    const result = ledger.detail(project, id)
    if (!result) throw invalid('实验不存在', 'not_found')
    return result
   }
   if (action === 'pause') {
    const result = ledger.pause(project, id)
    if (!result) throw invalid('实验不存在', 'not_found')
    return result
   }
   if (action === 'resume') {
    const result = ledger.resume(project, id)
    if (!result) throw invalid('实验不存在', 'not_found')
    return result
   }
   if (action === 'cancel') {
    const result = ledger.cancel(project, id)
    if (!result) throw invalid('实验不存在', 'not_found')
    return result
   }

   const claimed = ledger.beginTick(project, id)
   if (claimed.kind === 'missing') throw invalid('实验不存在', 'not_found')
   if (claimed.kind === 'busy') return { ...claimed.experiment, reason: 'in_flight' }
   if (claimed.kind === 'blocked') return claimed.experiment
   if (typeof inspect !== 'function') {
    const result = ledger.abortInspect(project, id, claimed.index, claimed.attempt, 'inspection_unavailable')
    if (!result) throw invalid('实验不存在', 'not_found')
    return result
   }
   let report
   try {
    report = await inspect({ experiment: claimed.experiment, step: claimed.experiment.steps[claimed.index] })
   } catch {
    const result = ledger.abortInspect(project, id, claimed.index, claimed.attempt, 'inspection_failed')
    if (!result) throw invalid('实验不存在', 'not_found')
    return result
   }
   const inspected = inspectFailure(report)
   if (inspected.reason) {
    const result = ledger.abortInspect(project, id, claimed.index, claimed.attempt, inspected.reason)
    if (!result) throw invalid('实验不存在', 'not_found')
    return result
   }
   if (typeof dispatch !== 'function') {
    const result = ledger.abortInspect(project, id, claimed.index, claimed.attempt, 'dispatch_unavailable')
    if (!result) throw invalid('实验不存在', 'not_found')
    return result
   }
   const reserved = ledger.reserve(project, id, claimed.index, claimed.attempt, {
    seconds: inspected.seconds, bytes: inspected.bytes
   })
   if (reserved.missing) throw invalid('实验不存在', 'not_found')
   if (!reserved.ok) return reserved.experiment
   const step = reserved.experiment.steps[claimed.index]
 if (closed) {
  const result = ledger.closeInflight(project, id, claimed.index, claimed.attempt)
  if (!result) throw invalid('实验不存在', 'not_found')
  return result
 }
   let answer
   try {
    answer = await dispatch({ experiment: reserved.experiment, step, requestId: step.requestId })
   } catch (error) {
    const outcome = classifyDispatchError(error)
    const result = ledger.settleUnresolved(project, id, claimed.index, claimed.attempt, outcome.status, outcome.reason)
    if (!result) throw invalid('实验不存在', 'not_found')
    return result
   }
   let outcome
   try { outcome = normalizeDispatch(answer) } catch { outcome = { ok: false } }
   if (!outcome.ok) {
    const result = ledger.settleUnresolved(project, id, claimed.index, claimed.attempt, 'uncertain', 'dispatch_invalid_result')
    if (!result) throw invalid('实验不存在', 'not_found')
    return result
   }
   const result = ledger.settleSuccess(project, id, claimed.index, claimed.attempt, outcome)
   if (!result) throw invalid('实验不存在', 'not_found')
   return result
  } catch (error) {
   if (error instanceof LabError) throw error
   throw pathFreeError()
  }
 }

 async function close() {
  if (closed) return { closed: true }
  closed = true
  try {
   ledger.close()
  } catch {
   throw pathFreeError()
  }
  return { closed: true }
 }

 return { run, close }
}
