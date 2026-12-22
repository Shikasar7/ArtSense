import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

const VERSION = 1
const EXPERIMENT = /^[a-zA-Z0-9_-]{8,60}$/
const QUEUE_ID = /^[a-f0-9]{32}$/
const SHA256 = /^[a-f0-9]{64}$/
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const MAP_KEYS = ['version', 'project', 'experimentId', 'entries']
const ENTRY_KEYS = ['queueId', 'sha256', 'artifactId', 'roundIndex', 'strength', 'queuedAt']
const RECEIPT_KEYS = ['id', 'sha256', 'score', 'hardPass', 'exposure', 'reason']
const EXPOSURES = new Set(['dark', 'balanced', 'bright'])

const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function cleanRoot(root) {
  if (typeof root !== 'string' || !root.trim() || root.length > 4096
    || root.includes('\0') || CONTROL.test(root)) throw Error('P7 待评目录无效')
  try {
    return path.resolve(root)
  } catch {
    throw Error('P7 待评目录无效')
  }
}

function cleanProject(value) {
  if (typeof value !== 'string' || value.length > 200 || value.includes('\0')
    || CONTROL.test(value) || !value.trim()) throw Error('P7 待评项目无效')
  return value
}

function cleanExperiment(value) {
  if (typeof value !== 'string' || !EXPERIMENT.test(value)) throw Error('P7 待评实验编号无效')
  return value
}

function cleanArtifact(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 160
    || CONTROL.test(value) || /[\\/]/.test(value) || value.includes('..')
    || /^[a-z]:/i.test(value) || /^[a-z][a-z0-9+.-]*:/i.test(value)) {
    throw Error('P7 待评产物编号无效')
  }
  return value
}

function cleanEntry(value) {
  if (!record(value) || Object.keys(value).length !== ENTRY_KEYS.length
    || ENTRY_KEYS.some(key => !own(value, key))) throw Error('P7 待评映射项无效')
  if (!QUEUE_ID.test(value.queueId) || !SHA256.test(value.sha256)) {
    throw Error('P7 待评映射标识无效')
  }
  if (!Number.isSafeInteger(value.roundIndex) || value.roundIndex < 0 || value.roundIndex > 1000000) {
    throw Error('P7 待评轮次无效')
  }
  if (typeof value.strength !== 'number' || !Number.isFinite(value.strength)
    || value.strength < -20 || value.strength > 20) throw Error('P7 待评强度无效')
  if (!Number.isSafeInteger(value.queuedAt) || value.queuedAt < 0) throw Error('P7 待评时间无效')
  return {
    queueId: value.queueId,
    sha256: value.sha256,
    artifactId: cleanArtifact(value.artifactId),
    roundIndex: value.roundIndex,
    strength: value.strength === 0 ? 0 : value.strength,
    queuedAt: value.queuedAt,
  }
}

function cleanMap(value, expectedExperiment) {
  if (!record(value) || Object.keys(value).length !== MAP_KEYS.length
    || MAP_KEYS.some(key => !own(value, key)) || value.version !== VERSION
    || !Array.isArray(value.entries) || value.entries.length > 1000) {
    throw Error('P7 待评映射损坏')
  }
  const experimentId = cleanExperiment(value.experimentId)
  if (experimentId !== expectedExperiment) throw Error('P7 待评映射实验不匹配')
  const project = cleanProject(value.project)
  const entries = value.entries.map(cleanEntry)
  const queues = new Set()
  const artifacts = new Set()
  for (const entry of entries) {
    if (queues.has(entry.queueId) || artifacts.has(entry.artifactId)) {
      throw Error('P7 待评映射重复')
    }
    queues.add(entry.queueId)
    artifacts.add(entry.artifactId)
  }
  return { version: VERSION, project, experimentId, entries }
}

function locate(root, experimentId) {
  const directory = path.join(cleanRoot(root), 'p7-reports')
  const file = path.join(directory, `${cleanExperiment(experimentId)}.pending.json`)
  const relative = path.relative(directory, file)
  if (path.isAbsolute(relative) || relative.includes('..') || relative.includes(path.sep)) {
    throw Error('P7 待评映射路径无效')
  }
  return { directory, file }
}

function writeMap(directory, file, value) {
  try {
    fs.mkdirSync(directory, { recursive: true })
    fs.statSync(directory)
  } catch {
    throw Error('P7 待评目录不可用')
  }
  const payload = `${JSON.stringify(value, null, 2)}\n`
  const temp = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  let descriptor
  try {
    descriptor = fs.openSync(temp, 'wx', 0o600)
    fs.writeFileSync(descriptor, payload, 'utf8')
    fs.fsyncSync(descriptor)
    fs.closeSync(descriptor)
    descriptor = undefined
    fs.renameSync(temp, file)
  } catch {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor) } catch {}
    }
    try { fs.unlinkSync(temp) } catch {}
    throw Error('P7 待评映射保存失败')
  }
}

export function loadPending(root, experimentId) {
  const { file } = locate(root, experimentId)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { version: VERSION, project: null, experimentId, entries: [] }
    }
    throw Error('P7 待评映射不可读')
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw Error('P7 待评映射损坏')
  }
  return cleanMap(parsed, experimentId)
}

