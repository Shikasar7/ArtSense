import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { openStore } from './p6-store.mjs'

const ACTIONS = new Set(['plan', 'start', 'list', 'detail', 'pause', 'resume', 'cancel'])
const BUDGET_KEYS = new Set(['maxImages', 'maxRounds', 'maxSeconds', 'maxBytes', 'maxCost', 'targetScore', 'maxFailures'])
const UNSAFE_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const MAX_RECIPE_BYTES = 65536
const MAX_CHANGE_BYTES = 4096
const MAX_TEXT = 500

const REASON_MESSAGES = Object.freeze({
 registered: '已登记，等待可信宿主手动执行',
 planned: '计划预览已生成，尚未登记执行',
 no_change: '没有可验证的修改，已停止',
 plan_invalid: '计划结果无效，已停止',
 plan_failed: '计划步骤失败，已暂停',
 plan_unavailable: '未注入计划回调，已暂停',
 unauthorized: '当前没有执行授权，已暂停',
 not_ready: '生成环境未就绪，已暂停',
 vision_missing: '视觉评审能力缺失，已暂停',
 inspection_unavailable: '未注入预检回调，已暂停',
 inspection_failed: '生成预检失败，已暂停',
 inspection_invalid: '生成预检结果无效，已暂停',
 dispatch_unavailable: '未注入派发回调，已暂停',
 evaluation_unavailable: '未注入评价回调，已暂停',
 dispatch_failed: '样本派发失败',
 dispatch_unknown: '派发结果未知，已保守停止且不会重派',
 max_images: '已达到最大图片数',
 max_rounds: '已达到最大轮次',
 max_seconds: '已达到时间上限',
 max_bytes: '已达到字节预算上限',
 max_cost: '已达到费用预算上限',
 max_failures: '连续失败次数达到上限，已停止',
 no_improvement: '本轮未带来分数提升，已停止并保留此前最佳',
 target_reached: '已达到目标分数',
 evaluation_missing: '评价未返回结果，本轮不计入最佳',
 evaluation_invalid: '评价结果无效，本轮不计入最佳',
 evaluation_failed: '评价步骤失败，本轮不计入最佳',
 evaluation_unknown: '评价过程中断，本轮结果未知，已停止',
 pause_requested: '用户已暂停',
 cancel_requested: '用户已取消',
 not_active: '任务当前不可执行',
 in_flight: '任务正在执行中',
 invalid_input: '请求参数无效',
 invalid_budget: '预算参数无效',
 not_found: '创作任务不存在',
 conflict: '任务 id 已存在且参数不同',
 closed: '创作循环已关闭',
 storage_unavailable: '创作账本暂不可用',
 ok: '已完成'
})

class LoopError extends Error {
 constructor(code, message) {
  super(message)
  this.name = 'LoopError'
  this.code = code
 }
}

function fail(code, message) {
 throw new LoopError(code, message)
}

