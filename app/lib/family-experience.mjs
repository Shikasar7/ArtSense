// Family/model selection from verified local feedback. Pure and deterministic.
// It consumes already-sanitized model profiles and template views; no I/O,
// upload, model probing or prompt history is read here.

import {
  FAMILY_NAMES,
  DEFAULT_WORKFLOW_IDS,
  familyWorkflowFamily,
  familyPolicy,
  familyTemplateCandidates,
  isAcceleratorModel,
  isMossNativeTurboBase,
  isNativeTurboBase,
  templateFixedAccelerators,
} from './family-plan.mjs'
import {
  coldStartLoras,
  crossSceneRecallWeight,
  normalizeAccelIntent,
  templateAcceleration,
} from './b3-plan.mjs'
import { findBaseNode, hasInstalledAccelerator, modelRoleOfName, rankBaseNames } from './b2-lora-adapt.mjs'

const POSITIVE = new Set(['adopted', 'kept', 'positive', 'recommended', 'recommend', 'works', 'good', 'prefer', 'preferred', 'useful', '有效', '推荐', '正例', '好评'])
const NEGATIVE = new Set(['rejected', 'reject', 'negative', 'avoid', 'fails', 'fail', 'bad', 'counterexample', 'veto', '反例', '负例', '避免', '无效', '不推荐', '踩坑'])
const FAMILY_TERMS = Object.freeze({
  krea2: ['krea2', 'krea', '概念', '插画', '创意'],
  moss: ['moss', '写实', '摄影', '质感', '真实感'],
  qwen: ['qwen', '千问', '中文', '文字', '排版', '海报', '信息图', '改图', '编辑', '参考图'],
  fibo2: ['fibo2', 'fibo', '结构', 'json', '精确编辑', '属性控制'],
})
const PROMPT_FILLER_TOKENS = new Set([
  'an', 'as', 'at', 'be', 'by', 'do', 'for', 'from', 'if', 'in', 'into', 'is', 'it',
  'of', 'on', 'or', 'the', 'to', 'up', 'with', 'without',
  'draw', 'create', 'generate', 'make', 'show', 'render', 'rendering', 'use', 'using',
  'keep', 'preserve', 'only', 'very', 'high', 'quality', 'detailed', 'detail',
  'masterpiece', 'best', 'ultra', 'hd', 'uhd', '4k', '8k', 'image', 'picture',
  'photo', 'photograph', 'photography', 'art', 'artwork', 'illustration', 'painting',
  'style', 'styled', 'cinematic', 'realistic', 'photorealistic', 'aesthetic',
  'beautiful', 'composition', 'scene', 'view', 'shot', 'background', 'subject', 'portrait',
  'light', 'lighting', 'warm', 'cool', 'soft', 'bright', 'dark', 'color', 'colors',
  'colour', 'colours', 'shadow', 'shadows', 'contrast', 'tone', 'tones',
])
const CJK_FILLER_TOKENS = new Set([
  '一只', '一个', '一位', '一张', '一幅', '一组', '这个', '那个', '这些', '那些',
  '画面', '图片', '照片', '图像', '生成', '绘制', '创作', '风格', '效果', '感觉',
  '使用', '需要', '要求', '可以', '不要', '不能', '保持', '保留', '清晰', '高质',
  '高清', '细节', '色彩', '颜色', '光线', '光影', '氛围', '电影', '影感', '写实',
  '真实', '设计', '作品', '主题', '内容', '元素', '构图', '背景', '主体', '视觉',
  '呈现', '展示', '表现', '采用', '选择', '添加', '包括', '以及', '并且', '同时',
  '然后', '非常', '十分', '比较', '更加', '适合', '用于', '作为', '中的', '上的',
  '下的', '里的', '暖色', '冷色', '柔和', '明亮', '昏暗',
])
const CJK_FILLER_CHARS = [
  '的', '在', '和', '与', '及', '或', '是', '有', '为', '把', '被', '给', '让',
  '用', '以', '于', '到', '从', '向', '对', '中', '里', '内', '外', '时', '着',
  '过', '得', '地', '也', '都', '很', '更', '最', '不', '没', '无', '并', '而',
  '且', '又', '还', '就', '才', '一', '只', '个', '张', '幅', '组', '位', '下',
]
const CJK_FILLER_RE = new RegExp(
  [...new Set([...CJK_FILLER_TOKENS, ...CJK_FILLER_CHARS])]
    .sort((left, right) => right.length - left.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|'),
  'g',
)

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const normName = value => String(value ?? '').replaceAll('\\', '/')
const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
const text = value => typeof value === 'string' ? value.normalize('NFKC').toLowerCase() : ''
const verdictKind = value => {
  const key = text(value).trim()
  return POSITIVE.has(key) ? 'positive' : NEGATIVE.has(key) ? 'negative' : 'neutral'
}
const selectionKey = selection => JSON.stringify([
  selection?.baseId ?? null,
  (Array.isArray(selection?.loras) ? selection.loras : [])
    .map(item => [item.id, Number(item.strength)])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])) || left[1] - right[1]),
])
const validSelection = selection => isRecord(selection)
  && typeof selection.baseId === 'string'
  && Array.isArray(selection.loras)
  && selection.loras.every(item => isRecord(item)
    && typeof item.id === 'string'
    && typeof item.strength === 'number'
    && Number.isFinite(item.strength)
    && item.strength >= -20
    && item.strength <= 20)

