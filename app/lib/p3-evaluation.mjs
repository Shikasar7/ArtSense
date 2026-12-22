// P3-C: fixed synthetic evaluation of personal memory and blind first-round
// selection. Local, deterministic, and independent of real user data.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openMemory } from './memory.mjs'

export const EVALUATION_VERSION = 'p3-c-synthetic-holdout-v1'
export const DEFAULT_SEED = 'p3-c-fixed-seed-v1'
export const SYNTHETIC_NOTICE = '以下为固定合成样例，只验证评估流程与指标口径，不代表真实用户采用率、质量或效率提升。'
export const WORKFLOW_IDS = Object.freeze(['p3c-synthetic-soft', 'p3c-synthetic-warm'])
export const EVALUATION_BUDGET = Object.freeze({
  rounds: 1,
  offersPerTask: 1,
  blindCandidatesPerTask: 2,
  responsesPerTask: 1,
  costUnit: 'synthetic-cost-units',
})

const SOFT = WORKFLOW_IDS[0]
const WARM = WORKFLOW_IDS[1]
const candidates = Object.freeze([SOFT, WARM])

const calibration = [
  {
    id: 'p3c-cal-poster-soft', type: 'poster', project: 'p3c-project-poster', category: 'p3c-category-poster',
    prompt: 'p3c synthetic poster shared calibration motif', candidates,
    preferredWorkflow: SOFT, scope: 'project', verdict: 'adopted', dimensions: { color: 1 },
  },
  {
    id: 'p3c-cal-landscape-warm', type: 'landscape', project: 'p3c-project-landscape', category: 'p3c-category-landscape',
    prompt: 'p3c synthetic landscape shared calibration motif', candidates,
    preferredWorkflow: WARM, scope: 'project', verdict: 'adopted', dimensions: { lighting: 1 },
  },
  {
    id: 'p3c-cal-portrait-warm', type: 'portrait', project: 'p3c-project-portrait-source', category: 'p3c-category-portrait',
    prompt: 'p3c synthetic portrait shared calibration motif', candidates,
    preferredWorkflow: WARM, scope: 'category', verdict: 'adopted', dimensions: { color: 1, lighting: 1 },
  },
  {
    id: 'p3c-cal-still-life-soft', type: 'still-life', project: 'p3c-project-still-life', category: 'p3c-category-still-life',
    prompt: 'p3c synthetic still-life shared calibration motif', candidates,
    preferredWorkflow: SOFT, scope: 'project', verdict: 'adopted', dimensions: { texture: 1 },
  },
]

const holdout = [
  {
    id: 'p3c-holdout-poster-soft', type: 'poster', project: 'p3c-project-poster', category: 'p3c-category-poster',
    prompt: 'p3c synthetic poster shared holdout motif', candidates,
    response: 'prefer', bestWorkflow: SOFT, cost: 2,
  },
  {
    id: 'p3c-holdout-landscape-warm', type: 'landscape', project: 'p3c-project-landscape', category: 'p3c-category-landscape',
    prompt: 'p3c synthetic landscape shared holdout motif', candidates,
    response: 'prefer', bestWorkflow: WARM, cost: 3,
  },
  {
    // Calibration suggested warm through an explicit cross-project category;
    // this independent holdout prefers baseline. It is a deliberate synthetic
    // regression example, not an estimate of real-world regression.
    id: 'p3c-holdout-portrait-soft', type: 'portrait', project: 'p3c-project-portrait-target', category: 'p3c-category-portrait',
    prompt: 'p3c synthetic portrait shared holdout motif', candidates,
    response: 'prefer', bestWorkflow: SOFT, cost: 2,
  },
  {
    id: 'p3c-holdout-still-life-tie', type: 'still-life', project: 'p3c-project-still-life', category: 'p3c-category-still-life',
    prompt: 'p3c synthetic still-life shared holdout tie motif', candidates,
    response: 'tie', bestWorkflow: null, cost: 4,
  },
  {
    id: 'p3c-holdout-still-life-neither', type: 'still-life', project: 'p3c-project-still-life', category: 'p3c-category-still-life',
    prompt: 'p3c synthetic still-life shared holdout neither motif', candidates,
    response: 'neither', bestWorkflow: null, cost: 4,
  },
]

for (const item of [...calibration, ...holdout]) {
  item.candidates = Object.freeze([...item.candidates])
  if (item.dimensions) Object.freeze(item.dimensions)
  Object.freeze(item)
}
export const SYNTHETIC_CALIBRATION = Object.freeze(calibration)
export const SYNTHETIC_HOLDOUT = Object.freeze(holdout)
export const SYNTHETIC_CASES = Object.freeze([...calibration, ...holdout])
export const SYNTHETIC_DATASET = Object.freeze({
  calibration: SYNTHETIC_CALIBRATION,
  holdout: SYNTHETIC_HOLDOUT,
})
export const TYPES = Object.freeze([...new Set(holdout.map(item => item.type))])

