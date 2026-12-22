// Pure personal-preference rules used by the P3-A memory store. No I/O.

export const PREFERENCE_DIMENSIONS = Object.freeze([
  'texture', 'lighting', 'color', 'composition', 'face', 'style', 'clothing', 'fidelity',
])

const DIMENSION_SET = new Set(PREFERENCE_DIMENSIONS)
const LAYER_LABEL = Object.freeze({ project: '项目', category: '类别', global: '全局' })
const DIMENSION_WEIGHT = 0.25

export function normalizeCategory(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw Error('类别必须是不超过 48 字的字符串')
  const category = value.trim().normalize('NFC')
  if (category.length > 48 || category.includes('\0')) throw Error('类别必须是不超过 48 字的字符串')
  return category
}

export function normalizeDimensions(value) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw Error('反馈维度必须是对象')
  for (const key of Object.keys(value)) {
    if (!DIMENSION_SET.has(key)) throw Error('不支持的反馈维度：' + key.slice(0, 32))
    if (value[key] !== 1 && value[key] !== -1) throw Error('反馈维度只能是喜欢 1、不喜欢 -1 或未评价')
  }
  const result = {}
  for (const key of PREFERENCE_DIMENSIONS) if (Object.hasOwn(value, key)) result[key] = value[key]
  return result
}

export function parseStoredDimensions(text) {
  try {
    return normalizeDimensions(JSON.parse(text || '{}'))
  } catch {
    return {}
  }
}

export function preferenceTokens(value) {
  const list = String(value || '').normalize('NFKC').toLowerCase().match(/[a-z0-9_]+|[\p{Script=Han}]+/gu) || []
  return new Set(list.flatMap(word => /^[a-z0-9_]/.test(word)
    ? [word]
    : Array.from(word.slice(1), (_, index) => word.slice(index, index + 2))))
}

// Relevance is lexical overlap with the request and the originating task.
// A matching explicit category is a strong user-provided link, not an
// inference from prompt words or model output.
export function feedbackRelevance(query, prompt, note, { category = '', requestedCategory = '', scope = 'project' } = {}) {
  const queryTokens = preferenceTokens(query)
  const promptTokens = preferenceTokens(prompt)
  const sourceTokens = new Set([...promptTokens, ...preferenceTokens(note)])
  let overlap = 0
  let promptOverlap = 0
  let shared = []
  for (const token of queryTokens) {
    if (sourceTokens.has(token)) { overlap += 1; shared.push(token) }
    if (promptTokens.has(token)) promptOverlap += 1
  }
  const weight = token => /^[a-z0-9_]$/.test(token) ? 1 : Math.max(1, Math.min(3, (token.length - 1) * 0.5))
  const total = [...queryTokens].reduce((sum, token) => sum + weight(token), 0)
  const matched = shared.reduce((sum, token) => sum + weight(token), 0)
  const textRelevance = total ? matched / total : 0
  const sameCategory = scope === 'category' && !!requestedCategory && category === requestedCategory
  const categoryLink = sameCategory
  // One incidental word in a critique is not a strong link. Preserve the
  // P1/P2 guard unless the original task itself overlaps the query or the
  // user explicitly supplied the linking category.
  if (!categoryLink && !sameCategory && overlap === 1 && queryTokens.size > 1 && !promptOverlap && shared[0].length <= 2) return 0
  if (!textRelevance && !categoryLink && !sameCategory) return 0
  return Math.round(Math.min(1, Math.max(textRelevance, sameCategory ? 0.75 : 0)) * 1e6) / 1e6
}

function noisyOr(values) {
  let miss = 1
  for (const value of values) miss *= 1 - value
  return 1 - miss
}

// The internal store supplies a taskKey for jobs, batches and external
// reviews. The recommended evidence projection removes it; normalized items
// can still be scored by the same stable source + image identity.
export function preferenceTaskKey(hit) {
  return hit?.taskKey || `${hit?.source ?? 'studio'}\0${hit?.imageId ?? ''}`
}

function polarityFor(hits) {
  const byTask = new Map()
  for (const hit of hits) {
    if (hit.verdict !== 'adopted' && hit.verdict !== 'rejected') continue
    const q = Math.max(0, Math.min(1, hit.relevance)) ** 2
    if (!q) continue
    const key = preferenceTaskKey(hit)
    const group = byTask.get(key) || { adopted: 0, rejected: 0 }
    group[hit.verdict] = Math.max(group[hit.verdict], q)
    byTask.set(key, group)
  }
  return {
    adopted: noisyOr([...byTask.values()].map(group => group.adopted)),
    rejected: noisyOr([...byTask.values()].map(group => group.rejected)),
  }
}

function layerPolarity(hits, taskKeys) {
  const polarities = new Map()
  for (const taskKey of taskKeys) {
    polarities.set(taskKey, polarityFor(hits.filter(hit => preferenceTaskKey(hit) === taskKey)))
  }
  return {
    adopted: noisyOr([...polarities.values()].map(item => item.adopted)),
    rejected: noisyOr([...polarities.values()].map(item => item.rejected)),
  }
}

function layerTaste(hits, taskKeys) {
  const dimensions = {}
  let sum = 0
  let used = 0
  for (const dimension of PREFERENCE_DIMENSIONS) {
    const like = new Map()
    const dislike = new Map()
    for (const hit of hits) {
      const value = hit.dimensions[dimension]
      if (value !== 1 && value !== -1) continue
      const q = Math.max(0, Math.min(1, hit.relevance)) ** 2
      if (!q) continue
      const target = value === 1 ? like : dislike
      const key = preferenceTaskKey(hit)
      target.set(key, Math.max(target.get(key) || 0, q))
    }
    if (!like.size && !dislike.size) continue
    const l = noisyOr([...like.values()])
    const d = noisyOr([...dislike.values()])
    const conflict = l > 0 && d > 0
    const net = conflict ? 0 : l - d
    dimensions[dimension] = { like: l, dislike: d, conflict, net }
    sum += net
    used += 1
  }
  return { dimensions, taste: used ? sum / used : 0 }
}