function safeModels(models) {
  return (Array.isArray(models) ? models : []).filter(model => isRecord(model)
    && typeof model.id === 'string'
    && (model.kind === 'base' || model.kind === 'lora')
    && typeof model.family === 'string'
    && FAMILY_NAMES.includes(model.family))
}

function modelMaps(models) {
  const byId = new Map()
  const byName = new Map()
  for (const model of models) {
    byId.set(model.id, model)
    byName.set(`${model.kind}\0${normName(model.name)}`, model)
  }
  return {byId, byName}
}

function familyScore(family, prompt) {
  const value = text(prompt)
  if (!value) return 0
  let score = 0
  for (const term of FAMILY_TERMS[family] ?? []) {
    if (/^[a-z0-9]+$/i.test(term)) {
      if (new RegExp(`(^|[^a-z0-9])${term}(?=$|[^a-z0-9])`, 'i').test(value)) score += term === family ? 18 : 4
    } else if (value.includes(term)) {
      score += 4
    }
  }
  return score
}

function modelPromptMatches(model, prompt) {
  const terms = [
    ...(Array.isArray(model.tags) ? model.tags : []),
    ...(Array.isArray(model.triggerWords) ? model.triggerWords : []),
  ].filter(term => typeof term === 'string' && term.trim() && term.length <= 64)
  let hits = 0
  for (const term of terms) {
    if (containsTerm(prompt, term)) hits += 1
    if (hits >= 4) break
  }
  return hits
}

function promptTokens(value) {
  const normalized = text(value)
  const ascii = (normalized.match(/[a-z0-9]{2,}/g) ?? [])
    .filter(token => !PROMPT_FILLER_TOKENS.has(token))
  const cjk = normalized.replace(CJK_FILLER_RE, ' ').match(/[\u3400-\u9fff]+/g) ?? []
  const grams = []
  for (const block of cjk) {
    if (block.length === 1) {
      if (!CJK_FILLER_TOKENS.has(block)) grams.push(block)
    } else {
      for (let index = 0; index < block.length - 1; index += 1) {
        const gram = block.slice(index, index + 2)
        if (!CJK_FILLER_TOKENS.has(gram)) grams.push(gram)
      }
    }
  }
  return new Set([...ascii, ...grams])
}

function promptRelevance(prompt, sourcePrompt) {
  const left = text(prompt)
  const right = text(sourcePrompt)
  if (!left || !right) return 0
  if (left === right) return 1
  const a = promptTokens(left)
  const b = promptTokens(right)
  if (!a.size || !b.size) return 0
  let overlap = 0
  for (const token of a) if (b.has(token)) overlap += 1
  return overlap ? (overlap * 2) / (a.size + b.size) : 0
}

function containsTerm(prompt, term) {
  const value = text(prompt)
  const word = text(term).trim()
  if (!value || word.length < 2) return false
  if (/^[a-z0-9 _.-]+$/.test(word)) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, 'i').test(value)
  }
  return value.includes(word)
}

function relevantWeight(prompt, sourcePrompt, reported, {negative = false} = {}) {
  // 同画风跨场景共用一次召回：场景词不同但画风一致时放宽 0.45 门槛，
  // 让已采纳的 LoRA 可以在相近画风里复用；没有画风交集仍保持严格判定。
  // 反例（negative）永不放宽：弱相关的失败作品不应进入全局黑名单。
  return crossSceneRecallWeight({
    prompt: text(prompt), sourcePrompt: text(sourcePrompt), reported, threshold: 0.45, negative,
  })
}

