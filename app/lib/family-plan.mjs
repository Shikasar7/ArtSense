// Shared family planning helpers. This module is pure: it never uploads, loads
// models or exposes model file names. Templates and model profiles are data.

import { modelRoleOfName } from './b2-lora-adapt.mjs'

export const FAMILY_NAMES = Object.freeze(['krea2', 'moss', 'qwen', 'fibo2'])
export const FAMILY_INPUT_PLACEHOLDER = 'studio23-input.png'
export const DEFAULT_WORKFLOW_IDS = Object.freeze({
  krea2: 'studio23-krea2',
  moss: 'studio23-moss',
  qwen: 'studio23-qwen',
  fibo2: 'studio23-fibo2',
})

const FAMILY_SET = new Set(FAMILY_NAMES)
const EDIT_FAMILIES = new Set(['qwen', 'fibo2'])
const BASE_CLASSES = new Set(['CheckpointLoaderSimple', 'UNETLoader'])
const ACCELERATOR_TAG_RE = /^(accelerator|accelerated|acceleration|speed[-_ ]?lora|distill(?:ed)?|4[-_ ]?step|4step|four[-_ ]?step|fourstep|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|加速|加速件|加速lora)$/
const ACCELERATOR_NAME_RE = /(^|[^a-z0-9])(accelerat(?:or|ed|ion)|(?:4|6|8)[-_ ]?steps?[-_ ]?lora|four[-_ ]?step|4[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora)(?=$|[^a-z0-9])|加速/

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const normalName = value => String(value ?? '').replaceAll('\\', '/')
const safeReason = value => typeof value === 'string'
  && value.trim()
  && value.length <= 500
  && !/[\x00-\x1f\x7f-\x9f]/.test(value)
  && !/(?:^|[^a-z0-9])[a-z]:[\\/]|(?:^|[^a-z0-9])\\\\|[a-z][a-z0-9+.-]*:\/\/|(?:^|[\\/])\.\.[\\/]/i.test(value)

export function normalizeFamily(value) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !FAMILY_SET.has(value)) {
    throw Error('family 必须是 krea2、moss、qwen 或 fibo2')
  }
  return value
}

export function familyPolicy(family, editSource) {
  if (family === undefined) return {family: undefined, mode: editSource ? 'edit' : 'text'}
  if (!FAMILY_SET.has(family)) throw Error('family 必须是 krea2、moss、qwen 或 fibo2')
  if (editSource && !EDIT_FAMILIES.has(family)) {
    throw Error(`${family} 仅支持文生图，不接受原图编辑`)
  }
  if (family === 'fibo2' && !editSource) {
    throw Error('FIBO2 Edit Turbo 必须提供原图，请先选择 Studio 作品、图库作品或参考素材')
  }
  return {family, mode: family === 'qwen' ? (editSource ? 'edit' : 'text') : family === 'fibo2' ? 'edit' : 'text'}
}

export function familyWorkflowFamily(id) {
  if (typeof id !== 'string') return undefined
  const match = /^studio23-(krea2|moss|qwen|fibo2)(?:$|[-_.])/.exec(id)
  return match?.[1]
}

export function isFamilyWorkflow(id) {
  return familyWorkflowFamily(id) !== undefined
}

export function isAcceleratorModel(model) {
  if (!isRecord(model)) return false
  const tags = Array.isArray(model.tags) ? model.tags : []
  if (tags.some(tag => typeof tag === 'string' && ACCELERATOR_TAG_RE.test(tag.trim().toLowerCase()))) return true
  if (typeof model.name !== 'string') return false
  const name = normalName(model.name).toLowerCase()
  return ACCELERATOR_NAME_RE.test(name.slice(name.lastIndexOf('/') + 1))
}

export function isNativeTurboBase(model) {
  if (!isRecord(model) || model.kind !== 'base') return false
  const tags = Array.isArray(model.tags) ? model.tags : []
  if (tags.some(tag => typeof tag === 'string' && /(?:^|[^a-z0-9])(?:native[-_ ]?)?turbo(?=$|[^a-z0-9])/i.test(tag.trim()))) return true
  if (typeof model.name !== 'string') return false
  const name = normalName(model.name).toLowerCase()
  const base = name.slice(name.lastIndexOf('/') + 1)
  return /(?:^|[^a-z0-9])turbo(?=$|[^a-z0-9])/.test(base)
}

