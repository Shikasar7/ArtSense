// P6 lead-owned, local-only blind strategy comparison.
// Strategies are trusted host callbacks. The independent scorer receives one
// neutral output at a time without arm, strategy id, peer output or hidden map.
// Synthetic scores say nothing about real visual quality.
import { createHash, randomBytes } from 'node:crypto'

export const COMPARE_VERSION = 'p6-compare-v1'
export const COMPARE_NOTICE = '固定合成需求与同预算的本机盲比，仅验证策略比较、回退和证据保留流程，不代表真实画质提升。'
const BUDGET_KEYS = Object.freeze(['maxImages', 'maxRounds', 'maxSeconds', 'maxBytes', 'maxCost', 'targetScore', 'maxFailures'])
const MAX_TASKS = 64

export const COMPARE_BUDGET = Object.freeze({
  maxImages: 8, maxRounds: 3, maxSeconds: 120, maxBytes: 8 * 1024 * 1024,
  maxCost: 4000, targetScore: 85, maxFailures: 2,
})

// Each request is only synthetic fixture text. They deliberately cover
// different demands so a policy cannot win by repeating one trivial sample.
export const SYNTHETIC_REQUESTS = Object.freeze([
  Object.freeze({ id: 'syn-01-subject', prompt: '一件蓝色陶瓷杯，白底，居中，柔和侧光。' }),
  Object.freeze({ id: 'syn-02-material', prompt: '透明玻璃水滴的近景，强调折射和清晰边缘。' }),
  Object.freeze({ id: 'syn-03-layout', prompt: '画面左侧一盏台灯，右侧留出大块安静空白。' }),
  Object.freeze({ id: 'syn-04-motion', prompt: '一只折纸飞机斜向飞过浅色背景，方向明确。' }),
  Object.freeze({ id: 'syn-05-color', prompt: '低饱和青灰与暖米色的双色静物构图。' }),
  Object.freeze({ id: 'syn-06-detail', prompt: '木质文具盒特写，可见木纹和金属搭扣。' }),
  Object.freeze({ id: 'syn-07-depth', prompt: '前后两把椅子形成遮挡，保持前后景深关系。' }),
  Object.freeze({ id: 'syn-08-style', prompt: '用简洁海报语言表现清晨站台，仅保留必要元素。' }),
])

export class CompareError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'CompareError'
    this.code = code
  }
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const bad = (code, message) => { throw new CompareError(code, message) }
const own = (object, key) => Object.hasOwn(object, key)
const json = value => JSON.stringify(value)
const sha256 = text => createHash('sha256').update(text).digest('hex')

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

function normalizeBudget(value, mismatch = false) {
  const reject = mismatch
    ? () => bad('budget_mismatch', '策略实际预算与同预算盲比要求不一致，已拒绝')
    : () => bad('invalid_budget', '预算必须完整给出七项有效上限')
  if (!isRecord(value) || Object.keys(value).some(key => !BUDGET_KEYS.includes(key))) reject()
  const out = {}
  for (const key of BUDGET_KEYS) {
    if (!own(value, key) && !(mismatch && key === 'maxCost')) reject()
    const omittedCost = mismatch && key === 'maxCost' && !own(value, key)
    const n = omittedCost ? 0 : value[key]
    if (typeof n !== 'number' || !Number.isFinite(n)) reject()
    if (['maxImages', 'maxRounds', 'maxFailures', 'maxBytes', 'maxCost'].includes(key)) {
      if (!Number.isSafeInteger(n) || n < 0) reject()
    } else if (n < 0 || (key === 'targetScore' && n > 100)) reject()
    if (['maxImages', 'maxRounds'].includes(key) && n < 1) reject()
    out[key] = n
  }
  return Object.freeze(out)
}

