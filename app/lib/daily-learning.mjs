import fs from 'node:fs'
import path from 'node:path'

const STATE_FILE = 'studio-daily-state.json'
const EPSILON = 1e-9
const CONTROLLED_GAP = 5

const TOPIC_PATTERNS = Object.freeze({
  portrait: /人像|肖像|写真|头像|半身|人物|模特|portrait|headshot|selfie|\bmodel\b|\bperson\b|\bface\b/giu,
  fashion: /时尚|穿搭|服饰|服装|造型|走秀|fashion|outfit|couture|runway|editorial|garment|dress|coat|style/giu,
  film: /胶片|电影|银幕|叙事感|故事感|film|cinematic|movie|35mm|analog/giu,
  anime: /动漫|二次元|漫画|插画|anime|manga|chibi|cel[\s-]?shad/giu,
  landscape: /风景|风光|山水|自然景观|海景|森林|雪山|草原|沙漠|日出|日落|landscape|scenery|mountain|forest|beach|sunset/giu,
  'still-life': /静物|产品摄影|商品图|美食|食物|still[\s-]?life|product|food/giu,
})

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const normalizeZero = value => Object.is(value, -0) ? 0 : value
const normalizeText = value => typeof value === 'string' ? value.trim().normalize('NFC') : ''
const sameNumber = (left, right) => Math.abs(left - right) <= EPSILON

function finiteStrength(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= -20 && value <= 20
}

function onlyLoraSelection(value) {
  if (!isRecord(value)) return null
  if (value.manual === true || value.locked === true) return null
  const baseId = normalizeText(value.baseId)
  if (!baseId || !Array.isArray(value.loras) || value.loras.length !== 1) return null
  const item = value.loras[0]
  if (!isRecord(item) || item.manual === true || item.locked === true) return null
  const loraId = normalizeText(item.id)
  if (!loraId || loraId === baseId || /^none$/i.test(loraId)) return null
  if (item.enabled === false || !finiteStrength(item.strength)) return null
  return { baseId, loraId, strength: normalizeZero(item.strength) }
}

function sameSelection(left, right) {
  return left.baseId === right.baseId
    && left.loraId === right.loraId
    && sameNumber(left.strength, right.strength)
}

function selectionFromContainer(value) {
  if (!isRecord(value)) return { known: false, selection: null }
  if (value.modelSelectionPresent === false) {
    if (own(value, 'modelSelection') && value.modelSelection !== undefined && value.modelSelection !== null) {
      return { known: true, selection: null }
    }
    return { known: true, selection: null }
  }
  if (value.modelSelectionPresent === true) {
    return { known: true, selection: onlyLoraSelection(value.modelSelection) }
  }
  if (!own(value, 'modelSelection')) return { known: false, selection: null }
  if (value.modelSelection === undefined || value.modelSelection === null) {
    return { known: true, selection: null }
  }
  return { known: true, selection: onlyLoraSelection(value.modelSelection) }
}

function readDailyState(root) {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0')) return null
  try {
    const value = JSON.parse(fs.readFileSync(path.join(path.resolve(root), STATE_FILE), 'utf8'))
    if (!isRecord(value) || value.version !== 1 || !isRecord(value.tasks)) return null
    return value
  } catch {
    return null
  }
}

function jobList(value) {
  if (Array.isArray(value)) return value
  if (isRecord(value) && Array.isArray(value.jobs)) return value.jobs
  return []
}

function indexJobs(value) {
  const byId = new Map()
  const duplicates = new Set()
  for (const job of jobList(value)) {
    if (!isRecord(job) || typeof job.id !== 'string' || !job.id) continue
    if (byId.has(job.id)) duplicates.add(job.id)
    else byId.set(job.id, job)
  }
  for (const id of duplicates) byId.delete(id)
  return { byId, duplicates }
}

function imageIdOf(image) {
  if (!isRecord(image)) return ''
  const value = image.image_id ?? image.imageId ?? image.id
  return typeof value === 'string' ? value : ''
}

