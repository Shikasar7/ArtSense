import { FAMILY_STEP_PROFILE } from './b2-lora-adapt.mjs'
import { bindSelection, inspectBindings } from './p2-binding.mjs'
import {
  familyWorkflowFamily,
  isAcceleratorModel,
  isMossNativeTurboBase,
} from './family-plan.mjs'

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const FAMILY = /^[a-z][a-z0-9_-]{0,63}$/i
const SHA256 = /^[0-9a-f]{64}$/
const BAD_ACCELERATION = /(?:未核实|不明确|不可用|不兼容|重复|未知|冲突)/
const FIXED_COMBINATION = /^已出图的固定组合/
const ACCELERATOR_WORD = /(?:accelerat(?:or|ed|ion)|(?:4|6|8)[-_ ]?steps?[-_ ]?lora|4[-_ ]?step|four[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora|schnell)/i
const ACCELERATOR_TAG = /^(?:accelerator|accelerated|acceleration|speed[-_ ]?lora|distill(?:ed)?|4[-_ ]?step|4step|four[-_ ]?step|fourstep|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|schnell|加速|加速件|加速底模|加速组件|加速lora)$/i

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeText(value, max = 240) {
  if (typeof value !== 'string') return ''
  const text = value.trim().normalize('NFC')
  if (!text || text.length > max || CONTROL.test(text)) return ''
  return text
}

function safeName(value) {
  const text = safeText(value, 512)
  if (!text) return ''
  const name = text.replace(/\\/g, '/')
  if (name.startsWith('/') || /^[a-z]:\//i.test(name) || /^[a-z][a-z0-9+.-]*:\/\//i.test(name)) return ''
  if (name.split('/').some(part => !part || part === '.' || part === '..')) return ''
  return name
}

function normalizedName(value) {
  return safeName(value).toLowerCase()
}

function safeFamily(value) {
  const text = safeText(value, 64)
  if (!text || !FAMILY.test(text) || text.toLowerCase() === 'unknown') return ''
  return text
}

function isUpscalerModel(model) {
  if (!isRecord(model)) return false
  if (safeFamily(model.family).toLowerCase() === 'seedvr2') return true
  const role = typeof model.knowledge?.role === 'string'
    ? model.knowledge.role
    : typeof model.role === 'string' ? model.role : ''
  if (/upscal|放大|seedvr/i.test(role)) return true
  const name = safeName(model.name)
  return /seed[\s_.-]*vr[\s_.-]*2(?!\d)/i.test(name)
}

function isAcceleratedBase(model) {
  if (!isRecord(model)) return false
  if (isMossNativeTurboBase(model)) return true
  const role = typeof model.knowledge?.role === 'string' ? model.knowledge.role : ''
  if (/加速|accelerator/i.test(role)) return true
  if (Array.isArray(model.tags) && model.tags.some(tag => typeof tag === 'string' && ACCELERATOR_TAG.test(tag.trim()))) return true
  const leaf = String(model.name || '').replace(/\\/g, '/').split('/').pop() || ''
  return ACCELERATOR_WORD.test(leaf)
}

function inheritedMossTurboAcceleration(profile, fixedAccelerator) {
  const steps = Number.isInteger(profile.steps) && profile.steps > 0 ? profile.steps : null
  if (fixedAccelerator) {
    return steps === null
      ? '原生 Turbo 加速（固定加速件已关闭，骨干步数未记录，不按名称推定）'
      : `原生 Turbo 加速（固定加速件已关闭，沿用骨干 ${steps} 步）`
  }
  return steps === null
    ? '原生 Turbo 加速（骨干步数未记录，不按名称推定）'
    : `原生 Turbo 加速（沿用骨干 ${steps} 步）`
}

function accelerationLabel(model) {
  const leaf = String(model?.name || '').replace(/\\/g, '/').split('/').pop().toLowerCase()
  if (/turbo/.test(leaf)) return '原生 Turbo 加速'
  if (/schnell/.test(leaf)) return '原生 Schnell 加速'
  if (/lightning/.test(leaf)) return '原生 Lightning 加速'
  if (/dmd/.test(leaf)) return '原生 DMD 加速'
  if (/lcm/.test(leaf)) return '原生 LCM 加速'
  return '原生加速底模'
}

function modelGroups(models) {
  const byId = new Map()
  const byName = new Map()
  const globalIds = new Map()
  const conflicts = new Set()
  for (const model of Array.isArray(models) ? models : []) {
    if (!isRecord(model)) continue
    const id = safeText(model.id, 128)
    const name = safeName(model.name)
    const kind = model.kind === 'base' || model.kind === 'lora' ? model.kind : ''
    if (!id || !name || !kind) continue
    const row = {
      id,
      name,
      kind,
      family: safeFamily(model.family) || String(model.family || '').trim().toLowerCase(),
      available: model.available === true,
      model,
    }
    const idKey = `${kind}\0${id}`
    const prior = byId.get(idKey)
    if (prior && (prior.name !== row.name || prior.family !== row.family || prior.available !== row.available)) {
      conflicts.add(idKey)
      continue
    }
    const globalPrior = globalIds.get(id)
    if (globalPrior && globalPrior.idKey !== idKey) {
      conflicts.add(idKey)
      conflicts.add(globalPrior.idKey)
      continue
    }
    if (!prior) {
      byId.set(idKey, row)
      globalIds.set(id, { idKey, name: row.name, family: row.family, available: row.available })
    }
    const key = `${kind}\0${normalizedName(name)}`
    const group = byName.get(key) ?? []
    group.push(row)
    byName.set(key, group)
  }
  return { byId, byName, conflicts }
}

function templateIndex(templates) {
  const index = new Map()
  for (const template of Array.isArray(templates) ? templates : []) {
    if (!isRecord(template)) continue
    const id = safeText(template.id, 200)
    if (!id) continue
    const list = index.get(id) ?? []
    list.push(template)
    index.set(id, list)
  }
  return index
}

function templateHash(template) {
  return safeText(template?.hash ?? template?.entry?.surface?.workflowHash, 128)
}

function sourceAccelerationSafety(profile, target) {
  const acceleration = safeText(profile.acceleration, 160)
  const accelerated = profile.accelerated === true
  const mossTurbo = isMossNativeTurboBase(target)
    && familyWorkflowFamily(profile.id) === 'moss'
  if (FIXED_COMBINATION.test(acceleration)) {
    return { ok: false, code: 'fixed_combination', reason: '已出图的固定组合只在原底模成立，不能直接换底模复用' }
  }
  if (!acceleration || BAD_ACCELERATION.test(acceleration)) {
    return { ok: false, code: 'unsafe_acceleration', reason: '来源工作流的加速状态未通过安全核验' }
  }
  if (!accelerated) {
    if (acceleration !== '原生') return { ok: false, code: 'unsafe_acceleration', reason: '来源工作流加速状态不明确' }
    if (mossTurbo) {
      return { ok: true, acceleration: inheritedMossTurboAcceleration(profile, false) }
    }
    if (isAcceleratedBase(target)) {
      return { ok: false, code: 'target_acceleration_unverified', reason: '普通模板未验证可用于加速底模' }
    }
    return { ok: true, acceleration: '原生' }
  }
  if (/^原生/.test(acceleration)) {
    if (!isAcceleratedBase(target)) {
      return { ok: false, code: 'intrinsic_acceleration_lost', reason: '原生加速模板换到普通底模后无法保持原验证结论' }
    }
    return {
      ok: true,
      acceleration: mossTurbo
        ? inheritedMossTurboAcceleration(profile, false)
        : accelerationLabel(target),
    }
  }
  if (/^(?:内置|专属)/.test(acceleration)) {
    if (mossTurbo) {
      return { ok: true, acceleration: inheritedMossTurboAcceleration(profile, true) }
    }
    if (isAcceleratedBase(target)) {
      return { ok: false, code: 'duplicate_acceleration', reason: '加速底模不能再叠加模板内加速配置' }
    }
    return { ok: true, acceleration }
  }
  return { ok: false, code: 'unsafe_acceleration', reason: '来源工作流的加速配置不属于可复用安全类型' }
}

function binderModels(models) {
  return (Array.isArray(models) ? models : []).filter(model => (
    isRecord(model)
    && !isUpscalerModel(model)
    && typeof model.id === 'string' && SHA256.test(model.id)
    && (model.kind === 'base' || model.kind === 'lora')
    && safeName(model.name)
    && typeof model.family === 'string' && /^[a-z][a-z0-9_-]*$/.test(model.family)
    && typeof model.available === 'boolean'
  ))
}

function templatePreflight({ profile, target, models, templates }) {
  const list = Array.isArray(templates) ? templates : null
  if (!list || !list.length) return { ok: false, code: 'template_missing', reason: '缺少真实模板，无法完成换底模预检' }
  const candidates = templateIndex(list).get(profile.id) ?? []
  if (!candidates.length) {
    return { ok: false, code: 'template_missing', reason: '找不到对应工作流模板，无法安全预检' }
  }
  if (candidates.length > 1) {
    return { ok: false, code: 'template_ambiguous', reason: '同编号模板存在多个版本，无法安全预检' }
  }
  const template = candidates[0]
  if (template.ready !== true
      || template.entry?.surface?.enabled === false
      || !isRecord(template.entry?.workflow)) {
    return { ok: false, code: 'template_unavailable', reason: '模板当前不可用，无法换底模预检' }
  }
  const hash = templateHash(template)
  if (!hash || !profile.hash || profile.hash !== hash) {
    return { ok: false, code: 'template_changed', reason: '模板版本与来源档案不一致' }
  }
  const report = inspectBindings(template.entry.workflow)
  if (!report.ok) {
    return { ok: false, code: 'template_binding_unsafe', reason: '模板包含无法安全核验的模型节点' }
  }
  const baseNode = report.nodes.find(node => node.role === 'base')
  if (!baseNode || normalizedName(baseNode.name) !== normalizedName(profile.baseName)) {
    return { ok: false, code: 'template_base_mismatch', reason: '模板底模与来源档案不一致' }
  }
  try {
    const bindableModels = binderModels(models)
    const bound = bindSelection({
      graph: template.entry.workflow,
      models: bindableModels,
      selection: { baseId: target.id, loras: [] },
    })
    const baseChange = bound.changes.find(change => change.nodeId === baseNode.id)
    if (!baseChange
        || baseChange.field !== baseNode.input
        || normalizedName(baseChange.after) !== normalizedName(target.name)) {
      return { ok: false, code: 'template_binding_mismatch', reason: '模板换底模预检未得到唯一底模变更' }
    }
    const sideChanges = bound.changes.filter(change => change !== baseChange)
    const allowedAcceleratorChanges = new Set()
    if (isMossNativeTurboBase(target)) {
      const loraByName = new Map(bindableModels
        .filter(model => model.kind === 'lora')
        .map(model => [normalizedName(model.name), model]))
      for (const node of report.nodes.filter(item => item.role === 'lora')) {
        for (const slot of node.slots) {
          if (!slot.enabled) continue
          const model = loraByName.get(normalizedName(slot.name))
          if (!isAcceleratorModel(model ?? { kind: 'lora', name: slot.name, tags: [] })) continue
          if (node.mode === 'stack') {
            allowedAcceleratorChanges.add(`${node.id}\0${node.classType}\0lora_switch_${slot.slot}\0true\0false`)
          } else {
            allowedAcceleratorChanges.add(`${node.id}\0${node.classType}\0lora_name\0${slot.name}\0None`)
          }
        }
      }
    }
    if (sideChanges.some(change => !allowedAcceleratorChanges.has(
      `${change.nodeId}\0${change.classType}\0${change.field}\0${String(change.before)}\0${String(change.after)}`,
    ))) {
      return { ok: false, code: 'template_side_effects', reason: '换底模预检发现会同时改写其他模型或 LoRA 槽位' }
    }
  } catch (error) {
    const message = safeText(error?.message, 180) || '模板绑定预检未通过'
    return { ok: false, code: 'template_binding_rejected', reason: message }
  }
  return { ok: true }
}

export function preflightAdaptedProfile({ profile, base, models = [], templates } = {}) {
  if (!isRecord(profile) || !isRecord(base)) {
    return { ok: false, code: 'invalid_input', reason: '缺少来源档案或目标底模' }
  }
  if (profile.adapted === true) {
    return { ok: false, code: 'already_adapted', reason: '适配档案不能再次换底模' }
  }
  const profileId = safeText(profile.id, 200)
  const profileBaseId = safeText(profile.baseId, 128)
  const profileFamily = safeFamily(profile.family)
  const targetId = safeText(base.id, 128)
  const targetName = safeName(base.name)
  const targetFamily = safeFamily(base.family)
  if (!profileId || !profileBaseId || !profileFamily || !targetId || !targetName || !targetFamily) {
    return { ok: false, code: 'invalid_model', reason: '来源工作流或目标底模档案不完整' }
  }
  if (base.kind !== 'base' || base.available !== true) {
    return { ok: false, code: 'base_unavailable', reason: '目标底模当前不可用' }
  }
  if (isUpscalerModel(base)) {
    return { ok: false, code: 'upscaler_not_generation', reason: 'SeedVR2 属于独立放大阶段，不参与生图模板适配' }
  }
  if (profileFamily !== targetFamily) {
    return { ok: false, code: 'family_mismatch', reason: '目标底模与模板架构不同' }
  }
  if (profileBaseId === targetId) {
    return { ok: false, code: 'same_base', reason: '目标底模已有原模板' }
  }
  const groups = modelGroups(models)
  if (groups.conflicts.has(`base\0${targetId}`)) {
    return { ok: false, code: 'model_conflict', reason: '目标底模档案存在冲突' }
  }
  const sourceBase = groups.byId.get(`base\0${profileBaseId}`)
  if (groups.conflicts.has(`base\0${profileBaseId}`) || !sourceBase || !sourceBase.available) {
    return { ok: false, code: 'source_base_unavailable', reason: '来源工作流底模档案缺失、不可用或存在冲突' }
  }
  if (sourceBase.family !== profileFamily
      || normalizedName(sourceBase.name) !== normalizedName(profile.baseName)) {
    return { ok: false, code: 'source_base_mismatch', reason: '来源档案与真实底模目录不一致' }
  }
  const sameName = groups.byName.get(`base\0${normalizedName(targetName)}`) ?? []
  if (sameName.length !== 1 || sameName[0].id !== targetId) {
    return { ok: false, code: 'ambiguous_base', reason: '目标底模文件名对应多个版本' }
  }
  const safety = sourceAccelerationSafety(profile, base)
  if (!safety.ok) return safety
  const template = templatePreflight({ profile, target: base, models, templates })
  if (!template.ok) return template
  // 骨干按普通底模定的步数不适用于 MOSS Turbo；提交时用的就是下面这组，网页要报同一个。
  const turbo = isMossNativeTurboBase(base) && familyWorkflowFamily(profile.id) === 'moss' && profile.accelerated !== true
  const adapted = {
    ...structuredClone(profile),
    baseId: targetId,
    baseName: targetName,
    family: targetFamily,
    acceleration: safety.acceleration,
    adapted: true,
    adaptation: 'same-family-template',
    sourceBaseId: profileBaseId,
    sourceBaseName: safeText(profile.baseName, 512),
    ...(turbo ? { accelerated: true, steps: FAMILY_STEP_PROFILE.moss.accelerated, acceleration: '原生 Turbo 加速' } : {}),
  }
  return { ok: true, profile: adapted, reason: '同架构模板换底模预检通过' }
}

export function adaptationReport({ profiles, models = [], templates } = {}) {
  const sources = (Array.isArray(profiles) ? profiles : []).filter(isRecord)
  const groups = modelGroups(models)
  const bases = Array.from(groups.byId.entries())
    .filter(([key, row]) => key.startsWith('base\0') && row.available && row.family && row.family !== 'unknown'
      && row.family.toLowerCase() !== 'seedvr2' && !isUpscalerModel(row.model) && !groups.conflicts.has(key))
    .map(([, row]) => row.model)
  const existing = new Set(sources.map(profile => `${safeText(profile.id, 200)}\0${safeText(profile.baseId, 128)}`))
  const output = []
  const rejected = []
  for (const profile of sources) {
    for (const base of bases) {
      const key = `${safeText(profile.id, 200)}\0${safeText(base.id, 128)}`
      if (existing.has(key)) continue
      const checked = preflightAdaptedProfile({ profile, base, models, templates })
      if (checked.ok) {
        existing.add(key)
        output.push(checked.profile)
      } else if (checked.code !== 'same_base' && checked.code !== 'family_mismatch') {
        rejected.push({
          id: safeText(profile.id, 200),
          baseId: safeText(base.id, 128),
          code: checked.code,
          reason: checked.reason,
        })
      }
    }
  }
  return { profiles: output, rejected }
}

export function adaptProfiles(input = {}) {
  return adaptationReport(input).profiles
}

export function workflowSearchRequest(family) {
  const architecture = safeFamily(family)
  if (!architecture) return { ok: false, error: '当前底模架构未确认，不能发起联网搜索' }
  const query = `${architecture.toLowerCase()} ComfyUI workflow`
  return {
    ok: true,
    architecture: architecture.toLowerCase(),
    query,
    url: `https://www.google.com/search?q=${encodeURIComponent(query)}`,
  }
}
