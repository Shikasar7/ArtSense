import fs from 'node:fs'
import path from 'node:path'
import {
  hashWorkflow,
  isSafeWorkflowId,
  pathsOf,
  readEntry,
  sanitizeId,
  writeMeta,
  writeSchema,
} from '../engine/workflow.js'
import {analyzePromptConstraints} from './decision-engine.mjs'

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const PARAMETER_KEYS = Object.freeze(['width', 'height', 'steps'])
const PARAMETER_ALIASES = Object.freeze({
  width: Object.freeze(['width', 'image_width', 'latent_width']),
  height: Object.freeze(['height', 'image_height', 'latent_height']),
  steps: Object.freeze(['steps', 'ks_steps', 'sample_steps']),
})
const PARAMETER_LABELS = Object.freeze({width: '宽度', height: '高度', steps: '步数'})

export const RENDER_PARAMETER_LIMITS = Object.freeze({
  width: Object.freeze({min: 64, max: 8192, step: 8}),
  height: Object.freeze({min: 64, max: 8192, step: 8}),
  steps: Object.freeze({min: 1, max: 200, step: 1}),
})

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function own(value, key) {
  return isRecord(value) && Object.prototype.hasOwnProperty.call(value, key)
}

function normalized(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null
}

function bindTargets(slot) {
  if (!slot || slot.bind === undefined) return []
  return Array.isArray(slot.bind) ? slot.bind : [slot.bind]
}

function bindInputNames(slot) {
  const names = []
  for (const target of bindTargets(slot)) {
    const parts = typeof target === 'string' ? target.split('.') : []
    if (parts.length === 3 && parts[1] === 'inputs') names.push(normalized(parts[2]))
  }
  return names
}

function matchesParameter(slot, key) {
  const aliases = PARAMETER_ALIASES[key]
  if (!slot || !aliases) return false
  if (aliases.includes(normalized(slot.name))) return true
  return bindInputNames(slot).some(name => aliases.includes(name))
}

function resolveParameter(slots, key) {
  const list = Array.isArray(slots) ? slots : []
  const aliases = PARAMETER_ALIASES[key]
  const label = PARAMETER_LABELS[key]
  const matches = list.filter(slot => matchesParameter(slot, key))
  if (!matches.length) {
    return {supported: false, reason: `模板没有可写的 ${aliases[0]} 数字参数`, slot: null}
  }
  const numeric = matches.filter(slot => slot?.type === 'number')
  if (!numeric.length) {
    return {supported: false, reason: `模板的 ${aliases[0]} 参数不是数字类型`, slot: null}
  }
  let candidates = numeric.filter(slot => aliases.includes(normalized(slot.name)))
  if (!candidates.length) candidates = numeric
  if (candidates.length > 1) {
    const exact = candidates.filter(slot => normalized(slot.name) === key)
    if (exact.length === 1) candidates = exact
  }
  if (candidates.length !== 1) {
    return {supported: false, reason: `模板包含多个 ${aliases[0]} 参数，无法确定${label}写入目标`, slot: null}
  }
  return {supported: true, reason: '', slot: candidates[0]}
}

export function workflowParameterCapabilities(slots) {
  return Object.freeze({
    width: Object.freeze(resolveParameter(slots, 'width')),
    height: Object.freeze(resolveParameter(slots, 'height')),
    steps: Object.freeze(resolveParameter(slots, 'steps')),
  })
}

export function publicParameterCapabilities(slotsOrCapabilities) {
  const raw = Array.isArray(slotsOrCapabilities)
    ? workflowParameterCapabilities(slotsOrCapabilities)
    : slotsOrCapabilities
  const output = {}
  for (const key of PARAMETER_KEYS) {
    const entry = raw?.[key]
    output[key] = {
      supported: entry?.supported === true,
      reason: entry?.supported === true ? '' : (typeof entry?.reason === 'string' ? entry.reason : `模板不支持 ${key} 参数`),
    }
  }
  return output
}