export function isMossNativeTurboBase(model) {
  return isNativeTurboBase(model) && model.family === 'moss'
}

export function templateFixedAccelerators(template, models = []) {
  const workflow = template?.entry?.workflow ?? template?.workflow
  if (!isRecord(workflow)) return []
  const loras = (Array.isArray(models) ? models : []).filter(model => isRecord(model)
    && model.kind === 'lora' && typeof model.name === 'string')
  const byName = new Map(loras.map(model => [normalName(model.name), model]))
  const active = []
  const isProtected = name => {
    if (typeof name !== 'string' || !name || /^none$/i.test(name)) return false
    const model = byName.get(normalName(name))
    if (model) return isAcceleratorModel(model)
    return ACCELERATOR_NAME_RE.test(normalName(name).toLowerCase())
  }
  for (const node of Object.values(workflow)) {
    if (!isRecord(node) || !isRecord(node.inputs)) continue
    if (node.class_type === 'LoraLoader') {
      if (isProtected(node.inputs.lora_name)) active.push(node.inputs.lora_name)
    } else if (node.class_type === 'JosiaLoraStack') {
      if (node.inputs.total_switch === false) continue
      const count = Number.isInteger(node.inputs.lora_count) ? Math.max(0, Math.min(10, node.inputs.lora_count)) : 0
      for (let index = 1; index <= count; index += 1) {
        if (node.inputs[`lora_switch_${index}`] !== true) continue
        const name = node.inputs[`lora_name_${index}`]
        if (isProtected(name)) active.push(name)
      }
    }
  }
  return [...new Set(active)]
}

export function graphBaseLoaders(workflow) {
  if (!isRecord(workflow)) return []
  return Object.entries(workflow).flatMap(([nodeId, node]) => {
    if (!isRecord(node) || !BASE_CLASSES.has(node.class_type) || !isRecord(node.inputs)) return []
    const field = node.class_type === 'CheckpointLoaderSimple' ? 'ckpt_name' : 'unet_name'
    const name = node.inputs[field]
    return typeof name === 'string' && name ? [{nodeId, classType: node.class_type, field, name}] : []
  }).sort((left, right) => left.nodeId.localeCompare(right.nodeId, undefined, {numeric: true}))
}

export function matchingBaseModels(workflow, models) {
  const list = Array.isArray(models) ? models : []
  const loaders = graphBaseLoaders(workflow)
  return loaders.flatMap(loader => {
    const matches = list.filter(model => isRecord(model)
      && model.kind === 'base'
      && model.available === true
      && normalName(model.name) === normalName(loader.name)
      && typeof model.family === 'string'
      && FAMILY_SET.has(model.family))
    return matches.map(model => ({loader, model}))
  })
}

export function templateFamily(template, models = []) {
  if (!isRecord(template)) return undefined
  const byId = familyWorkflowFamily(template.id)
  if (byId) return byId
  const declared = template.family ?? template.entry?.meta?.family
  const clean = typeof declared === 'string' ? declared.trim().toLowerCase() : ''
  if (FAMILY_SET.has(clean)) return clean
  const matches = matchingBaseModels(template.entry?.workflow, models)
  const unique = new Set(matches.map(item => item.model.family))
  return unique.size === 1 ? [...unique][0] : undefined
}

export function templateBaseModel(template, models = []) {
  const matches = matchingBaseModels(template?.entry?.workflow, models)
  const family = templateFamily(template, models)
  const filtered = family ? matches.filter(item => item.model.family === family) : matches
  const unique = new Map(filtered.map(item => [item.model.id, item.model]))
  return unique.size === 1 ? [...unique.values()][0] : null
}

export function familyTemplateCandidates(templates, models = []) {
  if (!Array.isArray(templates)) return []
  return templates.flatMap(template => {
    if (!isRecord(template) || template.ready !== true || !isRecord(template.entry)) return []
    const family = templateFamily(template, models)
    if (!family) return []
    return [{
      id: template.id,
      hash: template.hash,
      family,
      template,
      baseModel: templateBaseModel(template, models),
    }]
  })
}