export function recordPending(root, input) {
  if (!record(input)) throw Error('P7 待评记录无效')
  const allowed = new Set(['project', 'experimentId', ...ENTRY_KEYS])
  const required = ['project', 'experimentId', ...ENTRY_KEYS.filter(key => key !== 'queuedAt')]
  const keys = Object.keys(input)
  if (keys.some(key => !allowed.has(key)) || required.some(key => !own(input, key))) {
    throw Error('P7 待评记录字段无效')
  }
  const project = cleanProject(input.project)
  const experimentId = cleanExperiment(input.experimentId)
  const entry = cleanEntry({
    queueId: input.queueId,
    sha256: input.sha256,
    artifactId: input.artifactId,
    roundIndex: input.roundIndex,
    strength: input.strength,
    queuedAt: input.queuedAt ?? Date.now(),
  })
  const { directory, file } = locate(root, experimentId)
  const map = loadPending(root, experimentId)
  if (map.entries.length && map.project !== project) throw Error('P7 待评项目不匹配')
  if (map.entries.some(item => item.artifactId === entry.artifactId && item.queueId !== entry.queueId)) {
    throw Error('P7 待评产物已映射')
  }
  const existing = map.entries.find(item => item.queueId === entry.queueId)
  if (existing) {
    const stable = ENTRY_KEYS.filter(key => key !== 'queuedAt')
    if (stable.some(key => existing[key] !== entry[key])
      || (input.queuedAt !== undefined && existing.queuedAt !== entry.queuedAt)) {
      throw Error('P7 待评映射冲突')
    }
    return { ...existing }
  }
  map.project = project
  map.entries.push(entry)
  writeMap(directory, file, map)
  return { ...entry }
}

function cleanReceipt(value, entry) {
  if (!record(value) || Object.keys(value).length !== RECEIPT_KEYS.length
    || RECEIPT_KEYS.some(key => !own(value, key))) throw Error('Open Design 回执字段无效')
  if (value.id !== entry.queueId || value.sha256 !== entry.sha256) {
    throw Error('Open Design 回执标识不匹配')
  }
  if (typeof value.score !== 'number' || !Number.isFinite(value.score)
    || value.score < 0 || value.score > 100) throw Error('Open Design 回执 score 无效')
  if (typeof value.hardPass !== 'boolean' || !EXPOSURES.has(value.exposure)) {
    throw Error('Open Design 回执结果无效')
  }
  if (typeof value.reason !== 'string' || !value.reason.trim()
    || [...value.reason].length > 200 || CONTROL.test(value.reason)
    || !/\p{Script=Han}/u.test(value.reason)) {
    throw Error('Open Design 回执 reason 无效')
  }
  return {
    id: value.id,
    sha256: value.sha256,
    score: value.score,
    hardPass: value.hardPass,
    exposure: value.exposure,
    reason: value.reason,
  }
}

export async function reconcilePending({
  state,
  rounds,
  pending,
  existingLateReviews = [],
  readReceipt,
  now = () => new Date().toISOString(),
}) {
  if (!record(state) || !Array.isArray(state.rounds) || !Array.isArray(rounds)
    || !Array.isArray(existingLateReviews) || typeof readReceipt !== 'function'
    || typeof now !== 'function') throw Error('P7 待评对账参数无效')
  const map = record(pending) && Array.isArray(pending.entries) ? pending : null
  if (!map) throw Error('P7 待评映射无效')

  const stateByArtifact = new Map()
  for (const round of state.rounds) {
    if (!record(round)) throw Error('P6 轮次无效')
    const artifactId = cleanArtifact(round.artifactId)
    if (stateByArtifact.has(artifactId)) throw Error('P6 轮次重复')
    stateByArtifact.set(artifactId, round)
  }

  const reported = new Map()
  for (const row of rounds) {
    if (!record(row) || row.provider !== 'Open Design') {
      throw Error('历史本机评分不得进入线上恢复')
    }
    const artifactId = cleanArtifact(row.artifactId)
    const actual = stateByArtifact.get(artifactId)
    if (!actual || typeof actual.score !== 'number'
      || actual.score !== row.score || actual.hardPass !== row.hardPass) {
      throw Error('P7 报告与 P6 账本不一致')
    }
    if (reported.has(artifactId)) throw Error('P7 报告轮次重复')
    reported.set(artifactId, row)
  }
  for (const actual of stateByArtifact.values()) {
    if (typeof actual.score === 'number' && !reported.has(actual.artifactId)) {
      throw Error('P6 已评轮次缺少 P7 报告')
    }
  }

  const oldRecordedAt = new Map()
  for (const item of existingLateReviews) {
    if (record(item) && typeof item.queueId === 'string'
      && typeof item.recordedAt === 'string' && item.recordedAt.length <= 64) {
      oldRecordedAt.set(item.queueId, item.recordedAt)
    }
  }

  const lateReviews = []
  const unresolved = []
  for (const entry of [...map.entries].sort((left, right) =>
    left.roundIndex - right.roundIndex || left.queuedAt - right.queuedAt)) {
    const actual = stateByArtifact.get(entry.artifactId)
    if (!actual) throw Error('P7 待评映射缺少对应 P6 轮次')
    const row = reported.get(entry.artifactId)
    if (row) {
      if (row.visual?.id !== entry.queueId || row.visual?.sha256 !== entry.sha256) {
        throw Error('P7 正常轮次与待评映射不一致')
      }
      continue
    }
    const receipt = await readReceipt(entry)
    if (receipt === null || receipt === undefined) {
      unresolved.push({ ...entry })
      continue
    }
    const visual = cleanReceipt(receipt, entry)
    const recordedAt = oldRecordedAt.get(entry.queueId) ?? now()
    if (typeof recordedAt !== 'string' || !recordedAt || recordedAt.length > 64
      || CONTROL.test(recordedAt)) throw Error('P7 迟到回执时间无效')
    lateReviews.push({
      artifactId: entry.artifactId,
      roundIndex: entry.roundIndex,
      strength: entry.strength,
      queueId: entry.queueId,
      sha256: entry.sha256,
      queuedAt: entry.queuedAt,
      recordedAt,
      provider: 'Open Design',
      visual,
      score: visual.score,
      hardPass: visual.hardPass,
    })
  }
  return { lateReviews, pending: unresolved }
}