function normalizeRequests(requests) {
  if (!Array.isArray(requests) || requests.length === 0) bad('invalid_request', '盲比需要非空合成需求数组')
  const seenId = new Map()
  const promptOwner = new Map()
  const unique = []
  const duplicates = []
  for (let index = 0; index < requests.length; index++) {
    const raw = requests[index]
    if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.prompt !== 'string') {
      bad('invalid_request', `第 ${index + 1} 个盲比需求无效`)
    }
    const id = raw.id.trim(), prompt = raw.prompt.trim().normalize('NFC')
    if (!id || id.length > 128 || /[\x00-\x1f\x7f]/.test(id)) bad('invalid_request', `第 ${index + 1} 个需求标识无效`)
    if (!prompt || prompt.length > 4000 || /[\x00\x7f]/.test(prompt)) bad('invalid_request', `需求 ${id} 的提示词无效`)
    if (seenId.has(id)) {
      if (seenId.get(id) !== prompt) bad('duplicate_conflict', `重复需求标识 ${id} 对应不同提示词，已拒绝`)
      duplicates.push(index)
      continue
    }
    if (promptOwner.has(prompt)) bad('duplicate_conflict', `不同任务标识出现相同需求，无法确定去重归属，已拒绝`)
    if (unique.length >= MAX_TASKS) bad('invalid_request', `单次盲比最多接受 ${MAX_TASKS} 个唯一任务`)
    seenId.set(id, prompt)
    promptOwner.set(prompt, id)
    unique.push(Object.freeze({ id, prompt }))
  }
  return { unique, duplicatesRemoved: duplicates.length, duplicateIndexes: duplicates }
}

function readStrategies(strategies, budget) {
  if (!isRecord(strategies)) bad('invalid_strategy', '盲比需要 baseline 与 candidate 两个受信策略')
  const result = {}
  for (const arm of ['baseline', 'candidate']) {
    const raw = strategies[arm]
    if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.produce !== 'function' || !own(raw, 'budget')) {
      bad('invalid_strategy', `${arm} 策略缺少 id、预算或产生函数`)
    }
    const label = raw.id.trim()
    if (!label || label.length > 80 || /[\x00-\x1f\x7f]/.test(label)) bad('invalid_strategy', '策略标签无效')
    const declared = normalizeBudget(raw.budget)
    if (json(declared) !== json(budget)) bad('budget_mismatch', '策略声明预算与同预算盲比要求不一致，已拒绝')
    result[arm] = { arm, label, declaration: declared, produce: raw.produce }
  }
  if (result.baseline.label.toLowerCase() === result.candidate.label.toLowerCase()) {
    bad('invalid_strategy', '两个策略必须使用不同标签')
  }
  return result
}

// Plain JSON only: prevents callbacks, binary handles or accidental fields from
// crossing into the scorer. Concrete strategy labels in content are redacted.
function blindValue(value, labels, depth = 0) {
  if (depth > 16) bad('invalid_output', '策略输出嵌套过深')
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) bad('invalid_output', '策略输出包含非有限数值')
    return value
  }
  if (typeof value === 'string') {
    let text = value
    for (const label of labels) {
      const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const pattern = /^[\x00-\x7f]+$/.test(label)
        ? new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi')
        : new RegExp(escaped, 'g')
      text = text.replace(pattern, '[策略标签已隐藏]')
    }
    return text
  }
  if (Array.isArray(value)) {
    if (value.length > 2048) bad('invalid_output', '策略输出数组过长')
    return value.map(item => blindValue(item, labels, depth + 1))
  }
  if (!isRecord(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    bad('invalid_output', '策略输出必须是纯 JSON 数据')
  }
  const entries = Object.entries(value)
  if (entries.length > 2048) bad('invalid_output', '策略输出字段过多')
  const hidden = new Set(['arm', 'strategy', 'strategyid', 'strategylabel', 'strategy_id', 'strategy_label', 'strategies', 'baseline', 'candidate'])
  const out = {}
  for (const [key, child] of entries) {
    if (/[\x00-\x1f\x7f]/.test(key) || hidden.has(key.toLowerCase())) continue
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    // An untrusted strategy output could hide its label in a property name.
    // Drop such a key instead of handing it to the independent scorer.
    const keyText = blindValue(key, labels, depth + 1)
    if (keyText !== key) continue
    out[keyText] = blindValue(child, labels, depth + 1)
  }
  return out
}

function blindOutput(output, strategies) {
  if (output === undefined) bad('invalid_output', '策略输出缺少 output')
  let text
  try { text = json(output) } catch { bad('invalid_output', '策略输出不可序列化') }
  // JSON.stringify emits `undefined` for an unserializable top-level value.
  // Treat that exactly like an explicit missing output rather than letting a
  // later JSON.parse throw a host-type error after other tests may have run.
  if (text === undefined) bad('invalid_output', '策略输出缺少可序列化内容')
  if (typeof text !== 'string' || Buffer.byteLength(text) > 1024 * 1024) bad('invalid_output', '策略输出过大或为空')
  // Round-trip first so getters/toJSON cannot change the value seen by score.
  let plain
  try { plain = JSON.parse(text) } catch { bad('invalid_output', '策略输出不是有效 JSON') }
  const labels = [strategies.baseline.label, strategies.candidate.label].sort((a, b) => b.length - a.length)
  return deepFreeze(blindValue(plain, labels))
}