export function validateFamilySelection(selection, family, models = []) {
  if (!selection || !family) return
  const byId = new Map((Array.isArray(models) ? models : [])
    .filter(model => isRecord(model) && typeof model.id === 'string')
    .map(model => [model.id, model]))
  const base = byId.get(selection.baseId)
  if (base && modelRoleOfName(base.name) !== 'base') {
    throw Error(`所选模型「${base.name}」不是底模（属于文本编码器或 VAE），不能作为底模使用`)
  }
  if (base && base.family !== family) {
    throw Error(`所选底模不属于 ${family} 系列，请检查系列与手动模型选择`)
  }
  for (const lora of Array.isArray(selection.loras) ? selection.loras : []) {
    const model = byId.get(lora?.id)
    if (model && model.family !== family) {
      throw Error(`所选 LoRA 不属于 ${family} 系列，不能跨系列叠加`)
    }
  }
}

function modelIdForName(models, kind, name) {
  const matches = (Array.isArray(models) ? models : []).filter(model => isRecord(model)
    && model.kind === kind
    && normalName(model.name) === normalName(name))
  const unique = new Map(matches.map(model => [model.id, model]))
  return unique.size === 1 ? [...unique.keys()][0] : null
}

export function buildFamilyTrace({
  family,
  workflow,
  effective,
  baseId: declaredBaseId,
  loras: rows = [],
  models = [],
  editSource,
  reasons = [],
  source = 'default',
  modelApplied = false,
} = {}) {
  const normalizedFamily = normalizeFamily(family)
  if (!normalizedFamily) return undefined
  const baseMatches = matchingBaseModels(effective, models)
  const baseIds = new Set(baseMatches.map(item => item.model.id))
  const baseId = baseIds.size === 1
    ? [...baseIds][0]
    : baseMatches.length === 0 && modelApplied && typeof declaredBaseId === 'string'
      ? declaredBaseId
      : null
  const actualLoras = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isRecord(row) || row.enabled === false) continue
    const id = modelIdForName(models, 'lora', row.name)
    actualLoras.push({
      id,
      strength: typeof row.strength === 'number' && Number.isFinite(row.strength) ? row.strength : 0,
    })
  }
  const cleanReasons = []
  for (const reason of Array.isArray(reasons) ? reasons : []) {
    if (safeReason(reason) && !cleanReasons.includes(reason.trim())) cleanReasons.push(reason.trim())
    if (cleanReasons.length >= 12) break
  }
  if (!cleanReasons.length) cleanReasons.push(`采用 ${normalizedFamily} 系列可用骨干与已验证约束。`)
  return {
    family: normalizedFamily,
    workflow,
    baseId,
    loras: actualLoras,
    reasons: cleanReasons,
    mode: editSource ? 'edit' : normalizedFamily === 'qwen' ? 'text' : normalizedFamily === 'fibo2' ? 'edit' : 'text',
    source,
    ...(editSource ? {editSource: {source: editSource.source, id: editSource.id}} : {}),
  }
}

export function sameFamilyTrace(left, right) {
  if (!left && !right) return true
  if (!left || !right) return false
  return left.family === right.family
    && left.workflow === right.workflow
    && left.baseId === right.baseId
    && left.mode === right.mode
    && (left.editSource?.source ?? null) === (right.editSource?.source ?? null)
    && (left.editSource?.id ?? null) === (right.editSource?.id ?? null)
    && JSON.stringify(left.loras) === JSON.stringify(right.loras)
}

export function validStoredFamilyTrace(value) {
  if (!isRecord(value) || !FAMILY_SET.has(value.family)) return false
  if (typeof value.workflow !== 'string' || !value.workflow || !safeReason(value.workflow)) return false
  if (!(value.baseId === null || typeof value.baseId === 'string' && value.baseId)) return false
  if (!Array.isArray(value.loras) || value.loras.length > 32) return false
  if (!value.loras.every(item => isRecord(item)
    && (item.id === null || typeof item.id === 'string' && item.id)
    && typeof item.strength === 'number'
    && Number.isFinite(item.strength)
    && item.strength >= -20
    && item.strength <= 20)) return false
  if (!Array.isArray(value.reasons) || !value.reasons.length || value.reasons.length > 12
    || !value.reasons.every(safeReason)) return false
  if (!['text', 'edit'].includes(value.mode)) return false
  if (value.editSource !== undefined) {
    if (!isRecord(value.editSource) || !['studio', 'gallery', 'reference'].includes(value.editSource.source)
      || typeof value.editSource.id !== 'string' || !value.editSource.id) return false
  }
  return true
}