export function normalizeRenderParameter(key, value) {
  if (!PARAMETER_KEYS.includes(key)) throw Error('不支持的渲染参数')
  const label = PARAMETER_LABELS[key]
  const limits = RENDER_PARAMETER_LIMITS[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) throw Error(`${label}必须是有限数字`)
  if (!Number.isInteger(value)) throw Error(`${label}必须是整数`)
  if (value < limits.min || value > limits.max) {
    throw Error(key === 'steps'
      ? `${label}必须是 ${limits.min} 至 ${limits.max} 之间的整数`
      : `${label}必须是 ${limits.min} 至 ${limits.max} 之间的整数，且为 ${limits.step} 的倍数`)
  }
  if (limits.step > 1 && value % limits.step !== 0) {
    throw Error(`${label}必须是 ${limits.step} 的倍数`)
  }
  return value === 0 ? 0 : value
}

function validateSlotRange(key, value, slot) {
  const label = PARAMETER_LABELS[key]
  if (typeof slot?.min === 'number' && Number.isFinite(slot.min) && value < slot.min) {
    throw Error(`模板的${label}范围是 ${slot.min} 至 ${typeof slot.max === 'number' ? slot.max : '不限'}，当前值 ${value} 过小`)
  }
  if (typeof slot?.max === 'number' && Number.isFinite(slot.max) && value > slot.max) {
    throw Error(`模板的${label}范围是 ${typeof slot.min === 'number' ? slot.min : '不限'} 至 ${slot.max}，当前值 ${value} 过大`)
  }
  if (typeof slot?.step === 'number' && Number.isFinite(slot.step) && slot.step > 0 && slot.step % 1 === 0) {
    const anchor = finiteNumber(slot.min) ?? finiteNumber(slot.default) ?? 0
    const ratio = (value - anchor) / slot.step
    if (Math.abs(ratio - Math.round(ratio)) > 1e-9) {
      throw Error(`模板要求${label}按 ${slot.step} 递增，当前值 ${value} 不符合步长`)
    }
  }
}

/**
 * Write only the supported P1 render parameters into a validated template.
 * No requested value is silently dropped: unsupported templates fail loudly.
 */
export function applyRenderParameters(slots, args, input = {}) {
  const capabilities = workflowParameterCapabilities(slots)
  for (const key of PARAMETER_KEYS) {
    if (!own(input, key) || input[key] === undefined) continue
    const value = normalizeRenderParameter(key, input[key])
    const capability = capabilities[key]
    if (!capability.supported) {
      throw Error(`当前工作流不能写入${PARAMETER_LABELS[key]}：${capability.reason}`)
    }
    validateSlotRange(key, value, capability.slot)
    args[capability.slot.name] = value
  }
  return publicParameterCapabilities(capabilities)
}

function normalizeTerm(value) {
  return typeof value === 'string'
    ? value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
    : ''
}

function rangeOf(model) {
  const ranges = []
  const push = (value) => {
    if (!isRecord(value)) return
    const min = finiteNumber(value.min)
    const max = finiteNumber(value.max)
    const validMin = min !== null && min >= -20 && min <= 20 ? min : null
    const validMax = max !== null && max >= -20 && max <= 20 ? max : null
    if (validMin === null && validMax === null) return
    if (validMin !== null && validMax !== null && validMin > validMax) return
    ranges.push([validMin, validMax])
  }
  push(model?.knowledge)
  push(model?.authorCard)
  if (!ranges.length) return null
  const mins = ranges.map(range => range[0]).filter(value => value !== null)
  const maxes = ranges.map(range => range[1]).filter(value => value !== null)
  const min = mins.length ? Math.max(...mins) : null
  const max = maxes.length ? Math.min(...maxes) : null
  if (min !== null && max !== null && min > max) return null
  return {
    min: min === 0 ? 0 : min,
    max: max === 0 ? 0 : max,
  }
}

function rangeText(range) {
  if (range.min !== null && range.max !== null) return `${range.min} 至 ${range.max}`
  if (range.min !== null) return `不低于 ${range.min}`
  return `不高于 ${range.max}`
}