function topicScores(text) {
  const scores = new Map()
  for (const [topic, pattern] of Object.entries(TOPIC_PATTERNS)) {
    pattern.lastIndex = 0
    let count = 0
    while (pattern.exec(text) !== null && count < 8) count++
    if (count > 0) scores.set(topic, count)
  }
  return scores
}

function conflictsWithTopic(text, topic) {
  if (typeof text !== 'string' || !text.trim() || !own(TOPIC_PATTERNS, topic)) return false
  const scores = topicScores(text)
  if ((scores.get(topic) ?? 0) > 0) return false
  for (const [candidate, count] of scores) {
    if (candidate !== topic && count > 0) return true
  }
  return false
}

function jobIsComplete(job) {
  if (job.error !== undefined && job.error !== null && job.error !== false && job.error !== '') return false
  if (job.uncertain === true) return false
  if (own(job, 'end') && (!Number.isFinite(job.end) || job.end <= 0)) return false
  if (typeof job.status === 'string' && /^(?:pending|queued|running|failed|error|stopped|cancelled)$/i.test(job.status)) {
    return false
  }
  return true
}

function roundSelection(task, round, job, firstRound) {
  const sources = []
  const jobSource = selectionFromContainer(job)
  if (jobSource.known) sources.push(jobSource)
  const roundSource = isRecord(round.generationSpec)
    ? selectionFromContainer(round.generationSpec)
    : { known: false, selection: null }
  if (roundSource.known) sources.push(roundSource)
  if (firstRound && isRecord(task.planSnapshot)) {
    const planSource = selectionFromContainer(task.planSnapshot)
    if (planSource.known) sources.push(planSource)
  }
  if (!sources.length || sources.some(source => !source.selection)) return null
  const selection = sources[0].selection
  if (sources.some(source => !sameSelection(selection, source.selection))) return null
  return selection
}

function parameterChangeMatches(round, selection) {
  if (!isRecord(round.parameterChange)) return true
  const change = round.parameterChange
  if (change.parameter !== 'lora_strength') return true
  if (Number.isFinite(change.to) && !sameNumber(change.to, selection.strength)) return false
  if (Number.isSafeInteger(change.index) && change.index !== 0) return false
  const target = typeof change.target === 'string' ? /^lora\[(\d+)\]\.strength$/.exec(change.target) : null
  return !target || Number(target[1]) === 0
}

function controlledChangeMatches(round, selection) {
  if (round.parameterChange === undefined || round.parameterChange === null) return true
  if (!isRecord(round.parameterChange)) return false
  const change = round.parameterChange
  if (change.parameter !== 'lora_strength') return false
  if (Number.isFinite(change.to) && !sameNumber(change.to, selection.strength)) return false
  if (Number.isSafeInteger(change.index) && change.index !== 0) return false
  if (change.target === undefined) return true
  const target = typeof change.target === 'string' ? /^lora\[(\d+)\]\.strength$/.exec(change.target) : null
  return !!target && Number(target[1]) === 0
}