export function scorePreferences(hits, workflows) {
  const summary = new Map()
  const taskKeys = [...new Set(hits.map(preferenceTaskKey))]
  for (const workflow of workflows) {
    let selected = null
    for (const layer of ['project', 'category', 'global']) {
      const layerHits = hits.filter(hit => hit.workflow === workflow && hit.scope === layer)
      if (!layerHits.length) continue
      const polarity = layerPolarity(layerHits, taskKeys)
      const { taste, dimensions: layerDimensions } = layerTaste(layerHits, taskKeys)
      if (polarity.adopted > 0 || polarity.rejected > 0 || taste !== 0) {
        selected = {
          layer, ...polarity, taste, dimensions: layerDimensions,
          boost: polarity.adopted - polarity.rejected,
          preference: (polarity.adopted - polarity.rejected) + DIMENSION_WEIGHT * taste,
        }
        break
      }
    }
    summary.set(workflow, selected || { layer: null, adopted: 0, rejected: 0, taste: 0, boost: 0, preference: 0, dimensions: {} })
  }

  const dimensions = []
  for (const dimension of PREFERENCE_DIMENSIONS) {
    const layers = {}
    for (const layer of ['project', 'category', 'global']) {
      const value = layerTaste(hits.filter(hit => hit.scope === layer), taskKeys).dimensions[dimension]
      if (value) layers[layer] = value
    }
    let chosenLayer = null
    for (const layer of ['project', 'category', 'global']) {
      if (layers[layer]) { chosenLayer = layer; break }
    }
    if (!chosenLayer) continue
    const winner = layers[chosenLayer]
    const decided = layers.project || layers.category || layers.global
    const preference = decided.conflict ? 'conflict' : decided.net > 0 ? 'like' : 'dislike'
    const overridden = Object.entries(layers).filter(([layer]) => layer !== chosenLayer)
    dimensions.push({ dimension, layer: chosenLayer, preference, layers, overridden })
  }
  return { summary, dimensions }
}

function dimensionReason(entry) {
  const layers = Array.isArray(entry.overridden) ? entry.overridden : []
  const labels = layers.map(([layer, value]) => {
    const sign = value.conflict ? '喜欢与不喜欢并存'
      : value.net > 0 ? '喜欢' : '不喜欢'
    return `${LAYER_LABEL[layer]}层${sign}`
  })
  const winner = entry.preference === 'like' ? '偏好喜欢'
    : entry.preference === 'dislike' ? '偏好不喜欢' : '同层出现相反记录，暂不偏向'
  return `${entry.dimension}：${LAYER_LABEL[entry.layer]}偏好${winner}`
    + (labels.length ? `，依据项目优先于类别和全局的规则保留较高层，较低层仍有${labels.join('、')}` : '')
}

export function explainPreferences(hits, workflows, chosen, evidence) {
  const scored = scorePreferences(hits, workflows)
  const parts = []
  if (!evidence.length) {
    parts.push('没有召回与本次需求强相关的个人反馈，按模板基线排序。')
    return { ...scored, text: parts.join('') }
  }
  const positive = evidence.filter(hit => hit.verdict === 'adopted').length
  const negative = evidence.filter(hit => hit.verdict === 'rejected').length
  const kept = evidence.filter(hit => hit.verdict === 'kept').length
  const chosenScore = scored.summary.get(chosen)
  parts.push(`召回 ${evidence.length} 条相关个人反馈（采用 ${positive}、拒绝 ${negative}、保留 ${kept}），相关度与独立任务去重后的偏好共同参与排序。`)
  if (chosenScore?.layer) {
    const direction = chosenScore.preference > 0 ? '支持' : chosenScore.preference < 0 ? '不支持' : '正反相抵'
    parts.push(`${LAYER_LABEL[chosenScore.layer]}层反馈${direction}所选工作流「${chosen}」，净偏好 ${chosenScore.preference.toFixed(3)}（整体结论 ${chosenScore.boost.toFixed(3)}，维度偏好 ${chosenScore.taste.toFixed(3)}）。`)
  }
  if (negative) parts.push('其中包含反例，已在证据和排序中保留，不把反例当正例或据此改变模型实测权重。')
  if (chosenScore?.dimensions && Object.keys(chosenScore.dimensions).length) {
    const labels = Object.entries(chosenScore.dimensions).map(([dimension, value]) => (
      `${dimension} ${value.like > value.dislike ? '喜欢' : value.dislike > value.like ? '不喜欢' : '同层冲突'}`
    ))
    parts.push('所选工作流关联的维度：' + labels.join('、') + '。')
  }
  const dimensions = [...scored.dimensions]
    .sort((left, right) => {
      const chosenHits = hits.filter(hit => hit.workflow === chosen)
      const uses = entry => chosenHits.some(hit => hit.dimensions[entry.dimension] !== undefined) ? 1 : 0
      return uses(right) - uses(left) || PREFERENCE_DIMENSIONS.indexOf(left.dimension) - PREFERENCE_DIMENSIONS.indexOf(right.dimension)
    })
    .slice(0, 4)
  if (dimensions.length) parts.push('维度反馈：' + dimensions.map(dimensionReason).join('；') + '。')
  return { ...scored, text: parts.join('') }
}

export function preferenceBoost(score) {
  const value = Number.isFinite(score?.preference) ? score.preference : 0
  return Math.max(-6, Math.min(6, value * 6))
}