function record(value) {
 return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function own(value, key) {
 return Object.prototype.hasOwnProperty.call(value, key)
}

function exactKeys(value, allowed, label) {
 for (const key of Object.keys(value)) {
  if (!allowed.has(key)) fail('invalid_input', `${label}包含不允许的字段`)
 }
}

function messageFor(reason, fallback = '已处理') {
 if (typeof reason === 'string' && REASON_MESSAGES[reason]) return REASON_MESSAGES[reason]
 return fallback
}

function safeText(value, maxLength = MAX_TEXT) {
 if (typeof value !== 'string') return ''
 let text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ' ').trim()
 if (!text) return ''
 text = text
  .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '[已隐去]')
  .replace(/[A-Za-z]:[\\/][^\s"'<>]*/g, '[已隐去]')
  .replace(/\\\\[^\s"'<>]+/g, '[已隐去]')
  .replace(/(^|[\s"'(\[:：,，;；=])\/[^\s"'<>]*/g, '$1[已隐去]')
  .replace(/[A-Za-z0-9._-]+(?:\\[A-Za-z0-9._-]+)+/g, '[已隐去]')
  .replace(/\b(?:bearer|authorization)\b\s*[:=]?\s*[^\s,;]+/gi, '[已隐去]')
  .replace(/\b(?:token|secret|password|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '[已隐去]')
 if (text.length > maxLength) text = text.slice(0, maxLength)
 return text.trim()
}

function normalizeProject(value) {
 if (typeof value !== 'string' || value.includes('\0')) fail('invalid_input', 'project 必须是有效字符串')
 const project = value.trim().normalize('NFC')
 if (!project || project.length > 96 || /[\r\n\t]/.test(project) || UNSAFE_TEXT.test(project)) fail('invalid_input', 'project 无效')
 return project
}

function normalizeId(value, required = true) {
 if (value === undefined && !required) return null
 if (typeof value !== 'string' || !ID_PATTERN.test(value) || value.includes('..')) fail('invalid_input', '任务 id 无效')
 return value
}

function normalizeGoal(value) {
 if (typeof value !== 'string' || value.includes('\0')) fail('invalid_input', 'goal 必须是有效字符串')
 const goal = value.trim()
 if (!goal || goal.length > 2000 || UNSAFE_TEXT.test(goal.replace(/[\r\n\t]/g, ' '))) fail('invalid_input', 'goal 不能为空或过长')
 return goal.normalize('NFC')
}

function normalizeBudget(value) {
 if (!record(value)) fail('invalid_budget', 'budget 必须是预算对象')
 for (const key of Object.keys(value)) {
  if (!BUDGET_KEYS.has(key)) fail('invalid_budget', 'budget 包含不允许的字段')
 }
 if (Object.keys(value).length === 0) fail('invalid_budget', 'budget 不能为空对象')
 const raw = { ...value }
 const maxRoundsGiven = raw.maxRounds !== undefined
 const maxImagesGiven = raw.maxImages !== undefined
 const maxRounds = raw.maxRounds === undefined ? (maxImagesGiven ? raw.maxImages : 1) : raw.maxRounds
 const maxImages = raw.maxImages === undefined ? (maxRoundsGiven ? raw.maxRounds : 1) : raw.maxImages
 if (!Number.isSafeInteger(maxImages) || maxImages < 1 || maxImages > 1_000_000) fail('invalid_budget', 'maxImages 必须是 1 至 1000000 的整数')
 if (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 1_000_000) fail('invalid_budget', 'maxRounds 必须是 1 至 1000000 的整数')
 const maxSeconds = raw.maxSeconds === undefined ? 3600 : raw.maxSeconds
 if (typeof maxSeconds !== 'number' || !Number.isFinite(maxSeconds) || maxSeconds <= 0 || maxSeconds > 1e9) fail('invalid_budget', 'maxSeconds 必须是正数')
 const maxBytes = raw.maxBytes === undefined ? 256 * 1024 * 1024 : raw.maxBytes
 if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) fail('invalid_budget', 'maxBytes 必须是正整数')
 const maxCost = raw.maxCost === undefined ? 0 : raw.maxCost
 if (!Number.isSafeInteger(maxCost) || maxCost < 0) fail('invalid_budget', 'maxCost 必须是非负整数微单位')
 const targetScore = raw.targetScore === undefined ? 100 : raw.targetScore
 if (typeof targetScore !== 'number' || !Number.isFinite(targetScore) || targetScore < 0 || targetScore > 100) fail('invalid_budget', 'targetScore 必须在 0 到 100 之间')
 const maxFailures = raw.maxFailures === undefined ? 3 : raw.maxFailures
 if (!Number.isSafeInteger(maxFailures) || maxFailures < 1 || maxFailures > 1_000_000) fail('invalid_budget', 'maxFailures 必须是正整数')
 return { maxImages, maxRounds, maxSeconds, maxBytes, maxCost, targetScore, maxFailures }
}

function zeroUsed() {
 return { images: 0, rounds: 0, seconds: 0, bytes: 0, cost: 0 }
}

function makeId() {
 return `loop-${randomUUID()}`
}

function fingerprint(project, goal, budget) {
 return createHash('sha256').update(JSON.stringify({ project, goal, budget })).digest('hex')
}

function safeArtifactId(value) {
 if (typeof value !== 'string') return null
 const result = value.trim()
 if (!result || result.length > 256 || UNSAFE_TEXT.test(result)) return null
 if (/^[a-z]:/i.test(result) || result.startsWith('/') || result.startsWith('\\') || result.includes('\\')) return null
 if (/[a-z][a-z0-9+.-]*:/i.test(result) || result.includes('//')) return null
 if (result.split('/').some(part => !part || part === '.' || part === '..')) return null
 return result
}

function isNonNegativeSafeInt(value) {
 return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function cloneJson(value) {
 return JSON.parse(JSON.stringify(value))
}

function normalizeRecipe(value) {
 let json
 try {
  json = JSON.stringify(value)
 } catch {
  fail('plan_invalid', '计划 recipe 必须可序列化')
 }
 if (typeof json !== 'string') fail('plan_invalid', '计划 recipe 必须可序列化')
 if (Buffer.byteLength(json, 'utf8') > MAX_RECIPE_BYTES) fail('plan_invalid', '计划 recipe 超出大小限制')
 try {
  return JSON.parse(json)
 } catch {
  fail('plan_invalid', '计划 recipe 无效')
 }
}

function sanitizeStructured(value, depth, seen) {
 if (depth > 4) fail('plan_invalid', '计划 change 结构过深')
 if (value === null) return null
 if (typeof value === 'string') return safeText(value, 300)
 if (typeof value === 'number') {
  if (!Number.isFinite(value)) fail('plan_invalid', '计划 change 含非有限数值')
  return value
 }
 if (typeof value === 'boolean') return value
 if (typeof value !== 'object') fail('plan_invalid', '计划 change 含不支持的类型')
 if (seen.has(value)) fail('plan_invalid', '计划 change 存在循环引用')
 seen.add(value)
 let output
 if (Array.isArray(value)) {
  if (value.length > 32) fail('plan_invalid', '计划 change 数组过长')
  output = value.map(item => sanitizeStructured(item, depth + 1, seen))
 } else {
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) fail('plan_invalid', '计划 change 必须是普通对象')
  output = {}
  const entries = Object.entries(value)
  if (entries.length > 32) fail('plan_invalid', '计划 change 字段过多')
  for (const [key, item] of entries) {
   if (!key || key.length > 64 || UNSAFE_TEXT.test(key)) fail('plan_invalid', '计划 change 字段名无效')
   output[key] = sanitizeStructured(item, depth + 1, seen)
  }
 }
 seen.delete(value)
 return output
}

function normalizeChange(value) {
 if (typeof value === 'string') {
  const text = safeText(value, MAX_TEXT)
  if (!text) fail('plan_invalid', '计划 change 不能为空')
  return text
 }
 if (value !== null && typeof value === 'object') {
  const structured = sanitizeStructured(value, 0, new Set())
  let json
  try {
   json = JSON.stringify(structured)
  } catch {
   fail('plan_invalid', '计划 change 无效')
  }
  if (Buffer.byteLength(json, 'utf8') > MAX_CHANGE_BYTES) fail('plan_invalid', '计划 change 超出大小限制')
  return structured
 }
 fail('plan_invalid', '计划 change 不能为空')
}

function normalizePlanResult(raw) {
 if (raw === null || raw === undefined) return { kind: 'no_change' }
 if (!record(raw)) return { kind: 'invalid' }
 if (!own(raw, 'recipe') || raw.recipe === undefined) return { kind: 'invalid' }
 let recipe
 try {
  recipe = normalizeRecipe(raw.recipe)
 } catch {
  return { kind: 'invalid' }
 }
 let change
 try {
  change = normalizeChange(raw.change)
 } catch {
  return { kind: 'invalid' }
 }
 let reason = ''
 if (raw.reason !== undefined) {
  if (typeof raw.reason !== 'string') return { kind: 'invalid' }
  reason = safeText(raw.reason, MAX_TEXT)
 }
 return { kind: 'ok', recipe, recipeJson: JSON.stringify(recipe), change, reason }
}

function normalizeEvaluation(raw) {
 if (raw === null || raw === undefined) return { valid: false, outcome: 'missing', reason: 'evaluation_missing', score: null, hardPass: false }
 if (!record(raw)) return { valid: false, outcome: 'invalid', reason: 'evaluation_invalid', score: null, hardPass: false }
 const { score, hardPass } = raw
 if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) {
  return { valid: false, outcome: 'invalid', reason: 'evaluation_invalid', score: null, hardPass: false }
 }
 if (typeof hardPass !== 'boolean') return { valid: false, outcome: 'invalid', reason: 'evaluation_invalid', score: null, hardPass: false }
 let reason = ''
 if (raw.reason !== undefined) {
  if (typeof raw.reason !== 'string') return { valid: false, outcome: 'invalid', reason: 'evaluation_invalid', score: null, hardPass: false }
  reason = safeText(raw.reason, MAX_TEXT)
 }
 return { valid: true, outcome: 'ok', score, hardPass, reason }
}

function baseContext(snapshot) {
 const context = {
  project: snapshot.project,
  id: snapshot.id,
  goal: snapshot.goal,
  budget: { ...snapshot.budget },
  used: { ...snapshot.used },
  rounds: cloneJson(snapshot.rounds),
  best: snapshot.best ? cloneJson(snapshot.best) : null
 }
 return context
}

function publicResult(snapshot, { ok = true, code = 'ok', message = '' } = {}) {
 if (!snapshot) return { ok: false, code: 'not_found', message: messageFor('not_found') }
 const result = {
  ok,
  code,
  message: message || messageFor(code, REASON_MESSAGES[snapshot.reason] || '已处理'),
  id: snapshot.id,
  project: snapshot.project,
  goal: snapshot.goal,
  status: snapshot.status,
  reason: snapshot.reason,
  budget: snapshot.budget,
  used: snapshot.used,
  best: snapshot.best,
  rounds: snapshot.rounds
 }
 if (snapshot.createdAt !== undefined) result.createdAt = snapshot.createdAt
 if (snapshot.updatedAt !== undefined) result.updatedAt = snapshot.updatedAt
 return result
}

export function createLoop({ root, plan = null, inspect = null, dispatch = null, evaluate = null, now = Date.now } = {}) {
 if (typeof root !== 'string' || !root.trim() || root.includes('\0')) fail('invalid_input', 'root 必须是创作账本目录')
 for (const [name, fn] of [['plan', plan], ['inspect', inspect], ['dispatch', dispatch], ['evaluate', evaluate]]) {
  if (fn !== null && fn !== undefined && typeof fn !== 'function') fail('invalid_input', `${name} 必须是可信注入函数`)
 }
 if (typeof now !== 'function') fail('invalid_input', 'now 必须是函数')
 let store
 try {
  store = openStore({ root, now })
 } catch {
  throw Error('创作账本不可用')
 }
 const owner = store.owner
 let closed = false
 let activeTicks = 0

 async function run(data) {
  try {
   if (closed) return { ok: false, code: 'closed', message: messageFor('closed') }
   if (!record(data)) fail('invalid_input', '请求内容无效')
   const action = data.action
   if (typeof action !== 'string' || !ACTIONS.has(action)) fail('invalid_input', '创作循环 action 无效')
   if (action === 'plan') {
    exactKeys(data, new Set(['action', 'project', 'goal', 'budget']), '计划参数')
    const project = normalizeProject(data.project)
    const goal = normalizeGoal(data.goal)
    const budget = normalizeBudget(data.budget)
    return {
     ok: true, code: 'planned', message: messageFor('planned'), id: makeId(), project, goal,
     status: 'planned', reason: 'planned', budget, used: zeroUsed(), best: null, rounds: []
    }
   }
   if (action === 'start') {
    exactKeys(data, new Set(['action', 'project', 'id', 'goal', 'budget']), '登记参数')
    const project = normalizeProject(data.project)
    const goal = normalizeGoal(data.goal)
    const budget = normalizeBudget(data.budget)
    const id = normalizeId(data.id, false) ?? makeId()
    const createdAt = store.stamp()
    const outcome = store.insertTask({ id, project, goal, fingerprint: fingerprint(project, goal, budget), budget, createdAt })
    if (outcome.conflict) return { ok: false, code: 'conflict', message: messageFor('conflict'), id }
    if (!outcome.created) return publicResult(outcome.snapshot, { ok: true, code: 'exists', message: '任务已登记，未重复创建' })
    return publicResult(outcome.snapshot, { ok: true, code: 'started', message: '任务已登记，等待可信宿主手动执行' })
   }
   if (action === 'list') {
    exactKeys(data, new Set(['action', 'project']), '列表参数')
    const project = data.project === undefined ? undefined : normalizeProject(data.project)
    const items = store.listSnapshots(project)
    return { ok: true, code: 'ok', message: '任务列表', items }
   }
   exactKeys(data, new Set(['action', 'project', 'id']), `${action} 参数`)
   const project = normalizeProject(data.project)
   const id = normalizeId(data.id)
   if (action === 'detail') {
    const snapshot = store.getSnapshot(project, id)
    if (!snapshot) return { ok: false, code: 'not_found', message: messageFor('not_found') }
    return publicResult(snapshot, { ok: true, code: 'ok', message: '任务详情' })
   }
   if (action === 'pause') {
    const outcome = store.pause(project, id)
    if (!outcome.snapshot) return { ok: false, code: 'not_found', message: messageFor('not_found') }
    return publicResult(outcome.snapshot, { ok: true, code: outcome.changed ? 'paused' : 'unchanged', message: outcome.changed ? '任务已暂停' : messageFor(outcome.snapshot.reason, '任务状态未变化') })
   }
   if (action === 'resume') {
    const outcome = store.resume(project, id)
    if (!outcome.snapshot) return { ok: false, code: 'not_found', message: messageFor('not_found') }
    return publicResult(outcome.snapshot, { ok: true, code: outcome.changed ? 'resumed' : 'unchanged', message: outcome.changed ? '任务已恢复，等待可信宿主继续执行' : messageFor(outcome.snapshot.reason, '任务状态未变化') })
   }
   if (action === 'cancel') {
    const outcome = store.cancel(project, id)
    if (!outcome.snapshot) return { ok: false, code: 'not_found', message: messageFor('not_found') }
    return publicResult(outcome.snapshot, { ok: true, code: outcome.changed ? 'cancelled' : 'unchanged', message: outcome.changed ? '任务已取消' : messageFor(outcome.snapshot.reason, '任务状态未变化') })
   }
   return { ok: false, code: 'invalid_input', message: '创作循环 action 无效' }
  } catch (error) {
   if (error instanceof LoopError) return { ok: false, code: error.code, message: error.message }
   return { ok: false, code: 'storage_unavailable', message: messageFor('storage_unavailable') }
  }
 }

  async function executeTick(project, id, claimed) {
   const phase0 = store.setPhase(project, id, 'plan')
   if (!phase0.active) return blockedTick(phase0.snapshot)
   if (typeof plan !== 'function') return abortResult(project, id, { status: 'paused', reason: 'plan_unavailable' })
   let rawPlan
   try {
    rawPlan = await plan(baseContext(phase0.snapshot))
   } catch {
    if (closed) return closedTick()
    return abortResult(project, id, { status: 'paused', reason: 'plan_failed' })
   }
   if (closed) return closedTick()
   const planned = normalizePlanResult(rawPlan)
   if (planned.kind === 'no_change') return abortResult(project, id, { status: 'stopped', reason: 'no_change' })
   if (planned.kind !== 'ok') return abortResult(project, id, { status: 'stopped', reason: 'plan_invalid' })
   const phase1 = store.setPhase(project, id, 'inspect')
   if (!phase1.active) return blockedTick(phase1.snapshot)
   if (typeof inspect !== 'function') return abortResult(project, id, { status: 'paused', reason: 'inspection_unavailable' })
   let report
   try {
    report = await inspect({ ...baseContext(phase1.snapshot), recipe: cloneJson(planned.recipe) })
   } catch {
    if (closed) return closedTick()
    return abortResult(project, id, { status: 'paused', reason: 'inspection_failed' })
   }
   if (closed) return closedTick()
   let pauseReason = null
   if (!record(report)) pauseReason = 'inspection_invalid'
   else if (report.authorized !== true) pauseReason = 'unauthorized'
   else if (report.ready !== true) pauseReason = 'not_ready'
   else if (report.vision !== true) pauseReason = 'vision_missing'
   if (pauseReason) return abortResult(project, id, { status: 'paused', reason: pauseReason })
   const reserveBytes = report.bytes
   const reserveCost = report.cost === undefined ? 0 : report.cost
   if (!isNonNegativeSafeInt(reserveBytes) || !isNonNegativeSafeInt(reserveCost)) {
    return abortResult(project, id, { status: 'paused', reason: 'inspection_invalid' })
   }
   if (typeof dispatch !== 'function') return abortResult(project, id, { status: 'paused', reason: 'dispatch_unavailable' })
   if (typeof evaluate !== 'function') return abortResult(project, id, { status: 'paused', reason: 'evaluation_unavailable' })
   const phase2 = store.setPhase(project, id, 'reserve')
   if (!phase2.active) return blockedTick(phase2.snapshot)
   const reserved = store.reserveDispatch(project, id, {
    parentId: phase2.snapshot.best ? phase2.snapshot.best.artifactId : null,
    plan: { ...planned, bytes: reserveBytes, cost: reserveCost }
   })
   if (!reserved.ok) {
    if (reserved.leaseLost) return closed ? closedTick() : blockedTick(reserved.snapshot)
    return publicResult(reserved.snapshot, { ok: false, code: reserved.snapshot.reason || 'not_active' })
   }
   const index = reserved.index
   let answer
   try {
    answer = await dispatch({ ...baseContext(reserved.snapshot), recipe: cloneJson(planned.recipe) })
   } catch {
    if (closed) return closedTick()
    const unknown = store.recordDispatchUnknown(project, id, { index })
    if (!unknown.ok) return closed ? closedTick() : blockedTick(unknown.snapshot)
    return publicResult(unknown.snapshot, { ok: false, code: 'dispatch_unknown' })
   }
   if (closed) return closedTick()
   let failure = null
   let unknownShape = false
   let artifactId = null
   let actualBytes = reserveBytes
   let actualCost = 0
   if (!record(answer)) unknownShape = true
   else if (answer.failed === true) {
    actualBytes = answer.bytes === undefined ? 0 : answer.bytes
    actualCost = answer.cost === undefined ? 0 : answer.cost
    if (!isNonNegativeSafeInt(actualBytes) || !isNonNegativeSafeInt(actualCost)) unknownShape = true
    else failure = true
   } else {
    artifactId = safeArtifactId(answer.artifactId)
    if (!artifactId) unknownShape = true
    else {
     actualBytes = answer.bytes === undefined ? reserveBytes : answer.bytes
     actualCost = answer.cost === undefined ? 0 : answer.cost
     if (!isNonNegativeSafeInt(actualBytes) || !isNonNegativeSafeInt(actualCost)) unknownShape = true
    }
   }
   if (unknownShape) {
    const unknown = store.recordDispatchUnknown(project, id, { index })
    if (!unknown.ok) return closed ? closedTick() : blockedTick(unknown.snapshot)
    return publicResult(unknown.snapshot, { ok: false, code: 'dispatch_unknown' })
   }
   if (failure) {
    const failed = store.recordDispatchFailed(project, id, { index, bytes: actualBytes, cost: actualCost })
    if (!failed.ok) return closed ? closedTick() : blockedTick(failed.snapshot)
    return publicResult(failed.snapshot, { ok: false, code: 'dispatch_failed' })
   }
   const recorded = store.recordDispatchSuccess(project, id, { index, artifactId, bytes: actualBytes, cost: actualCost })
   if (!recorded.ok) return closed ? closedTick() : blockedTick(recorded.snapshot)
   if (recorded.snapshot.status === 'cancelled') {
    const finished = store.finishCancelledRound(project, id, { index })
    if (!finished.ok) return closed ? closedTick() : blockedTick(finished.snapshot)
    return publicResult(finished.snapshot, { ok: false, code: 'cancelled' })
   }
   const output = { artifactId, bytes: actualBytes, cost: actualCost }
   let rawEvaluation
   let evaluation
   try {
    rawEvaluation = await evaluate({ ...baseContext(recorded.snapshot), recipe: cloneJson(planned.recipe), output: { ...output } })
    evaluation = normalizeEvaluation(rawEvaluation)
   } catch {
    evaluation = { valid: false, outcome: 'failed', reason: 'evaluation_failed', score: null, hardPass: false }
   }
   if (closed) return closedTick()
   const finished = store.finishEvaluated(project, id, { index, evaluation })
   if (!finished.ok) return closed ? closedTick() : blockedTick(finished.snapshot)
   return publicResult(finished.snapshot, { ok: true, code: 'ok', message: messageFor(finished.snapshot.reason, `第 ${index + 1} 轮已完成`) })
  }

  function blockedTick(snapshot) {
   if (!snapshot) return { ok: false, code: 'not_found', message: messageFor('not_found') }
   return publicResult(snapshot, { ok: false, code: 'not_active', message: messageFor(snapshot.reason, messageFor('not_active')) })
  }

  function closedTick() {
   try {
    const snapshot = lastCloseSnapshot
    if (snapshot) return publicResult(snapshot, { ok: false, code: 'closed', message: messageFor('closed') })
   } catch {}
   return { ok: false, code: 'closed', message: messageFor('closed') }
  }

  function abortResult(project, id, spec) {
   const outcome = store.abortTick(project, id, spec)
   if (!outcome) return { ok: false, code: 'not_found', message: messageFor('not_found') }
   if (outcome.leaseLost) return blockedTick(outcome.snapshot)
   return publicResult(outcome.snapshot, { ok: false, code: outcome.snapshot.reason || spec.reason })
  }

  let lastCloseSnapshot = null
  let activeTask = null

  async function tick(data) {
   activeTicks += 1
   try {
    if (closed) return closedTick()
    if (!record(data)) return { ok: false, code: 'invalid_input', message: '执行请求无效' }
    exactKeys(data, new Set(['project', 'id']), '执行请求')
    const project = normalizeProject(data.project)
    const id = normalizeId(data.id)
    const claimed = store.claim(project, id, store.stamp())
    if (claimed.kind === 'missing') return { ok: false, code: 'not_found', message: messageFor('not_found') }
    if (claimed.kind === 'busy') return publicResult(claimed.snapshot, { ok: false, code: 'in_flight', message: messageFor('in_flight') })
    if (claimed.kind !== 'claimed') return blockedTick(claimed.snapshot)
    activeTask = { project, id }
    lastCloseSnapshot = claimed.snapshot
    return await executeTick(project, id, claimed.snapshot)
   } catch (error) {
    if (closed) return closedTick()
    if (error instanceof LoopError) return { ok: false, code: error.code, message: error.message }
    return { ok: false, code: 'storage_unavailable', message: messageFor('storage_unavailable') }
   } finally {
    activeTask = null
    activeTicks -= 1
    if (closed && activeTicks === 0) {
     try { store.closeDb() } catch {}
    }
   }
  }

  function close() {
   if (closed) return { ok: true, code: 'closed', closed: true }
   closed = true
   try {
    store.releaseOwner()
    if (activeTask) {
     try { lastCloseSnapshot = store.getSnapshot(activeTask.project, activeTask.id) } catch {}
    }
   } catch {}
   if (activeTicks === 0) {
    try { store.closeDb() } catch {}
   }
   return { ok: true, code: 'closed', closed: true }
  }

  return { run, tick, close }
}