export function splitSyntheticCases(cases = SYNTHETIC_CASES) {
  const calibrationRows = cases.filter(item => item.preferredWorkflow !== undefined)
  const holdoutRows = cases.filter(item => item.response !== undefined)
  if (calibrationRows.length + holdoutRows.length !== cases.length) throw Error('合成用例必须明确属于校准或留出')
  return { calibration: calibrationRows, holdout: holdoutRows }
}

function hash(value) {
  let h = 2166136261
  for (const character of String(value)) {
    h ^= character.charCodeAt(0)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function taskKey(item) {
  const key = item?.batchKey || item?.id
  if (typeof key !== 'string' || !key.trim() || key.includes('\0')) throw Error('盲选任务缺少有效标识')
  return key
}

function validateCandidates(item, key) {
  if (!Array.isArray(item.candidates) || item.candidates.length !== 2
    || item.candidates.some(id => typeof id !== 'string' || !id.trim())
    || item.candidates[0] === item.candidates[1]) {
    throw Error(`盲选任务 ${key} 需要两个不同候选`)
  }
}

function validateTasks(cases) {
  if (!Array.isArray(cases) || cases.length === 0) throw Error('盲选批次需要至少一个任务')
  const seen = new Set()
  for (const item of cases) {
    const key = taskKey(item)
    if (seen.has(key)) throw Error('盲选批次出现重复任务，拒绝重复批次')
    seen.add(key)
    validateCandidates(item, key)
    if (typeof item.type !== 'string' || !item.type.trim()) throw Error('盲选任务缺少类型')
    if (typeof item.category !== 'string' || !item.category.trim()) throw Error('合成盲选任务必须有明确类别')
    if (typeof item.prompt !== 'string' || !item.prompt.trim()) throw Error('盲选任务缺少提示词')
  }
  return seen
}

// Hidden left/right mapping is derived from the seed and task. Public batch
// rows expose only shuffled synthetic candidates, never a truth label or
// answer. Workflow ids here are already synthetic fixtures, not user models.
export function blindOrder(item, seed = DEFAULT_SEED) {
  if (typeof seed !== 'string' || !seed.trim()) throw Error('盲选种子必须是非空字符串')
  const key = taskKey(item)
  validateCandidates(item, key)
  const swap = (hash(`${seed}\0${key}`) >>> 7) & 1
  return swap ? Object.freeze([item.candidates[1], item.candidates[0]]) : Object.freeze([item.candidates[0], item.candidates[1]])
}

export function batchSignature(cases) {
  const keys = [...validateTasks(cases)].sort()
  return JSON.stringify(keys)
}

export function makeBlindBatch(cases, { seed = DEFAULT_SEED, usedBatches } = {}) {
  const keys = validateTasks(cases)
  if (typeof seed !== 'string' || !seed.trim()) throw Error('盲选种子必须是非空字符串')
  const signature = JSON.stringify([...keys].sort())
  if (usedBatches !== undefined) {
    if (!usedBatches || typeof usedBatches.has !== 'function' || typeof usedBatches.add !== 'function') {
      throw Error('usedBatches 必须是批次登记集合')
    }
    if (usedBatches.has(signature)) throw Error('相同任务批次已经执行，拒绝重复计入')
  }
  const rows = cases.map(item => {
    const order = blindOrder(item, seed)
    return {
      taskId: taskKey(item), type: item.type, category: item.category, prompt: item.prompt,
      left: { id: order[0] }, right: { id: order[1] },
    }
  })
  usedBatches?.add(signature)
  return { seed, rows, signature }
}

export function unblind(pick, order) {
  if (!Array.isArray(order) || order.length !== 2
    || order.some(id => typeof id !== 'string' || !id.trim()) || order[0] === order[1]) throw Error('解盲需要两个不同候选的次序')
  if (pick === 'tie' || pick === 'neither') return { pick, candidateId: null }
  if (pick !== 'left' && pick !== 'right') throw Error('盲选只能是 left、right、tie 或 neither')
  return { pick, candidateId: order[pick === 'left' ? 0 : 1] }
}

function coreSummary(rows) {
  if (!Array.isArray(rows)) throw Error('指标需要任务结果数组')
  const normalized = rows.map((row, index) => {
    const offered = row.offered === undefined || row.offered === null || row.offered === '' ? null : row.offered
    if (offered !== null && typeof offered !== 'string') throw Error(`第 ${index + 1} 行推荐结果无效`)
    if (row.adopted && offered === null) throw Error('未提供推荐的任务不能计为采用')
    if (row.adopted && (typeof row.cost !== 'number' || !Number.isFinite(row.cost) || row.cost < 0)) {
      throw Error('采用任务缺少有效的合成成本')
    }
    return { ...row, offered }
  })
  const offeredRows = normalized.filter(row => row.offered !== null)
  const adoptedRows = normalized.filter(row => row.adopted === true)
  const totalCost = adoptedRows.reduce((sum, row) => sum + row.cost, 0)
  return {
    tasks: normalized.length,
    offers: offeredRows.length,
    coverage: normalized.length ? offeredRows.length / normalized.length : 0,
    adopted: adoptedRows.length,
    firstRoundAdoptionRate: offeredRows.length ? adoptedRows.length / offeredRows.length : null,
    firstAdoptionCostTotal: totalCost,
    firstAdoptionCostAverage: adoptedRows.length ? totalCost / adoptedRows.length : null,
    notAdopted: normalized.filter(row => row.adopted !== true).map(row => ({
      id: row.id, type: row.type, offered: row.offered, chosen: row.chosen ?? null,
      response: row.response ?? null, reason: row.reason ?? 'not-adopted',
    })),
  }
}

export function summarizeRows(rows) {
  const result = coreSummary(rows)
  const byType = {}
  for (const type of [...new Set(rows.map(row => row.type))]) {
    byType[type] = coreSummary(rows.filter(row => row.type === type))
  }
  return { ...result, byType }
}

function observedOffered(named, candidates) {
  return typeof named === 'string' && candidates.includes(named) ? named : null
}

// Recommendation and blind choice are separate injected functions. Neither
// receives the other's answer. The judge receives public rows only.
export function blindTrial({
  cases = SYNTHETIC_HOLDOUT, seed = DEFAULT_SEED, recommend, respond, usedBatches,
} = {}) {
  if (typeof recommend !== 'function' || typeof respond !== 'function') {
    throw Error('盲比需要分别注入 recommend 与 respond')
  }
  validateTasks(cases)
  for (const item of cases) {
    if (typeof item.cost !== 'number' || !Number.isFinite(item.cost) || item.cost < 0) {
      throw Error(`合成任务 ${taskKey(item)} 缺少有效成本`)
    }
  }
  const batch = makeBlindBatch(cases, { seed })
  if (usedBatches !== undefined) {
    if (!usedBatches || typeof usedBatches.has !== 'function' || typeof usedBatches.add !== 'function') {
      throw Error('usedBatches 必须是批次登记集合')
    }
    if (usedBatches.has(batch.signature)) throw Error('相同任务批次已经执行，拒绝重复计入')
  }
  // Finish the recommendation phase before the blindly choosing phase.
  // The response callback never sees the offered workflow or hidden map.
  const offeredByName = cases.map(item => {
    const raw = recommend({
      id: taskKey(item), type: item.type, project: item.project,
      category: item.category, prompt: item.prompt,
    })
    return observedOffered(typeof raw === 'string' ? raw : raw?.workflow, item.candidates)
  })
  const rows = cases.map((item, index) => {
    const offered = offeredByName[index]
    const pick = respond(batch.rows[index])
    const { candidateId } = unblind(pick, blindOrder(item, seed))
    const adopted = offered !== null && candidateId === offered
    const reason = offered === null ? 'not-offered'
      : adopted ? 'adopted'
        : pick === 'tie' ? 'tie'
          : pick === 'neither' ? 'neither' : 'preferred-other'
    return {
      id: taskKey(item), type: item.type, project: item.project, category: item.category,
      offered, chosen: candidateId, response: pick, adopted,
      cost: adopted ? item.cost : null, reason,
    }
  })
  usedBatches?.add(batch.signature)
  return { seed, rows, summary: summarizeRows(rows) }
}

function validateDataset(dataset) {
  if (!dataset || !Array.isArray(dataset.calibration) || !Array.isArray(dataset.holdout) || !dataset.holdout.length) {
    throw Error('合成评估需要固定校准集与非空留出集')
  }
  const all = [...dataset.calibration, ...dataset.holdout]
  const workflows = [...new Set(all.flatMap(item => item.candidates))].sort()
  if (workflows.length !== WORKFLOW_IDS.length || workflows.some((id, index) => id !== WORKFLOW_IDS[index])) {
    throw Error('合成评估必须使用固定两个候选工作流')
  }
  const seen = new Set()
  for (const item of all) {
    const key = taskKey(item)
    if (seen.has(key)) throw Error('校准集与留出集任务标识必须唯一')
    seen.add(key)
    validateCandidates(item, key)
    if (typeof item.project !== 'string' || !item.project.trim()) throw Error('合成任务缺少项目')
    if (typeof item.category !== 'string' || !item.category.trim()) throw Error('合成任务缺少明确类别')
  }
  for (const item of dataset.calibration) {
    if (!item.candidates.includes(item.preferredWorkflow)) throw Error('校准偏好必须指向候选工作流')
    if (!['adopted', 'rejected', 'kept'].includes(item.verdict ?? 'adopted')) throw Error('校准反馈类型无效')
  }
  for (const item of dataset.holdout) {
    if (!['prefer', 'tie', 'neither'].includes(item.response)) throw Error('留出合成响应的类型无效')
    if (item.response === 'prefer' && !item.candidates.includes(item.bestWorkflow)) {
      throw Error('留出合成偏好必须指向候选工作流')
    }
    if (item.response !== 'prefer' && item.bestWorkflow !== null && item.bestWorkflow !== undefined) {
      throw Error('平局或都不满意不能同时指定偏好候选')
    }
    if (typeof item.cost !== 'number' || !Number.isFinite(item.cost) || item.cost < 0) {
      throw Error('留出任务缺少有效的合成成本')
    }
  }
  return dataset
}

function syntheticCatalog(dataset) {
  const workflows = [...new Set(dataset.holdout.flatMap(item => item.candidates))].sort()
  const entries = workflows.map(id => ({ id, hash: `synthetic-hash-${id}`, ready: true }))
  const recipes = workflows.map((id, index) => ({
    id: `p3c-recipe-${index}`, title: `合成模板 ${index}`, family: '合成', intent: '',
    template_id: id, status: 'active', keywords: [], notes: '', pitfalls: [],
  }))
  return { workflows, entries, recipes }
}

export const calibrationImageId = item => `p3c-cal-image/${taskKey(item)}`
const calibrationHistoryId = item => `p3c-cal-history/${taskKey(item)}`

// Only calibration history is persisted. Holdout prompts and answers never
// reach ingest(), review(), or any other memory write.
export function prepareMemory(root, { dataset = SYNTHETIC_DATASET } = {}) {
  if (typeof root !== 'string' || !root.trim()) throw Error('记忆库目录无效')
  dataset = validateDataset(dataset)
  fs.mkdirSync(root, { recursive: true })
  const memory = openMemory(root)
  const catalog = syntheticCatalog(dataset)
  if (dataset.calibration.length) {
    memory.ingest(dataset.calibration.map(item => ({
      source: 'studio', sourceId: calibrationHistoryId(item), project: item.project,
      imageId: calibrationImageId(item), workflow: item.preferredWorkflow, prompt: item.prompt,
      recipe: 'p3c-synthetic-recipe', digest: `synthetic-calibration-${taskKey(item)}`,
    })))
    for (const item of dataset.calibration) {
      memory.review({
        imageId: calibrationImageId(item), project: item.project,
        scope: item.scope ?? 'project', verdict: item.verdict ?? 'adopted', note: item.prompt,
        category: item.category, dimensions: item.dimensions ?? {},
      })
    }
  }
  return { memory, ...catalog }
}

function recommendWorkflow(memory, catalog, task, { ignoreMemory = false } = {}) {
  return memory.recommend({
    project: task.project, prompt: task.prompt, category: task.category,
    ...(ignoreMemory ? { ignoreMemory: true } : {}),
  }, [], catalog.entries, catalog.recipes)
}

function responderFor(dataset, seed) {
  const byId = new Map(dataset.holdout.map(item => [taskKey(item), item]))
  return row => {
    const item = byId.get(row.taskId)
    if (!item) throw Error('盲选响应收到未知任务')
    if (item.response !== 'prefer') return item.response
    const order = blindOrder(item, seed)
    return order[0] === item.bestWorkflow ? 'left' : 'right'
  }
}

export function compareRegressions(baselineRows, personalizedRows) {
  if (!Array.isArray(baselineRows) || !Array.isArray(personalizedRows)
    || baselineRows.length !== personalizedRows.length) {
    throw Error('按类型回归比较需要相同任务数')
  }
  const personalizedById = new Map(personalizedRows.map(row => [row.id, row]))
  if (personalizedById.size !== personalizedRows.length) throw Error('按类型回归不能包含重复任务')
  for (const row of baselineRows) {
    if (!personalizedById.has(row.id)) throw Error('基线和个人化必须覆盖相同任务')
  }
  const seenBase = new Set()
  for (const row of baselineRows) {
    if (seenBase.has(row.id)) throw Error('按类型回归不能包含重复任务')
    seenBase.add(row.id)
    if (personalizedById.get(row.id).type !== row.type) throw Error('基线和个人化同一任务的类型必须一致')
  }
  const types = [...new Set(baselineRows.map(row => row.type))]
  const byType = {}
  for (const type of types) {
    const baseRows = baselineRows.filter(row => row.type === type)
    const nextRows = baseRows.map(row => personalizedById.get(row.id))
    const base = coreSummary(baseRows)
    const next = coreSummary(nextRows)
    const before = base.firstRoundAdoptionRate ?? 0
    const after = next.firstRoundAdoptionRate ?? 0
    const delta = after - before
    const improved = baseRows.filter(row => !row.adopted && personalizedById.get(row.id).adopted).map(row => row.id)
    const regressed = baseRows.filter(row => row.adopted && !personalizedById.get(row.id).adopted).map(row => row.id)
    byType[type] = {
      tasks: baseRows.length,
      classification: delta > 0 ? 'improved' : delta < 0 ? 'regressed' : 'unchanged',
      baselineOffers: base.offers, personalizedOffers: next.offers,
      baselineAdopted: base.adopted, personalizedAdopted: next.adopted,
      baselineAdoptionRate: base.firstRoundAdoptionRate, personalizedAdoptionRate: next.firstRoundAdoptionRate,
      delta, baselineCoverage: base.coverage, personalizedCoverage: next.coverage,
      baselineFirstAdoptionCostTotal: base.firstAdoptionCostTotal,
      personalizedFirstAdoptionCostTotal: next.firstAdoptionCostTotal,
      changed: { improved, regressed },
    }
  }
  return byType
}

function inspectPersistedMemory(root, dataset) {
  const db = new DatabaseSync(path.join(root, 'studio.sqlite'))
  try {
    const reviews = db.prepare('SELECT imageId, project, scope, verdict, note FROM reviews').all()
    const history = db.prepare('SELECT source, sourceId, project, payload FROM history').all()
    const plans = db.prepare('SELECT payload FROM plans').all()
    const storedReviewImageIds = [...new Set(reviews.map(row => row.imageId))].sort()
    const storedHistorySourceIds = [...new Set(history.map(row => row.sourceId))].sort()
    const expectedReviewImageIds = dataset.calibration.map(calibrationImageId).sort()
    const expectedHistorySourceIds = dataset.calibration.map(calibrationHistoryId).sort()
    const persistedText = JSON.stringify({ reviews, history, plans })
    const forbidden = dataset.holdout.flatMap(item => [taskKey(item), item.prompt])
    const leakedHoldoutMarkers = forbidden.filter(marker => persistedText.includes(marker))
    const calibrationOnlyStored = JSON.stringify(storedReviewImageIds) === JSON.stringify(expectedReviewImageIds)
      && JSON.stringify(storedHistorySourceIds) === JSON.stringify(expectedHistorySourceIds)
      && plans.length === 0 && leakedHoldoutMarkers.length === 0
    return {
      reviewRows: reviews.length, historyRows: history.length, planRows: plans.length,
      storedReviewImageIds, storedHistorySourceIds, expectedReviewImageIds,
      leakedHoldoutMarkers, calibrationOnlyStored,
    }
  } finally {
    db.close()
  }
}

// Each probe uses the real memory API in an isolated temporary workspace.
export function evaluateMemoryBoundaries(root, { dataset = SYNTHETIC_DATASET } = {}) {
  const catalog = syntheticCatalog(dataset)
  const baseline = catalog.workflows[0]
  const alternate = catalog.workflows.find(id => id !== baseline)
  if (!alternate) throw Error('边界验证需要两个候选工作流')
  const folder = path.join(root, 'boundaries')
  fs.mkdirSync(folder, { recursive: true })
  const memory = openMemory(folder)
  const artifacts = {}

  const seedArtifact = ({ key, project, scope, category, prompt }) => {
    const imageId = `p3c-boundary-image/${key}`
    memory.ingest([{
      source: 'studio', sourceId: `p3c-boundary-history/${key}`, project, imageId,
      workflow: alternate, prompt, recipe: 'p3c-boundary-recipe', digest: `synthetic-boundary-${key}`,
    }])
    memory.review({
      imageId, project, scope, verdict: 'adopted', note: prompt,
      category, dimensions: { texture: 1 },
    })
    artifacts[key] = { imageId, project, scope, category, prompt }
  }

  seedArtifact({
    key: 'project', project: 'p3c-boundary-project-a', scope: 'project',
    category: 'p3c-boundary-project-category', prompt: 'amber castle project calibration',
  })
  seedArtifact({
    key: 'category', project: 'p3c-boundary-project-c', scope: 'category',
    category: 'p3c-boundary-category-one', prompt: 'cobalt harbor category calibration',
  })
  seedArtifact({
    key: 'global', project: 'p3c-boundary-project-e', scope: 'global',
    category: 'p3c-boundary-global-category', prompt: 'emerald lantern global calibration',
  })

  const probe = (project, prompt, category) => {
    const result = recommendWorkflow(memory, catalog, { project, prompt, category })
    return { workflow: result.workflow, evidenceCount: result.evidence.length }
  }
  const sameProject = probe('p3c-boundary-project-a', 'amber castle project request', 'p3c-boundary-project-category')
  const unrelatedProject = probe('p3c-boundary-project-b', 'amber castle project request', 'p3c-boundary-project-category')
  const matchingCategory = probe('p3c-boundary-project-d', 'cobalt harbor category request', 'p3c-boundary-category-one')
  const mismatchedCategory = probe('p3c-boundary-project-d', 'cobalt harbor category request', 'p3c-boundary-category-two')
  const unclassified = probe('p3c-boundary-project-d', 'cobalt harbor category request', undefined)
  const globalAcrossProject = probe('p3c-boundary-project-f', 'emerald lantern global request', undefined)
  const ignored = recommendWorkflow(memory, catalog, {
    project: 'p3c-boundary-project-a', prompt: 'amber castle project request', category: 'p3c-boundary-project-category',
  }, { ignoreMemory: true })
  const ignoredProject = { workflow: ignored.workflow, evidenceCount: ignored.evidence.length }

  memory.review({ imageId: artifacts.category.imageId, project: artifacts.category.project, verdict: 'undo' })
  const categoryAfterUndo = probe('p3c-boundary-project-d', 'cobalt harbor category request', 'p3c-boundary-category-one')
  memory.review({ imageId: artifacts.project.imageId, project: artifacts.project.project, verdict: 'undo' })
  const projectAfterUndo = probe('p3c-boundary-project-a', 'amber castle project request', 'p3c-boundary-project-category')
  memory.review({ imageId: artifacts.global.imageId, project: artifacts.global.project, verdict: 'undo' })
  const globalAfterUndo = probe('p3c-boundary-project-f', 'emerald lantern global request', undefined)

  const checks = {
    projectIsolation: sameProject.workflow === alternate && sameProject.evidenceCount > 0
      && unrelatedProject.workflow === baseline && unrelatedProject.evidenceCount === 0,
    explicitCategory: matchingCategory.workflow === alternate && matchingCategory.evidenceCount > 0
      && mismatchedCategory.workflow === baseline && mismatchedCategory.evidenceCount === 0
      && unclassified.workflow === baseline && unclassified.evidenceCount === 0,
    globalCrossProject: globalAcrossProject.workflow === alternate && globalAcrossProject.evidenceCount > 0,
    ignoreMemory: ignoredProject.workflow === baseline && ignoredProject.evidenceCount === 0,
    undo: categoryAfterUndo.workflow === baseline && categoryAfterUndo.evidenceCount === 0
      && projectAfterUndo.workflow === baseline && projectAfterUndo.evidenceCount === 0
      && globalAfterUndo.workflow === baseline && globalAfterUndo.evidenceCount === 0,
  }
  return {
    baselineWorkflow: baseline, alternateWorkflow: alternate,
    sameProject, unrelatedProject, matchingCategory, mismatchedCategory, unclassified,
    globalAcrossProject, ignoredProject, categoryAfterUndo, projectAfterUndo, globalAfterUndo,
    checks, allPassed: Object.values(checks).every(Boolean),
  }
}

export function evaluateSyntheticWorkspace(root, { dataset = SYNTHETIC_DATASET, seed = DEFAULT_SEED } = {}) {
  if (typeof root !== 'string' || !root.trim() || typeof seed !== 'string' || !seed.trim()) throw Error('评估目录或种子无效')
  dataset = validateDataset(dataset)
  if (fs.existsSync(root)) {
    if (!fs.statSync(root).isDirectory() || fs.readdirSync(root).length) {
      throw Error('评估目录必须为新目录或空目录，拒绝重复批次或覆盖已有结果')
    }
  } else {
    fs.mkdirSync(root, { recursive: true })
  }
  const catalog = syntheticCatalog(dataset)
  const respond = responderFor(dataset, seed)

  // Baseline deliberately reads a fresh memory library with no feedback.
  const baselineRoot = path.join(root, 'baseline')
  fs.mkdirSync(baselineRoot, { recursive: true })
  const baselineMemory = openMemory(baselineRoot)
  const baselineTrial = blindTrial({
    cases: dataset.holdout, seed, respond, usedBatches: new Set(),
    recommend: task => recommendWorkflow(baselineMemory, catalog, task).workflow,
  })

  const personalizedRoot = path.join(root, 'personalized')
  const personalizedMemory = prepareMemory(personalizedRoot, { dataset })
  const personalizedTrial = blindTrial({
    cases: dataset.holdout, seed, respond, usedBatches: new Set(),
    recommend: task => recommendWorkflow(personalizedMemory.memory, catalog, task).workflow,
  })

  for (const item of dataset.calibration) {
    personalizedMemory.memory.review({ imageId: calibrationImageId(item), project: item.project, verdict: 'undo' })
  }
  const afterWithdrawTrial = blindTrial({
    cases: dataset.holdout, seed, respond, usedBatches: new Set(),
    recommend: task => recommendWorkflow(personalizedMemory.memory, catalog, task).workflow,
  })

  const resultComparable = (left, right) => left.id === right.id
    && left.offered === right.offered && left.chosen === right.chosen
    && left.adopted === right.adopted && left.reason === right.reason && left.cost === right.cost
  const afterWithdrawMatchesBaseline = baselineTrial.rows.every((row, index) =>
    resultComparable(row, afterWithdrawTrial.rows[index]))
  const persisted = inspectPersistedMemory(personalizedRoot, dataset)
  const boundaries = evaluateMemoryBoundaries(root, { dataset })
  const regressionByType = compareRegressions(baselineTrial.rows, personalizedTrial.rows)

  return {
    version: EVALUATION_VERSION,
    syntheticOnly: true,
    notice: SYNTHETIC_NOTICE,
    budget: EVALUATION_BUDGET,
    dataset: {
      calibrationIds: dataset.calibration.map(taskKey),
      holdoutIds: dataset.holdout.map(taskKey),
      types: [...new Set(dataset.holdout.map(item => item.type))],
      candidateWorkflows: catalog.workflows,
    },
    batch: {
      seed, pairedHoldoutTasks: dataset.holdout.map(taskKey),
      duplicatePolicy: 'rejected-per-arm', reuseAcrossArms: 'paired-same-task-only-not-pooled',
    },
    baseline: baselineTrial,
    personalized: personalizedTrial,
    afterWithdraw: afterWithdrawTrial,
    comparisons: {
      afterWithdrawMatchesBaseline,
      regressionByType,
    },
    boundaries,
    persistence: {
      inspectedDatabase: 'personalized/studio.sqlite',
      reviewRows: persisted.reviewRows,
      historyRows: persisted.historyRows,
      storedReviewImageIds: persisted.storedReviewImageIds,
      storedHistorySourceIds: persisted.storedHistorySourceIds,
      leakedHoldoutMarkers: persisted.leakedHoldoutMarkers,
      calibrationOnlyStored: persisted.calibrationOnlyStored,
    },
  }
}

const percent = value => value === null ? '不适用' : `${(value * 100).toFixed(1)}%`
const costText = value => value === null ? '不适用' : `${value} 合成成本单位`
const statusLabel = Object.freeze({ improved: 'improved（改善）', regressed: 'regressed（退化）', unchanged: 'unchanged（不变）' })
const reasonLabel = Object.freeze({
  adopted: '已采用', 'not-offered': '未提供推荐', 'preferred-other': '盲选更偏好另一候选',
  tie: '平局', neither: '都不满意',
})

function conditionRows(name, trial) {
  const summary = trial.summary
  return `| ${name} | ${summary.offers}/${summary.tasks} | ${percent(summary.coverage)} | ${summary.adopted}/${summary.offers} | ${percent(summary.firstRoundAdoptionRate)} | ${summary.firstAdoptionCostTotal} | ${costText(summary.firstAdoptionCostAverage)} |`
}

export function renderReport(result) {
  if (!result || result.syntheticOnly !== true) throw Error('仅渲染合成评估报告')
  const { baseline, personalized, afterWithdraw, comparisons, boundaries, persistence } = result
  if (!baseline?.summary || !personalized?.summary || !afterWithdraw?.summary || !comparisons || !boundaries || !persistence) {
    throw Error('合成评估结果不完整')
  }
  const lines = [
    '# P3-C 固定留出任务合成评估报告', '',
    `> ${result.notice}`, '',
    `版本：${result.version}；合成成本单位不是货币、耗时或真实资源计量。`, '',
    '## 固定预算与盲比口径', '',
    `- 预算：单轮；每任务一个推荐、一次盲选、两个候选、一次响应；不重复批次，不以多轮重复计入。种子 ${result.batch.seed}。`,
    '- 流程：公开盲选行只包含任务类型、类别、提示词和按种子打乱的左右合成候选，不含最佳答案、成本、评分、推荐项或响应；推荐先独立完成，合成盲选者再返回 left/right/tie/neither，最后由隐藏次序解盲。',
    '- 推荐在盲选前独立产生；只有推荐候选被盲选选中才计为首次采用。平局与都不满意不计采用，未采用项单列，也不计首次采用成本。',
    '- 覆盖率 = 提供推荐的任务数 / 全部任务数；首轮采用率 = 首轮采用数 / 提供推荐的任务数。首次采用成本仅累计已采用任务指定的合成成本。',
    `- 数据集：校准 ${result.dataset.calibrationIds.length} 项，留出 ${result.dataset.holdoutIds.length} 项，类型 ${result.dataset.types.join('、')}。`, '',
    '## 同预算比较', '',
    '| 条件 | 推荐数/任务数 | 覆盖率 | 首轮采用数/推荐数 | 首轮采用率 | 首次采用成本合计 | 首次采用平均成本 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    conditionRows('模板基线（无个人反馈）', baseline),
    conditionRows('个性化（真实 openMemory）', personalized),
    conditionRows('撤回全部校准反馈后', afterWithdraw), '',
    `撤回后推荐与基线逐任务一致：${comparisons.afterWithdrawMatchesBaseline ? '是' : '否'}。`, '',
  ]

  for (const [title, trial] of [['基线未采用单列', baseline], ['个性化未采用单列', personalized], ['撤回后未采用单列', afterWithdraw]]) {
    lines.push(`## ${title}`, '')
    if (!trial.summary.notAdopted.length) lines.push('- 无。')
    for (const row of trial.summary.notAdopted) {
      lines.push(`- ${row.id}（${row.type}）：原因 ${reasonLabel[row.reason] ?? row.reason}；推荐 ${row.offered ?? '无'}；解盲候选 ${row.chosen ?? '无'}；盲选响应 ${row.response ?? '无'}。`)
    }
    lines.push('')
  }

  lines.push(
    '## 按类型回归报告', '',
    '| 类型 | 任务数 | 基线采用数/推荐数 | 个性化采用数/推荐数 | 基线首轮采用率 | 个性化首轮采用率 | 差值 | 分类 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  )
  for (const [type, row] of Object.entries(comparisons.regressionByType)) {
    const delta = `${row.delta >= 0 ? '+' : ''}${(row.delta * 100).toFixed(1)}%`
    lines.push(`| ${type} | ${row.tasks} | ${row.baselineAdopted}/${row.baselineOffers} | ${row.personalizedAdopted}/${row.personalizedOffers} | ${percent(row.baselineAdoptionRate)} | ${percent(row.personalizedAdoptionRate)} | ${delta} | ${statusLabel[row.classification] ?? row.classification} |`)
  }
  lines.push('', '逐任务变化：')
  for (const [type, row] of Object.entries(comparisons.regressionByType)) {
    const improved = row.changed.improved.length ? row.changed.improved.join('、') : '无'
    const regressed = row.changed.regressed.length ? row.changed.regressed.join('、') : '无'
    lines.push(`- ${type}：${statusLabel[row.classification] ?? row.classification}；改善任务 ${improved}；退化任务 ${regressed}。`)
  }

  const checkLabel = { projectIsolation: '无关项目隔离', explicitCategory: '显式同类别跨项目与错类别/未分类隔离', globalCrossProject: '显式全局跨项目', ignoreMemory: '本次忽略历史例外', undo: '撤回立即失效' }
  lines.push('', '## 记忆边界实查（实际 openMemory）', '')
  for (const [key, label] of Object.entries(checkLabel)) lines.push(`- ${label}：${boundaries.checks[key] ? '通过' : '未通过'}`)
  lines.push(
    '',
    '## 留出数据隔离', '',
    `- 只向记忆库写入校准项；持久化检查 ${persistence.calibrationOnlyStored ? '通过' : '未通过'}。`,
    `- 留出标识或完整留出提示词出现在库中：${persistence.leakedHoldoutMarkers.length ? persistence.leakedHoldoutMarkers.join('、') : '无'}。`,
    '- 本报告仅描述上述固定合成样例，不能外推为真实用户首轮采用率、画质、效率或统计显著性结论。', '',
  )
  return lines.join('\n')
}