function strengthForColdStart(model) {
  const card = model.authorCard
  if (isRecord(card) && card.match === 'exact') {
    const min = typeof card.min === 'number' && Number.isFinite(card.min) ? clamp(card.min, -20, 20) : null
    const max = typeof card.max === 'number' && Number.isFinite(card.max) ? clamp(card.max, -20, 20) : null
    if (min !== null && max !== null && min <= max) {
      if (min === max && min > 0) return {strength: min, reason: '采用作者明确标量权重（精确作者条目）'}
      if (min > 0 && max > 0) {
        const midpoint = Math.round(((min + max) / 2) * 1e6) / 1e6
        if (midpoint > 0) return {strength: midpoint, reason: '在作者明确正数区间内取中点（精确作者条目），非作者明示固定值'}
      }
    }
  }
  return {strength: 1, reason: '作者未提供可用权重，采用普通 LoRA 中性默认 1.0，非实测值'}
}

function coldMetadataMatch(model, prompt) {
  const value = text(prompt)
  if (!value) return null
  const full = normName(model.name)
  const base = full.slice(full.lastIndexOf('/') + 1)
  const stem = base.replace(/\.(?:safetensors|ckpt|pt|bin)$/i, '')
  const variants = [full, base, stem, stem.replace(/[_-]+/g, ' ')].filter(item => item.length >= 4)
  const nameHit = variants.some(item => containsTerm(prompt, item))
  const triggers = [
    ...(Array.isArray(model.triggerWords) ? model.triggerWords : []),
    ...(Array.isArray(model.knowledge?.triggers) ? model.knowledge.triggers : []),
    ...(Array.isArray(model.authorCard?.triggers) ? model.authorCard.triggers : []),
  ].filter(item => typeof item === 'string' && item.trim())
  const triggerHits = [...new Set(triggers.filter(item => containsTerm(prompt, item)))]
  let authorHit = false
  const authorLabels = []
  if (isRecord(model.authorCard) && model.authorCard.match === 'exact') {
    const labels = [
      ['title', model.authorCard.title, 18],
      ['version', model.authorCard.version, 10],
      ['author', model.authorCard.author, 6],
    ]
    for (const [field, label, weight] of labels) {
      if (typeof label !== 'string' || label.trim().length < 2 || !containsTerm(prompt, label)) continue
      authorHit = true
      authorLabels.push({field, weight})
    }
  }
  if (!nameHit && !authorHit && !triggerHits.length) return null
  const weight = strengthForColdStart(model)
  const authorScore = authorLabels.reduce((sum, item) => sum + item.weight, 0)
  return {
    score: (nameHit ? 30 : 0) + authorScore + Math.min(2, triggerHits.length) * 8,
    nameHit,
    authorHit,
    authorLabels,
    triggerHits: triggerHits.slice(0, 2),
    strength: weight.strength,
    strengthReason: weight.reason,
  }
}

function normalizeJobSelection(job, byId) {
  if (!isRecord(job)) return null
  if (validSelection(job.modelSelection)) {
    return {
      baseId: job.modelSelection.baseId,
      loras: job.modelSelection.loras.map(item => ({id: item.id, strength: item.strength})),
    }
  }
  const trace = job.familyTrace
  if (!isRecord(trace) || typeof trace.baseId !== 'string' || !trace.baseId) return null
  const base = byId.get(trace.baseId)
  if (!base || base.kind !== 'base' || base.available !== true || !FAMILY_NAMES.includes(base.family)) return null
  if (typeof trace.family === 'string' && trace.family && trace.family !== base.family) return null
  const loras = []
  for (const item of Array.isArray(trace.loras) ? trace.loras : []) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.strength !== 'number'
      || !Number.isFinite(item.strength) || item.strength < -20 || item.strength > 20) continue
    const model = byId.get(item.id)
    if (!model || model.kind !== 'lora' || model.available !== true
      || model.family !== base.family || isAcceleratorModel(model)) continue
    loras.push({id: model.id, strength: item.strength})
  }
  return {baseId: base.id, loras}
}

function jobForImage(jobs, imageId) {
  if (typeof imageId !== 'string' || !imageId) return null
  return (Array.isArray(jobs) ? jobs : []).find(job => Array.isArray(job?.images)
    && job.images.some(image => image?.image_id === imageId || image?.imageId === imageId || image?.id === imageId)) ?? null
}