function validateScore(value) {
  if (!isRecord(value) || typeof value.score !== 'number' || !Number.isFinite(value.score)
    || value.score < 0 || value.score > 100) bad('score_failed', '独立评分器必须返回 0 到 100 的有效分数')
  if (value.reason !== undefined && (typeof value.reason !== 'string' || value.reason.length > 500)) {
    bad('score_failed', '独立评分理由无效')
  }
  return { score: value.score, reason: (value.reason ?? '').trim() }
}

function scrubReason(reason, strategies) {
  const labels = [strategies.baseline.label, strategies.candidate.label].sort((a, b) => b.length - a.length)
  let text = reason
  for (const label of labels) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = /^[\x00-\x7f]+$/.test(label)
      ? new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi')
      : new RegExp(escaped, 'g')
    text = text.replace(pattern, '[策略标签已隐藏]')
  }
  return text
}

// Trusted-only comparison API. No file, network, environment, provider, GPU or
// model access. The returned report is deeply frozen and safe to JSON stringify.
export async function compareStrategies({
  requests = SYNTHETIC_REQUESTS, budget = COMPARE_BUDGET, strategies, score, seed = 'p6-synthetic-blind-v1',
} = {}) {
  const normalizedBudget = normalizeBudget(budget)
  const { unique, duplicatesRemoved, duplicateIndexes } = normalizeRequests(requests)
  if (typeof seed !== 'string' || !seed.trim() || seed.length > 200) bad('invalid_seed', '盲比种子无效')
  if (typeof score !== 'function') bad('invalid_score', '盲比需要独立评分函数')
  const arms = readStrategies(strategies, normalizedBudget)
  const nonce = randomBytes(24).toString('hex')
  const hidden = []
  for (const request of unique) {
    for (const arm of ['baseline', 'candidate']) {
      hidden.push({ arm, request, blindId: `blind-${sha256(`${nonce}\0${seed}\0${request.id}\0${arm}`).slice(0, 24)}` })
    }
  }
  // Random-looking order derived from the private nonce. Scores run one at a
  // time only after both arms exist, and the scorer sees no peer or arm label.
  hidden.sort((a, b) => a.blindId.localeCompare(b.blindId))

  const produced = new Map()
  for (const request of unique) {
    for (const arm of ['baseline', 'candidate']) {
      let answer
      try {
        answer = await arms[arm].produce({ request: deepFreeze({ ...request }), budget: normalizedBudget })
      } catch {
        produced.set(`${request.id}\0${arm}`, { ok: false, error: 'produce_failed' })
        continue
      }
      if (isRecord(answer) && own(answer, 'budget') && answer.budget !== undefined) {
        const actual = normalizeBudget(answer.budget, true)
        if (json(actual) !== json(normalizedBudget)) bad('budget_mismatch', '策略实际使用的预算不一致，已拒绝盲比')
      }
      if (!isRecord(answer)) {
        produced.set(`${request.id}\0${arm}`, { ok: false, error: 'invalid_output' })
        continue
      }
      if (!own(answer, 'output')) {
        produced.set(`${request.id}\0${arm}`, { ok: false, error: 'missing_output' })
        continue
      }
      try {
        const output = blindOutput(answer.output, arms)
        produced.set(`${request.id}\0${arm}`, { ok: true, output, digest: sha256(json(output)) })
      } catch {
        produced.set(`${request.id}\0${arm}`, { ok: false, error: 'invalid_output' })
      }
    }
  }
  const scores = new Map()
  for (const entry of hidden) {
    const result = produced.get(`${entry.request.id}\0${entry.arm}`)
    if (!result.ok) continue
    let value
    try {
      value = await score(Object.freeze({
        blindId: entry.blindId,
        request: entry.request,
        budget: normalizedBudget,
        output: result.output,
      }))
    } catch (error) {
      if (error instanceof CompareError) throw error
      bad('score_failed', '独立评分器执行失败，未形成可比结论')
    }
    let validated
    try { validated = validateScore(value) } catch (error) { if (error instanceof CompareError) throw error; bad('score_failed', '评分结果无效') }
    const reason = validated.reason.length > 500 ? validated.reason.slice(0, 500) : validated.reason
    scores.set(`${entry.request.id}\0${entry.arm}`, { ...validated, reason: scrubReason(reason, arms) })
  }

  const counts = { improved: 0, regressed: 0, tied: 0, bothFailed: 0 }
  const baselineTrials = [], candidateTrials = [], pairs = []
  for (const request of unique) {
    const base = produced.get(`${request.id}\0baseline`), cand = produced.get(`${request.id}\0candidate`)
    const bs = base.ok ? scores.get(`${request.id}\0baseline`) : null
    const cs = cand.ok ? scores.get(`${request.id}\0candidate`) : null
    let outcome, delta = null
    if (!base.ok && !cand.ok) {
      outcome = 'tied'; delta = 0; counts.tied++; counts.bothFailed++
    } else if (base.ok && !cand.ok) {
      outcome = 'regressed'; counts.regressed++
    } else if (!base.ok && cand.ok) {
      outcome = 'improved'; counts.improved++
    } else {
      delta = Number((cs.score - bs.score).toFixed(9))
      if (delta > 0) { outcome = 'improved'; counts.improved++ }
      else if (delta < 0) { outcome = 'regressed'; counts.regressed++ }
      else { outcome = 'tied'; counts.tied++ }
    }
    const row = (arm, state, scored, label) => ({
      arm, strategyId: label, taskId: request.id, ok: state.ok,
      ...(state.ok ? { score: scored.score, reason: scored.reason, outputDigest: state.digest } : {}),
      ...(!state.ok ? { error: state.error } : {}),
    })
    baselineTrials.push(row('baseline', base, bs, arms.baseline.label))
    candidateTrials.push(row('candidate', cand, cs, arms.candidate.label))
    pairs.push({ taskId: request.id, prompt: request.prompt, outcome, delta, baselineScore: bs?.score ?? null, candidateScore: cs?.score ?? null })
  }

  const fallback = counts.regressed > 0
  const recommend = !fallback && counts.improved > 0
  const status = fallback ? 'fallback' : recommend ? 'recommend-candidate' : 'keep-baseline'
  const decision = {
    status, active: 'baseline', activeLabel: arms.baseline.label,
    candidateRecommended: recommend, reason: fallback ? '至少一项合成任务退步，回退并保留旧策略' : recommend ? '合成盲比无退步且有提升，仅建议受控试用候选策略' : '没有可验证提升，保守保留旧策略',
    requiresUserDecision: recommend,
  }
  const report = {
    kind: 'p6-blind-compare', version: COMPARE_VERSION, synthetic: true, notice: COMPARE_NOTICE,
    seed, budget: normalizedBudget, budgetDigest: sha256(json(normalizedBudget)),
    taskCount: unique.length, duplicatesRemoved, duplicateIndexes,
    strategies: {
      baseline: { id: arms.baseline.label, budget: arms.baseline.declaration },
      candidate: { id: arms.candidate.label, budget: arms.candidate.declaration },
    },
    stats: { ...counts, tasks: unique.length },
    summary: {
      improved: counts.improved, regressed: counts.regressed, tied: counts.tied, bothFailed: counts.bothFailed,
      total: unique.length, duplicatesRemoved, sameBudget: true,
      baselineLabel: arms.baseline.label, candidateLabel: arms.candidate.label,
      baselineScoreSum: baselineTrials.reduce((sum, row) => sum + (row.ok ? row.score : 0), 0),
      candidateScoreSum: candidateTrials.reduce((sum, row) => sum + (row.ok ? row.score : 0), 0),
    },
    decision,
    pairs,
    // Both arms remain available after rollback: the new strategy's evidence is
    // retained even though baseline is the active policy.
    evidence: {
      retainedAfterFallback: fallback, baselineLabel: arms.baseline.label, candidateLabel: arms.candidate.label,
      baseline: baselineTrials, candidate: candidateTrials, pairs,
    },
  }
  return deepFreeze(report)
}

// D uses this read-only snapshot for UI/API. It strips nothing needed for an
// audit table and never carries callbacks because none are stored in report.
export function compareSummary(report) {
  if (!isRecord(report) || report.kind !== 'p6-blind-compare' || report.version !== COMPARE_VERSION) {
    bad('invalid_report', '没有可读取的盲比结果')
  }
  const copy = JSON.parse(json(report))
  return deepFreeze(copy)
}