function roundEvidence(value, task, job, firstRound, target, wanted, taskId) {
  if (!isRecord(value)) return null
  const score = value.score
  const hardPass = value.hardPass
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) return null
  if (typeof hardPass !== 'boolean') return null
  if (!jobIsComplete(job)) return null

  const jobProject = normalizeText(job.project ?? job.projectId ?? 'studio')
  const jobWorkflow = normalizeText(job.template ?? job.workflow ?? job.workflowId)
  const jobHash = normalizeText(job.workflowHash ?? job.hash)
  if (jobProject !== wanted.project || jobWorkflow !== wanted.workflow || jobHash !== wanted.hash) return null
  if (typeof job.topic === 'string' && normalizeText(job.topic) !== wanted.topic) return null
  if (typeof task.planId === 'string' && task.planId
    && typeof job.decision?.planId === 'string' && job.decision.planId !== task.planId) return null

  const jobPrompt = typeof job.prompt === 'string' && job.prompt.trim()
    ? job.prompt
    : typeof value.request?.prompt === 'string' && value.request.prompt.trim()
      ? value.request.prompt
      : typeof task.planSnapshot?.prompt === 'string' ? task.planSnapshot.prompt : ''
  if (conflictsWithTopic(jobPrompt, wanted.topic)) return null

  if (!Array.isArray(job.images) || job.images.length !== 1) return null
  const imageId = normalizeText(value.imageId)
  if (!imageId) return null
  const image = job.images[0]
  if (!isRecord(image) || imageIdOf(image) !== imageId) return null

  const roundSeed = Number.isSafeInteger(value.seed) ? value.seed : null
  const imageSeed = Number.isSafeInteger(image.seed) ? image.seed : null
  const jobSeed = Number.isSafeInteger(job.seed) ? job.seed : null
  const specSeed = Number.isSafeInteger(value.generationSpec?.seed) ? value.generationSpec.seed : null
  if (roundSeed !== null && imageSeed !== null && roundSeed !== imageSeed) return null
  if (roundSeed !== null && jobSeed !== null && roundSeed !== jobSeed) return null
  if (roundSeed !== null && specSeed !== null && roundSeed !== specSeed) return null
  if (imageSeed !== null && specSeed !== null && imageSeed !== specSeed) return null
  if (imageSeed !== null && jobSeed !== null && imageSeed !== jobSeed && (job.count ?? 1) === 1) return null

  const selection = roundSelection(task, value, job, firstRound)
  if (!selection) return null
  if (selection.baseId !== target.baseId || selection.loraId !== target.loraId) return null
  if (!parameterChangeMatches(value, selection)) return null
  const seed = roundSeed ?? imageSeed ?? specSeed ?? jobSeed
  const promptTexts = [
    jobPrompt,
    typeof value.request?.prompt === 'string' ? value.request.prompt : '',
    typeof task.planSnapshot?.prompt === 'string' ? task.planSnapshot.prompt : '',
  ]
    .map(text => normalizeText(text).replace(/\s+/g, ' '))
    .filter(Boolean)
  return {
    strength: selection.strength,
    score,
    hardPass,
    taskId,
    imageId,
    seed,
    prompt: normalizeText(jobPrompt).replace(/\s+/g, ' '),
    prompts: [...new Set(promptTexts)],
    controlledChange: controlledChangeMatches(value, selection),
  }
}

function mean(values) {
  return values.reduce((total, value) => total + value, 0) / values.length
}

function summarize(rows) {
  const groups = new Map()
  for (const row of rows) {
    const key = row.strength.toFixed(9)
    let group = groups.get(key)
    if (!group) {
      group = { strength: row.strength, rows: [] }
      groups.set(key, group)
    }
    group.rows.push(row)
  }
  const output = []
  for (const group of groups.values()) {
    const pass = group.rows.filter(row => row.hardPass === true)
    const fail = group.rows.filter(row => row.hardPass === false)
    const passScores = pass.map(row => row.score)
    const allScores = group.rows.map(row => row.score)
    const meanPass = passScores.length ? mean(passScores) : 0
    const meanAll = mean(allScores)
    const failRate = fail.length / group.rows.length
    output.push({
      strength: group.strength,
      rows: group.rows,
      passCount: pass.length,
      failCount: fail.length,
      meanPass,
      meanAll,
      failRate,
      worstPass: passScores.length ? Math.min(...passScores) : -1,
      quality: meanPass * 0.75 + meanAll * 0.25 - failRate * 10,
    })
  }
  return output
}

function chooseGroup(groups, currentStrength) {
  const candidates = groups.filter(group => group.passCount > 0)
  if (!candidates.length) return null
  candidates.sort((left, right) => {
    const quality = right.quality - left.quality
    if (Math.abs(quality) > EPSILON) return quality
    const leftCurrent = sameNumber(left.strength, currentStrength)
    const rightCurrent = sameNumber(right.strength, currentStrength)
    if (leftCurrent !== rightCurrent) return leftCurrent ? -1 : 1
    if (right.passCount !== left.passCount) return right.passCount - left.passCount
    if (right.worstPass !== left.worstPass) return right.worstPass - left.worstPass
    const distance = Math.abs(left.strength - currentStrength) - Math.abs(right.strength - currentStrength)
    if (Math.abs(distance) > EPSILON) return distance
    return left.strength - right.strength
  })
  return candidates[0]
}