function collectFeedback({models,evidence,jobs,galleryRows,explicitEvidence,prompt}) {
  const {byId, byName} = modelMaps(models)
  const rows = []
  const familyForSelection = selection => {
    const base = byId.get(selection?.baseId)
    return base?.family && FAMILY_NAMES.includes(base.family) ? base.family : null
  }
  const pushSelection = (selection, verdict, weight, source) => {
    const kind = verdictKind(verdict)
    if (kind === 'neutral' || !validSelection(selection)) return
    const family = familyForSelection(selection)
    if (!family) return
    rows.push({selection: structuredClone(selection), kind, weight: clamp(Number(weight) || 0.5, 0.1, 2), family, source})
  }

  const counted = new Set()
  for (const row of Array.isArray(evidence) ? evidence : []) {
    if (!isRecord(row)) continue
    const job = jobForImage(jobs, row.imageId)
    const selection = normalizeJobSelection(job, byId)
    if (!selection) continue
    const kind = verdictKind(row.verdict)
    if (kind === 'neutral') continue
    // 反例必须走严格门槛：跨场景的画风放宽只服务正例召回。
    const relevance = relevantWeight(prompt, job?.prompt, row.relevance, {negative: kind === 'negative'})
    if (relevance < 0.45) continue
    if (counted.has(row.imageId)) continue
    counted.add(row.imageId)
    pushSelection(selection, row.verdict, 0.5 + relevance, 'memory')
  }

  for (const row of Array.isArray(galleryRows) ? galleryRows : []) {
    if (!isRecord(row) || row.section === 'experiment' || row.meta?.experiment === true) continue
    const kind = verdictKind(row.verdict)
    if (kind === 'neutral') continue
    const relevance = relevantWeight(prompt, row.prompt ?? row.meta?.prompt, row.relevance, {negative: kind === 'negative'})
    if (relevance < 0.45) continue
    // PNG metadata can omit subfolders and list disabled stack slots.
    // A linked Studio job is authoritative for the actual submitted mix.
    if (row.studioImageId) {
      if (counted.has(row.studioImageId)) continue
      const job = jobForImage(jobs, row.studioImageId)
      const actual = normalizeJobSelection(job, byId)
      if (actual) {
        counted.add(row.studioImageId)
        pushSelection(actual, row.verdict, 0.5 + relevance, 'gallery')
        continue
      }
    }
    const base = byName.get(`base\0${normName(row.meta?.base)}`)
    if (!base || base.available !== true || !FAMILY_NAMES.includes(base.family)) continue
    const loras = []
    for (const raw of Array.isArray(row.meta?.loras) ? row.meta.loras : []) {
      if (!isRecord(raw) || typeof raw.strength !== 'number' || !Number.isFinite(raw.strength)
        || raw.strength < -20 || raw.strength > 20) continue
      const model = byName.get(`lora\0${normName(raw.name)}`)
      if (!model || model.available !== true || model.family !== base.family || isAcceleratorModel(model)) continue
      loras.push({id: model.id, strength: raw.strength})
    }
    pushSelection({baseId: base.id, loras}, row.verdict, 0.5 + relevance, 'gallery')
  }

  for (const row of Array.isArray(explicitEvidence) ? explicitEvidence : []) {
    if (!isRecord(row) || row.verified !== true) continue
    const kind = verdictKind(row.verdict)
    if (kind === 'neutral' || typeof row.weight !== 'number' || !Number.isFinite(row.weight)
      || row.weight === 0 || row.weight < -20 || row.weight > 20) continue
    const base = byId.get(row.baseId)
    const lora = byId.get(row.loraId)
    if (!base || !lora || base.kind !== 'base' || lora.kind !== 'lora'
      || base.available !== true || lora.available !== true
      || base.family !== lora.family || !FAMILY_NAMES.includes(base.family)
      || isAcceleratorModel(lora)) continue
    rows.push({
      selection: {baseId: base.id, loras: [{id: lora.id, strength: row.weight}]},
      kind, weight: 1, family: base.family, source: 'explicit',
    })
  }
  return rows
}