function normalizeSelection(selection) {
  if (selection === undefined || selection === null) return []
  if (!isRecord(selection) || typeof selection.baseId !== 'string' || !selection.baseId.trim()
    || selection.baseId.length > 160 || CONTROL.test(selection.baseId) || !Array.isArray(selection.loras)) {
    throw Error('模型选择必须是 {baseId,loras:[{id,strength}]}')
  }
  const seen = new Set()
  return selection.loras.map(item => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id
      || item.id.length > 160 || CONTROL.test(item.id)
      || finiteNumber(item.strength) === null || finiteNumber(item.strength) < -20
      || finiteNumber(item.strength) > 20 || seen.has(item.id)) {
      throw Error('模型选择中包含重复或无效的 LoRA')
    }
    seen.add(item.id)
    return {id: item.id, strength: finiteNumber(item.strength)}
  })
}

/**
 * Produce advisory hints only. The user's prompt is never rewritten.
 */
export function analyzePromptHints({prompt, models = [], selection = null} = {}) {
  if (typeof prompt !== 'string') throw Error('提示词必须是文本')
  if (prompt.length > 16000 || prompt.includes('\0')) throw Error('提示词无效或超过 16000 字')
  const loras = normalizeSelection(selection)
  const warnings = []
  const seenWarnings = new Set()
  const addWarning = (code, message, severity = 'warn') => {
    const key = `${code}\0${message}`
    if (seenWarnings.has(key)) return
    seenWarnings.add(key)
    warnings.push({code, message, severity})
  }

  const duplicates = []
  const terms = new Map()
  for (const raw of prompt.split(/[,，;；、|\n]+/u)) {
    const clean = raw.trim()
    const key = normalizeTerm(clean)
    if (key.length < 2) continue
    const current = terms.get(key)
    if (current) {
      current.count += 1
      if (current.count === 2) duplicates.push(current.text)
    } else {
      terms.set(key, {text: clean, count: 1})
    }
  }
  if (duplicates.length) {
    addWarning('duplicate_prompt', `提示词中有重复片段：${duplicates.slice(0, 8).join('、')}。未自动改写。`, 'info')
  }

  const constraints = analyzePromptConstraints(prompt)
  if (constraints.noLora && loras.length) {
    addWarning('prompt_conflict_no_lora', '提示词明确要求不使用 LoRA，但当前锁定了 LoRA；二者存在冲突，请确认后再预检。')
  } else if (constraints.noLora) {
    addWarning('prompt_no_lora', '提示词明确要求不使用 LoRA，自动模型选择会尊重该限制。', 'info')
  }
  if (constraints.preservePrompt) {
    addWarning('prompt_preserved', '提示词要求保持原词，不会自动追加触发词或改写。', 'info')
  }
  if (constraints.weightLocked && !constraints.preservePrompt) {
    addWarning('prompt_weight_locked', '提示词声明了权重约束，不会自动调整 LoRA 权重。', 'info')
  }

  const modelList = Array.isArray(models) ? models : []
  const byId = new Map(modelList.filter(model => isRecord(model) && typeof model.id === 'string').map(model => [model.id, model]))
  const authorRanges = []
  const normalizedPrompt = normalizeTerm(prompt)
  for (const item of loras) {
    const model = byId.get(item.id)
    if (!model) continue
    const range = rangeOf(model)
    if (range) {
      const inRange = (range.min === null || item.strength >= range.min - 1e-9)
        && (range.max === null || item.strength <= range.max + 1e-9)
      authorRanges.push({
        id: item.id,
        name: typeof model.name === 'string' ? model.name : item.id,
        min: range.min,
        max: range.max,
        strength: item.strength,
        inRange,
      })
      if (!inRange) {
        addWarning(
          'author_range',
          `LoRA「${typeof model.name === 'string' ? model.name : item.id}」当前强度 ${item.strength} 超出作者/档案建议范围（${rangeText(range)}）；未自动调整。`,
        )
      }
    }
    const triggerWords = [
      ...(Array.isArray(model.triggerWords) ? model.triggerWords : []),
      ...(Array.isArray(model.knowledge?.triggers) ? model.knowledge.triggers : []),
      ...(Array.isArray(model.authorCard?.triggers) ? model.authorCard.triggers : []),
    ]
    const present = [...new Set(triggerWords.map(normalizeTerm).filter(Boolean))]
      .filter(trigger => normalizedPrompt.includes(trigger))
    if (present.length) {
      addWarning(
        'trigger_present',
        `提示词已包含所选 LoRA 的触发词：${present.slice(0, 4).join('、')}，无需重复追加。`,
        'info',
      )
    }
  }
  return {warnings, duplicates, authorRanges, constraints}
}