function formatNumber(value) {
  const normalized = normalizeZero(Math.round((value + Number.EPSILON) * 1e6) / 1e6)
  return normalized.toFixed(6).replace(/\.?0+$/, '')
}

function buildAvoid(rows, groups, chosen) {
  const values = new Map()
  for (const group of groups) {
    if (group === chosen) continue
    const allFailed = group.passCount === 0
    const lowAbsolute = group.meanAll < 60
    const lowRelative = group.meanAll <= chosen.meanAll - 20 && group.meanAll < 80
    const unstable = group.failRate >= 0.5 && group.meanAll < 80
    if (allFailed || lowAbsolute || lowRelative || unstable) {
      values.set(group.strength.toFixed(9), group.strength)
    }
  }

  // 同任务、同种子、同提示词且只改这一个 LoRA 权重的对照：落后至少 5 分视为明显败者。
  const contexts = new Map()
  for (const row of rows) {
    if (!row.controlledChange || !Number.isSafeInteger(row.seed) || !row.prompt) continue
    const key = `${row.taskId}\0${row.seed}\0${row.prompt}`
    let list = contexts.get(key)
    if (!list) {
      list = []
      contexts.set(key, list)
    }
    list.push(row)
  }
  const losses = new Map()
  for (const list of contexts.values()) {
    if (list.length < 2) continue
    for (let left = 0; left < list.length; left++) {
      for (let right = left + 1; right < list.length; right++) {
        const first = list[left]
        const second = list[right]
        if (sameNumber(first.strength, second.strength)) continue
        const gap = first.score - second.score
        if (Math.abs(gap) + EPSILON < CONTROLLED_GAP) continue
        const winner = gap > 0 ? first : second
        const loser = gap > 0 ? second : first
        if (sameNumber(loser.strength, chosen.strength)) continue
        const previous = losses.get(loser)
        if (!previous || winner.score > previous.winnerScore) {
          losses.set(loser, { winnerScore: winner.score })
        }
      }
    }
  }
  const controlled = new Map()
  for (const [row, info] of losses) {
    // 该权重若另有非败绩的通过样本，视为冲突，不进入本次避开列表；不做永久封禁。
    const conflict = rows.some(other => other !== row
      && !losses.has(other)
      && sameNumber(other.strength, row.strength)
      && other.hardPass === true
      && other.score >= Math.min(80, info.winnerScore))
    if (conflict) continue
    controlled.set(row.strength.toFixed(9), row.strength)
    values.set(row.strength.toFixed(9), row.strength)
  }
  return {
    avoid: [...values.values()].sort((left, right) => left - right),
    controlled: [...controlled.values()].sort((left, right) => left - right),
  }
}

function normalizeLearningRequest(input = {}) {
  if (!isRecord(input)) return null
  const {
    root,
    jobs,
    projectId,
    workflowId,
    workflowHash,
    topic,
    prompt,
    modelSelection,
    ignoreMemory,
  } = input
  if (ignoreMemory === true) return null
  if (input.manual === true || input.manualSelection === true || input.locked === true || input.conflict === true) return null
  if (input.personalFeedback === true || input.hasPersonalFeedback === true) return null
  if (Array.isArray(input.personalFeedback) && input.personalFeedback.length > 0) return null

  const target = onlyLoraSelection(modelSelection)
  if (!target) return null
  const wanted = {
    project: normalizeText(projectId),
    workflow: normalizeText(workflowId),
    hash: normalizeText(workflowHash),
    topic: normalizeText(topic),
  }
  if (!wanted.project || !wanted.workflow || !wanted.hash || !wanted.topic) return null
  if (typeof prompt !== 'string' || !prompt.trim()) return null
  if (conflictsWithTopic(prompt, wanted.topic)) return null
  return { root, jobs, target, wanted }
}