function feedbackSummary(feedback, family) {
  const relevant = feedback.filter(row => row.family === family)
  return {
    positive: relevant.filter(row => row.kind === 'positive').length,
    negative: relevant.filter(row => row.kind === 'negative').length,
    net: relevant.reduce((sum, row) => sum + (row.kind === 'positive' ? 1 : -1) * row.weight, 0),
  }
}

function rankSelections({
  family,
  baseModels,
  templateBase,
  templateHasAccelerator,
  allowMossTurboOffload = false,
  options,
}) {
  const positives = new Map()
  const negatives = new Set()
  const negativePairs = new Set()
  const negativeLoras = new Set()
  const negativeBaselines = new Set()
  for (const row of options.feedback) {
    if (row.family !== family) continue
    const selection = row.selection
    if (!selection.loras.length && row.kind === 'negative') {
      negativeBaselines.add(selection.baseId)
      continue
    }
    for (const lora of selection.loras) {
      const pair = `${selection.baseId}\0${lora.id}\0${lora.strength}`
      if (row.kind === 'negative') {
        negatives.add(pair)
        negativePairs.add(pair)
        negativeLoras.add(`${selection.baseId}\0${lora.id}`)
        continue
      }
    }
    if (row.kind === 'positive') {
      const key = selectionKey(selection)
      const prior = positives.get(key)
      positives.set(key, {
        selection: structuredClone(selection),
        weight: (prior?.weight ?? 0) + row.weight,
        count: (prior?.count ?? 0) + 1,
      })
    }
  }
  const candidates = []
  const coldCandidates = []
  let skippedNativeTurbo = false
  // 只有还有别的底模可选时才跳过 Turbo；Turbo 是本机唯一的底模时照常使用。
  const onlyTurbo = baseModels.every(base => base.id !== templateBase?.id && isNativeTurboBase(base))
  for (const base of baseModels) {
    if (templateHasAccelerator && !onlyTurbo && base.id !== templateBase?.id
        && isNativeTurboBase(base)
        && !(allowMossTurboOffload && isMossNativeTurboBase(base))) {
      skippedNativeTurbo = true
      continue
    }
    const baseIsDefault = base.id === templateBase?.id
    const baseBonus = baseIsDefault ? 4 : 0
    const basePrompt = modelPromptMatches(base, options.prompt)
    if (!negativeBaselines.has(base.id)) {
      candidates.push({
        selection: baseIsDefault ? null : {baseId: base.id, loras: []},
        actualBaseId: base.id,
        score: baseBonus + basePrompt,
        source: negativeBaselines.size || options.feedback.some(row => row.family === family && row.kind === 'negative')
          ? 'local-experience'
          : 'default',
        hasEvidence: false,
      })
    }
    for (const [key, record] of positives) {
      if (record.selection.baseId !== base.id || negatives.has(key)) continue
      if (record.selection.loras.some(lora => negativePairs.has(`${base.id}\0${lora.id}\0${lora.strength}`))) continue
      const loras = record.selection.loras
      if (loras.some(lora => {
        const model = options.modelsById.get(lora.id)
        return !model || model.available !== true || model.family !== family || isAcceleratorModel(model)
      })) continue
      const score = baseBonus + basePrompt + record.weight * 10 + record.count * 4
        + loras.reduce((sum, lora) => sum + modelPromptMatches(options.modelsById.get(lora.id), options.prompt) * 2, 0)
      candidates.push({
        selection: {baseId: base.id, loras: loras.map(({id, strength}) => ({id, strength}))},
        actualBaseId: base.id,
        score,
        source: 'local-experience',
        hasEvidence: true,
        coldMetadata: false,
      })
    }
    for (const model of options.models) {
      if (model.kind !== 'lora' || model.available !== true || model.family !== family || isAcceleratorModel(model)) continue
      const metadata = coldMetadataMatch(model, options.prompt)
      if (!metadata) continue
      if (negativeBaselines.has(base.id) || negativeLoras.has(`${base.id}\0${model.id}`)) continue
      const score = baseBonus + basePrompt + metadata.score + modelPromptMatches(model, options.prompt) * 2
      coldCandidates.push({
        selection: {baseId: base.id, loras: [{id: model.id, strength: metadata.strength}]},
        actualBaseId: base.id,
        score,
        source: metadata.authorHit ? 'exact-author' : 'default',
        hasEvidence: false,
        coldMetadata: true,
        unverified: true,
        metadata,
      })
    }
    // 冷启动推荐：按文件名 / 知识卡 / 触发词命中同系列可用 LoRA，统一标注未验证。
    for (const pick of Array.isArray(options.coldPicks) ? options.coldPicks : []) {
      if (!pick || typeof pick.id !== 'string') continue
      const model = options.modelsById.get(pick.id)
      if (!model || model.available !== true || model.family !== family || isAcceleratorModel(model)) continue
      if (negativeBaselines.has(base.id) || negativeLoras.has(`${base.id}\0${model.id}`)) continue
      if (coldCandidates.some(item => item.actualBaseId === base.id
        && item.selection?.loras?.some(lora => lora.id === model.id))) continue
      coldCandidates.push({
        selection: {baseId: base.id, loras: [{id: model.id, strength: pick.strength}]},
        actualBaseId: base.id,
        score: baseBonus + basePrompt + 12 + (pick.evidence?.length ?? 0) * 2,
        source: 'cold-start',
        hasEvidence: false,
        coldMetadata: true,
        unverified: true,
        metadata: {
          nameHit: (pick.evidence ?? []).includes('名称'),
          authorHit: false,
          triggerHits: pick.matchedTriggers ?? [],
          strength: pick.strength,
          strengthReason: pick.reason,
          score: 12,
        },
      })
    }
  }
  if (!candidates.some(candidate => candidate.hasEvidence)) {
    candidates.push(...coldCandidates)
  }
  candidates.sort((left, right) => right.score - left.score
    || Number(right.selection !== null) - Number(left.selection !== null)
    || baseModels.findIndex(base => base.id === left.actualBaseId) - baseModels.findIndex(base => base.id === right.actualBaseId)
    || JSON.stringify(left.selection?.loras ?? []).localeCompare(JSON.stringify(right.selection?.loras ?? [])))
  const best = candidates[0] ?? null
  return best ? {...best, skippedNativeTurbo} : (skippedNativeTurbo ? {skippedNativeTurbo} : null)
}