function safeWorkflowId(value, label = '工作流标识') {
  if (typeof value !== 'string' || !value.trim() || value.length > 160
    || CONTROL.test(value) || !isSafeWorkflowId(value.trim())) {
    throw Error(`${label}无效`)
  }
  return value.trim()
}

function safeNewWorkflowName(value) {
  if (typeof value !== 'string') throw Error('请输入新的工作流名称')
  const name = value.trim().normalize('NFC')
  if (!name || name.length > 64) throw Error('工作流名称需为 1 至 64 个字符')
  if (CONTROL.test(name) || /[\\/:*?"<>|]/.test(name) || name.startsWith('.') || name.includes('..')) {
    throw Error('工作流名称不能包含路径、盘符、控制字符或 ..')
  }
  const id = sanitizeId(name)
  if (!id || !isSafeWorkflowId(id) || id === '.' || id === '..') throw Error('工作流名称无效')
  return {name, id}
}

function safeAvailableLoras(value) {
  if (!Array.isArray(value) || value.length > 2000) {
    throw Error('手工 LoRA 配置需要本机可用 LoRA 列表')
  }
  const names = []
  const seen = new Set()
  for (const item of value) {
    const normalizedName = typeof item === 'string' ? item.replaceAll('\\', '/') : ''
    const segments = normalizedName.split('/')
    if (typeof item !== 'string' || !item.trim() || item.length > 256 || CONTROL.test(item) || item === 'None'
      || normalizedName.startsWith('/') || /^[a-z]:\//i.test(normalizedName)
      || segments.some(segment => !segment || segment === '.' || segment === '..')) {
      throw Error('本机可用 LoRA 列表包含无效文件名')
    }
    if (seen.has(item)) continue
    seen.add(item)
    names.push(item)
  }
  if (!names.length) throw Error('本机可用 LoRA 列表为空，不能验证手工 LoRA 配置')
  return names
}

function pathLike(message, root, workflows) {
  if (typeof message !== 'string' || !message) return true
  const haystack = message.replaceAll('\\', '/')
  const targets = [root, workflows].filter(value => typeof value === 'string' && value).map(value => value.replaceAll('\\', '/'))
  if (targets.some(target => haystack.includes(target))) return true
  return /(?:^|[^a-z0-9])[a-z]:\//i.test(haystack)
    || /(?:^|[^a-z0-9])\\\\[^\\\s]/.test(message)
    || /(?:^|[^a-z0-9])\/(?:[^\s/]+\/)+[^\s/]/.test(haystack)
}

function sanitizeError(error, root, workflows, fallback) {
  const message = typeof error?.message === 'string' ? error.message.trim() : ''
  if (!message || message.length > 320 || pathLike(message, root, workflows)) return Error(fallback)
  return Error(message)
}

function publicWorkflow(entry, id, extra = {}) {
  return {
    id,
    title: entry?.surface?.title || id,
    hash: entry?.surface?.workflowHash || '',
    parameters: publicParameterCapabilities(entry?.surface?.inputs || []),
    ...extra,
  }
}

export function createFeature(ctx = {}) {
  const root = typeof ctx.root === 'string' && ctx.root ? path.resolve(ctx.root) : ''
  const workflows = typeof ctx.workflows === 'string' && ctx.workflows
    ? path.resolve(ctx.workflows)
    : root ? path.join(root, 'workflows') : ''

  function requireWorkflows() {
    if (!workflows) throw Error('未配置工作流目录')
    return workflows
  }

  async function capabilities(data) {
    const dir = requireWorkflows()
    const id = safeWorkflowId(data.workflow ?? data.id ?? data.sourceId)
    const entry = readEntry(dir, id)
    if (!entry || entry.surface.enabled === false) throw Error('工作流不存在或不可用')
    return publicWorkflow(entry, id)
  }

  async function promptCheck(data) {
    const prompt = data.prompt
    if (typeof prompt !== 'string' || !prompt.trim()) throw Error('请填写提示词')
    let models = []
    if (typeof ctx.models === 'function') {
      try {
        const list = ctx.models()
        if (Array.isArray(list)) models = list
      } catch {
        models = []
      }
    }
    return analyzePromptHints({prompt, models, selection: data.selection ?? null})
  }

  async function saveWorkflow(data) {
    const dir = requireWorkflows()
    const sourceId = safeWorkflowId(data.sourceId ?? data.source, '源工作流标识')
    const entry = readEntry(dir, sourceId)
    if (!entry || entry.surface.enabled === false) throw Error('源工作流不存在或不可用')
    if (data.hash !== undefined && data.hash !== entry.surface.workflowHash) {
      throw Error('源工作流已变化，请刷新后重试')
    }
    const {name, id} = safeNewWorkflowName(data.name)
    if (id === sourceId) throw Error('另存名称不能与源工作流相同')
    const targetPaths = pathsOf(dir, id)
    if (fs.existsSync(targetPaths.workflow) || fs.existsSync(targetPaths.schema) || fs.existsSync(targetPaths.meta)) {
      throw Error('已存在同名工作流，请更换名称；不会覆盖已有模板')
    }

    const rawOverrides = data.overrides === undefined ? {} : data.overrides
    if (!isRecord(rawOverrides)) throw Error('另存参数格式无效')
    const allowedOverrides = new Set(['width', 'height', 'steps', 'loras', 'modelSelection', 'negative'])
    if (Object.keys(rawOverrides).some(key => !allowedOverrides.has(key))) throw Error('另存参数包含不支持的字段')
    const overrides = {...rawOverrides}
    for (const key of ['width', 'height', 'steps', 'loras', 'modelSelection', 'negative']) {
      if (data[key] !== undefined) overrides[key] = data[key]
    }
    const includesSettings = Object.keys(overrides).length > 0
    if (overrides.negative !== undefined && typeof overrides.negative !== 'string') {
      throw Error('负面提示词必须是文本')
    }
    if (typeof overrides.negative === 'string' && overrides.negative.trim()
      && !entry.surface.inputs.some(slot => ['negative', 'negative_prompt'].includes(slot?.name))) {
      throw Error('当前工作流没有可写的负面提示词参数')
    }
    const availableLoras = overrides.loras === undefined
      ? undefined
      : safeAvailableLoras(data.availableLoras)

    let workflow
    let schema
    let parameters
    if (!includesSettings) {
      workflow = structuredClone(entry.workflow)
      schema = isRecord(entry.schema)
        ? structuredClone(entry.schema)
        : {vars: structuredClone(entry.surface.inputs)}
      parameters = publicParameterCapabilities(entry.surface.inputs)
    } else {
      if (typeof ctx.studio?.preflight !== 'function') throw Error('当前服务不支持带参数的另存预检')
      const request = {
        id: sourceId,
        hash: entry.surface.workflowHash,
        prompt: '另存工作流配置预检',
        seed: 0,
        count: 1,
        ignoreMemory: true,
      }
      if (overrides.width !== undefined) request.width = overrides.width
      if (overrides.height !== undefined) request.height = overrides.height
      if (overrides.steps !== undefined) request.steps = overrides.steps
      if (overrides.negative !== undefined) request.negative = overrides.negative
      if (overrides.loras !== undefined) request.loras = overrides.loras
      if (Object.hasOwn(overrides, 'modelSelection')) request.modelSelection = overrides.modelSelection
      else if (overrides.loras === undefined) request.modelSelection = null
      const planned = await ctx.studio.preflight(request, availableLoras)
      if (!isRecord(planned?.workflow) || !Array.isArray(planned?.slots) || !isRecord(planned?.args)) {
        throw Error('另存工作流预检未返回有效模板')
      }
      workflow = structuredClone(planned.workflow)
      const originalSchema = isRecord(entry.schema) ? structuredClone(entry.schema) : {}
      const negativeSlot = planned.slots.find(slot => ['negative', 'negative_prompt'].includes(slot?.name))
      const vars = planned.slots.map(slot => {
        const next = structuredClone(slot)
        if (!isRecord(next)) return next
        if (next.name === 'prompt' || next.name === 'seed' || next.name === 'noise_seed') return next
        if (negativeSlot && next.name === negativeSlot.name && overrides.negative === undefined) return next
        if (Object.hasOwn(planned.args, next.name) && ['width', 'height', 'steps'].includes(next.name)
          || Object.hasOwn(planned.args, next.name)
            && next.bind === undefined
            && !['prompt', 'negative', 'negative_prompt', 'seed'].includes(next.name)
          || Object.hasOwn(planned.args, next.name)
            && next.bind !== undefined
            && /(?:^|\.)(?:width|height|steps|image_width|image_height|ks_steps|sample_steps|lora_name(?:_\d+)?|lora_switch_\d+|strength_(?:model|clip)(?:_\d+)?)$/i.test(
              Array.isArray(next.bind) ? next.bind.join('.') : String(next.bind),
            )) {
          next.default = structuredClone(planned.args[next.name])
        } else if (negativeSlot && next.name === negativeSlot.name && typeof overrides.negative === 'string') {
          next.default = overrides.negative
        }
        return next
      })
      schema = {...originalSchema, vars}
      parameters = publicParameterCapabilities(planned.slots)
    }

    if (!isRecord(workflow) || !Object.keys(workflow).length) throw Error('工作流图无效，不能另存')
    const sourceMeta = isRecord(entry.meta) ? structuredClone(entry.meta) : {}
    const meta = {
      ...sourceMeta,
      enabled: true,
      title: name,
      savedFrom: sourceId,
    }
    if (typeof data.description === 'string') {
      const description = data.description.trim()
      if (description.length > 400 || CONTROL.test(description)) throw Error('工作流说明最多 400 字且不能包含控制字符')
      if (description) meta.description = description
    }
    meta.savedConfig = {
      ...(finiteNumber(overrides.width) !== null ? {width: overrides.width} : {}),
      ...(finiteNumber(overrides.height) !== null ? {height: overrides.height} : {}),
      ...(finiteNumber(overrides.steps) !== null ? {steps: overrides.steps} : {}),
      ...(Object.hasOwn(overrides, 'modelSelection') || overrides.loras !== undefined
        ? {modelFrozen: true}
        : {}),
      ...(overrides.loras !== undefined ? {manualLoras: true} : {}),
    }

    let reserved = false
    try {
      let fd
      try {
        fd = fs.openSync(targetPaths.workflow, 'wx')
      } catch (error) {
        if (error?.code === 'EEXIST') throw Error('已存在同名工作流，请更换名称；不会覆盖已有模板')
        throw error
      }
      reserved = true
      try {
        fs.writeFileSync(fd, `${JSON.stringify(workflow, null, 2)}\n`, 'utf8')
      } finally {
        fs.closeSync(fd)
      }
      writeSchema(dir, id, schema)
      writeMeta(dir, id, meta)
    } catch (error) {
      if (reserved) {
        for (const file of [targetPaths.workflow, targetPaths.schema, targetPaths.meta]) {
          try { fs.unlinkSync(file) } catch {}
        }
      }
      if (typeof error?.message === 'string' && error.message.startsWith('已存在同名工作流')) throw error
      throw Error('工作流写入失败，未覆盖已有模板')
    }
    const saved = readEntry(dir, id)
    if (!saved) throw Error('另存完成但无法读回工作流，请检查模板格式')
    return {
      ok: true,
      ...publicWorkflow(saved, id, {sourceId, preservedSource: true, parameters}),
      hash: hashWorkflow(workflow),
    }
  }

  async function run(data) {
    if (!isRecord(data)) throw Error('操作请求无效')
    if (data.action === 'capabilities') return capabilities(data)
    if (data.action === 'prompt-check') return promptCheck(data)
    if (data.action === 'save-workflow') return saveWorkflow(data)
    throw Error('未知创作操作')
  }

  return {
    async handle(data) {
      try {
        return await run(data)
      } catch (error) {
        throw sanitizeError(error, root, workflows, '创作操作失败，请核对输入后重试')
      }
    },
    close() {},
  }
}