function collectEvidenceRows({ root, jobs, target, wanted }) {
  const state = readDailyState(root)
  if (!state) return []
  const { byId: jobById, duplicates: duplicateJobs } = indexJobs(jobs)
  if (!jobById.size) return []

  const rows = []
  const seen = new Set()
  for (const [stateKey, task] of Object.entries(state.tasks)) {
    if (!isRecord(task)) continue
    const snapshot = isRecord(task.planSnapshot) ? task.planSnapshot : null
    const taskProject = normalizeText(task.projectId ?? task.project ?? snapshot?.projectId)
    const taskWorkflow = normalizeText(task.workflowId ?? task.workflow ?? task.template ?? snapshot?.workflowId)
    const taskTopic = normalizeText(task.topic ?? snapshot?.topic)
    const taskHash = normalizeText(snapshot?.hash ?? snapshot?.workflowHash ?? task.workflowHash ?? task.hash)
    if (taskProject !== wanted.project || taskWorkflow !== wanted.workflow
      || taskTopic !== wanted.topic || taskHash !== wanted.hash) continue
    if (snapshot && typeof snapshot.projectId === 'string' && normalizeText(snapshot.projectId) !== wanted.project) continue
    if (snapshot && typeof snapshot.workflowId === 'string' && normalizeText(snapshot.workflowId) !== wanted.workflow) continue
    if (!Array.isArray(task.rounds)) continue
    const taskId = normalizeText(task.taskId) || normalizeText(stateKey)
    if (!taskId) continue

    for (let position = 0; position < task.rounds.length; position++) {
      const round = task.rounds[position]
      if (!isRecord(round) || typeof round.jobId !== 'string' || !round.jobId) continue
      if (duplicateJobs.has(round.jobId)) continue
      const job = jobById.get(round.jobId)
      if (!job) continue
      const evidence = roundEvidence(round, task, job, position === 0, target, wanted, taskId)
      if (!evidence) continue
      const imageId = normalizeText(round.imageId)
      const key = `${round.jobId}\0${imageId}`
      if (seen.has(key)) continue
      seen.add(key)
      rows.push(evidence)
    }
  }
  return rows
}

export function collectDailyEvidence(input = {}) {
  const request = normalizeLearningRequest(input)
  if (!request) return null
  return {
    target: request.target,
    wanted: request.wanted,
    rows: collectEvidenceRows(request),
  }
}

export function listDailyEvidenceProjects(root) {
  const state = readDailyState(root)
  if (!state) return []
  const projects = new Set()
  for (const task of Object.values(state.tasks)) {
    if (!isRecord(task)) continue
    const snapshot = isRecord(task.planSnapshot) ? task.planSnapshot : null
    const project = normalizeText(task.projectId ?? task.project ?? snapshot?.projectId)
    if (project) projects.add(project)
  }
  return [...projects].sort()
}

export function learnDaily(input = {}) {
  const request = normalizeLearningRequest(input)
  if (!request) return null
  const rows = collectEvidenceRows(request)
  if (!rows.length) return null
  const { target } = request

  const groups = summarize(rows)
  const chosen = chooseGroup(groups, target.strength)
  if (!chosen) return null
  const { avoid, controlled } = buildAvoid(rows, groups, chosen)
  const history = rows
    .map(({ strength, score, hardPass }) => ({ strength, score, hardPass }))
    .sort((left, right) => left.strength - right.strength
      || Number(right.hardPass) - Number(left.hardPass)
      || right.score - left.score)

  const parts = [
    `已核验 ${rows.length} 条同项目同工作流同题材历史记录`,
    `建议权重 ${formatNumber(chosen.strength)}（通过样本均分 ${formatNumber(Math.round(chosen.meanPass * 10) / 10)}）`,
  ]
  if (avoid.length) parts.push(`避开低分或未通过权重 ${avoid.map(formatNumber).join('、')}`)
  if (controlled.length) {
    parts.push(`同任务同种子同提示词对照中落后至少 ${CONTROLLED_GAP} 分的权重 ${controlled.map(formatNumber).join('、')} 仅对本次同题材建议避开`)
  }
  return {
    strength: chosen.strength,
    avoid,
    samples: rows.length,
    reason: `${parts.join('，')}。`,
    history,
  }
}