export function chooseFamilyPlan({
  templates,
  models,
  input = {},
  accel = 'auto',
  prompt = '',
  evidence = [],
  jobs = [],
  galleryRows = [],
  explicitEvidence = [],
  existingWorkflow = '',
} = {}) {
  const profiles = safeModels(models)
  const byId = new Map(profiles.map(model => [model.id, model]))
  const policy = familyPolicy(input.family, input.editSource)
  const requestedFamily = policy.family
  const allTemplates = familyTemplateCandidates(templates, profiles)
  const autoFamily = !requestedFamily && !input.editSource
  const candidates = allTemplates.filter(item => {
    if (requestedFamily && item.family !== requestedFamily) return false
    // 局部改图四系列都允许：Krea2 / MOSS 走像素合成骨干，Qwen / FIBO2 走原图编辑。
    // 同分时靠下面的 editDefault（qwen > fibo2 > krea2/moss）体现文档里的偏好顺序，
    // 不再用硬过滤把 Krea2 / MOSS 兜底排除在外。
    if (input.editSource && !FAMILY_NAMES.includes(item.family)) return false
    if (autoFamily && !/^studio23-/.test(item.id)) return false
    if (item.family === 'fibo2' && !input.editSource) return false
    if (input.workflow && item.id !== input.workflow) return false
    return true
  })
  if (!candidates.length) return null

  // 网页与 MCP 共用同一套加速判定：模板的固定加速件必须在本机可用才算加速；
  // 默认（auto）在同系列存在未加速模板时优先普通版，两端因此给出同一个工作流。
  const intent = normalizeAccelIntent(accel)
  const accelerationOf = new Map(candidates.map(candidate => [candidate.id, templateAcceleration({
    template: {id: candidate.id, entry: candidate.template?.entry},
    models: profiles,
  })]))
  // 同一批量里按加速意图收窄候选：auto/native 在同系列存在普通模板时优先普通版，
  // accel 优先"加速件本机可用"的模板。这样网页与 MCP 拿到同一份候选池。
  const plainByFamily = new Map()
  for (const candidate of candidates) {
    const row = plainByFamily.get(candidate.family) ?? {plain: [], accelerated: []}
    if (accelerationOf.get(candidate.id)?.accelerated) row.accelerated.push(candidate)
    else row.plain.push(candidate)
    plainByFamily.set(candidate.family, row)
  }
  const keep = new Set()
  for (const [family, row] of plainByFamily) {
    // accel 意图优先"加速件本机可用"的模板；只有加速底模（Turbo）而没有可用加速件时
    // 不再优先选它，避免选到加速件缺失的模板；再不行才回退普通模板。
    const verifiedAccel = row.accelerated.filter(item => accelerationOf.get(item.id)?.verified)
    const turboAccel = row.accelerated.filter(item => accelerationOf.get(item.id)?.acceleratedBy === 'base')
    const pool = intent === 'accel'
      ? (verifiedAccel.length ? verifiedAccel : turboAccel.length ? turboAccel : row.plain.length ? row.plain : row.accelerated)
      : (row.plain.length ? row.plain : row.accelerated)
    for (const item of pool) keep.add(item.id)
  }
  const keptCandidates = keep.size ? candidates.filter(item => keep.has(item.id)) : candidates
  // 加速配置互相冲突（多个加速件）的模板不再进入选择；只有全部候选都冲突时才退回。
  const safeCandidates = keptCandidates.filter(item => accelerationOf.get(item.id)?.conflict !== true)
  const effectiveCandidates = safeCandidates.length ? safeCandidates : keptCandidates

  const feedback = collectFeedback({models: profiles, evidence, jobs, galleryRows, explicitEvidence, prompt})
  const ranked = []
  for (const candidate of effectiveCandidates) {
    const family = candidate.family
    if (!FAMILY_NAMES.includes(family)) continue
    const summary = feedbackSummary(feedback, family)
    const acceleratorInstalled = hasInstalledAccelerator(profiles, family)
    const eligible = profiles
      .filter(model => model.kind === 'base' && model.available === true && model.family === family && modelRoleOfName(model.name) === 'base')
    // 同分时的先后就是这个顺序，与 localizeTemplate 给网页和提交选底模用的是同一套规则。
    const baseModels = rankBaseNames([...new Set(eligible.map(model => model.name))], findBaseNode(candidate.template?.entry?.workflow)?.name, {acceleratorInstalled})
      .flatMap(name => eligible.filter(model => model.name === name))
    const basePool = baseModels.length ? baseModels : [candidate.baseModel].filter(Boolean)
    // 模板写着加速 LoRA、本机却没装时，不存在重复加速，不必因此避开 Turbo 底模。
    const templateHasAccelerator = acceleratorInstalled && templateFixedAccelerators(candidate.template, profiles).length > 0
    const allowMossTurboOffload = family === 'moss' && familyWorkflowFamily(candidate.id) === 'moss'
    let bestSelection = null
    if (basePool.length) {
      bestSelection = rankSelections({
        family,
        baseModels: basePool,
        templateBase: candidate.baseModel,
        templateHasAccelerator,
        allowMossTurboOffload,
        options: {
          feedback,
          prompt,
          modelsById: byId,
          models: profiles,
          coldPicks: coldStartLoras({models: profiles, family, prompt, limit: 3}),
        },
      })
    }
    const familyPrompt = familyScore(family, prompt)
    const templateBonus = candidate.id === DEFAULT_WORKFLOW_IDS[family] ? 30 : 0
    const editDefault = input.editSource
      ? (family === 'qwen' ? 3 : family === 'fibo2' ? 1 : 0)
      : (family === 'qwen' ? 1 : family === 'moss' ? 1 : family === 'krea2' ? 2 : -10)
    const existingBonus = candidate.id === existingWorkflow ? 1 : 0
    const evidenceBonus = summary.net * 6
    const availability = basePool.length ? 2 : -60
    let score = templateBonus + editDefault + existingBonus + evidenceBonus + availability + familyPrompt * 2 + (bestSelection?.score ?? 0) * 0.25
    const acceleration = accelerationOf.get(candidate.id) ?? null
    const reasons = []
    if (requestedFamily) reasons.push(`用户指定 ${family} 系列，已锁定系列并使用可用同系列骨干。`)
    else if (input.editSource) reasons.push(`原图编辑选择可用编辑系列 ${family}。`)
    else reasons.push(`未指定系列，按可用系列骨干、需求文本与已核验经验自动选择 ${family}。`)
    if (input.workflow) reasons.push('保留用户显式指定工作流，未自动替换模板。')
    if (candidate.id === DEFAULT_WORKFLOW_IDS[family]) reasons.push(`采用 ${family} 默认骨干工作流。`)
    if (summary.positive || summary.negative) {
      reasons.push(`已核验且与当前需求相关的历史经验含正例 ${summary.positive} 条、反例 ${summary.negative} 条；未相关历史未参与，反例已参与排除。`)
    } else {
      reasons.push('没有与当前需求相关的已核验历史，未套用无关正例或反例。')
    }
    if (bestSelection?.coldMetadata) {
      const signals = [
        bestSelection.metadata?.nameHit ? 'LoRA 名称' : '',
        bestSelection.metadata?.authorHit ? '精确作者资料' : '',
        bestSelection.metadata?.triggerHits?.length ? '触发词' : '',
      ].filter(Boolean)
      reasons.push(`所选可用组合没有可直接复用的实测正例；当前需求明确命中${signals.join('、') || '可用模型资料'}，已选入 1 个同系列可用 LoRA（未验证），${bestSelection.metadata?.strengthReason || '强度取中性默认'}，不代表已验证正例。`)
    } else if (bestSelection?.selection?.loras?.length) {
      reasons.push(`复用与当前需求相关的历史正例组合（${bestSelection.selection.loras.length} 个同系列 LoRA），强度原样来自该已核验选择。`)
    } else if (bestSelection?.hasEvidence) {
      reasons.push('复用与当前需求相关的历史正例底模（不含 LoRA），保留同系列可用底模且未自动追加 LoRA。')
    } else if (bestSelection?.actualBaseId && bestSelection.selection) {
      reasons.push('按可用底模约束调整了实际底模，避免已核验反例。')
    }
    if (bestSelection?.skippedNativeTurbo) {
      reasons.push('检测到模板含固定加速件，已跳过原生 Turbo 底模的自动切换，避免重复叠加加速件。')
    }
    const selectedBase = bestSelection?.actualBaseId
      ? profiles.find(model => model.id === bestSelection.actualBaseId)
      : null
    if (allowMossTurboOffload && isMossNativeTurboBase(selectedBase)) {
      reasons.push(templateHasAccelerator
        ? 'MOSS 原生 Turbo 底模复用同系列骨干，绑定与预检时将关闭额外固定加速件并保留普通 LoRA；步数和其他可证实参数沿用骨干，不按名称推定。'
        : 'MOSS 原生 Turbo 底模复用同系列骨干；步数和其他可证实参数沿用骨干，不按名称推定。')
    }
    if (input.editSource) reasons.push('编辑原图仅使用受信来源编号，提交前再换取临时上传文件名。')
    // 冷启动只有这一条路径：候选已经排除被点踩的底模与反例 LoRA，这里把"未验证"
    // 的推荐原样带出去，供计划展示与后续降级说明使用（不再由 studio 另算一份）。
    const coldStart = bestSelection?.coldMetadata && bestSelection.selection?.loras?.length
      ? bestSelection.selection.loras.map(lora => {
        const model = byId.get(lora.id)
        const hits = []
        if (bestSelection.metadata?.nameHit) hits.push('名称')
        if (bestSelection.metadata?.authorHit) hits.push('精确作者资料')
        if (bestSelection.metadata?.triggerHits?.length) hits.push('触发词')
        return {
          id: lora.id,
          name: typeof model?.name === 'string' ? model.name : '',
          strength: lora.strength,
          evidence: hits.length ? hits : ['可用模型资料'],
          verified: false,
          unverified: true,
          reason: bestSelection.metadata?.strengthReason || '冷启动推荐取中性默认强度（未验证）。',
        }
      })
      : []
    ranked.push({
      family,
      workflow: candidate.id,
      hash: candidate.hash,
      selection: bestSelection?.selection ?? null,
      baseId: bestSelection?.actualBaseId ?? candidate.baseModel?.id ?? null,
      source: bestSelection?.source ?? 'default',
      accelerated: acceleration?.accelerated === true,
      acceleration: acceleration?.acceleration ?? '原生工作流',
      steps: acceleration?.steps ?? null,
      unverified: bestSelection?.unverified === true || bestSelection?.coldMetadata === true,
      ...(coldStart.length ? {coldStart} : {}),
      reasons,
      summary,
      score,
    })
  }
  ranked.sort((left, right) => right.score - left.score
    || Number(right.workflow === DEFAULT_WORKFLOW_IDS[right.family]) - Number(left.workflow === DEFAULT_WORKFLOW_IDS[left.family])
    || FAMILY_NAMES.indexOf(left.family) - FAMILY_NAMES.indexOf(right.family)
    || left.workflow.localeCompare(right.workflow))
  return ranked[0] ?? null
}
