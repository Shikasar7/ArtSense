import { adaptProfiles } from './c2-adapt.mjs'
import { accelerationVerdict } from './b3-plan.mjs'
// 步数与「Turbo 底模」两个规则必须和后端规划共用同一份实现：
// 前端档案自己再写一遍正则，就会出现「网页说 8 步、后端实际 24 步」的分叉（B-09/B-10）。
import { FAMILY_STEP_PROFILE, isTurboBaseName } from './b2-lora-adapt.mjs'

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const PLACEHOLDER = /\{\{[^{}]+\}\}/
const FAMILY = /^[a-z][a-z0-9_-]{0,63}$/i
const PARAMETER_KEYS = Object.freeze(['width', 'height', 'steps'])
const PARAMETER_ALIASES = Object.freeze({
  width: Object.freeze(['width', 'image_width', 'latent_width']),
  height: Object.freeze(['height', 'image_height', 'latent_height']),
  steps: Object.freeze(['steps', 'ks_steps', 'sample_steps']),
})
const ACCELERATOR_WORD = '(?:accelerat(?:or|ed|ion)|(?:4|6|8)[-_ ]?steps?[-_ ]?lora|4[-_ ]?step|four[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora|schnell)'
const ACCELERATOR_NAME = new RegExp(`(?:^|[^a-z0-9])(?:${ACCELERATOR_WORD})(?=$|[^a-z0-9])|加速`, 'i')
const ACCELERATOR_TAG = new RegExp(`^(?:${ACCELERATOR_WORD}|加速|加速件|加速底模|加速组件|加速lora)$`, 'i')
const ACCELERATOR_CLASS = ACCELERATOR_NAME
const ACCELERATOR_WORKFLOW = ACCELERATOR_NAME
const BASE_LOADERS = new Map([
  ['CheckpointLoaderSimple', 'ckpt_name'],
  ['UNETLoader', 'unet_name'],
])
// 整串锚定：`-16:9` 与 `1e3:2` 不是比例，不能被截成 16:9 / 3:2。
// 预置模板的 ResolutionSelector 用的是「3:4 (Portrait Standard)」这种带括注的写法，
// 所以只额外允许末尾一个括号说明，其余字符一律不接受。
const ASPECT_RATIO = /^(\d+(?:\.\d+)?)\s*[:：/]\s*(\d+(?:\.\d+)?)\s*(?:[（(][^（()）]*[)）])?$/

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function own(value, key) {
  return isRecord(value) && Object.prototype.hasOwnProperty.call(value, key)
}

function normalized(value) {
  return typeof value === 'string' ? value.trim().normalize('NFC').toLowerCase() : ''
}

function safeText(value, max = 240) {
  if (typeof value !== 'string') return ''
  const text = value.trim().normalize('NFC')
  if (!text || text.length > max || CONTROL.test(text)) return ''
  return text
}

function safeWorkflowId(value) {
  const text = safeText(value, 200)
  if (!text) return ''
  const slashed = text.replace(/\\/g, '/')
  if (slashed.startsWith('/') || /^[a-z]:\//i.test(slashed)) return ''
  if (slashed.split('/').some(part => part === '.' || part === '..')) return ''
  return text
}

function safeBaseId(value) {
  const text = safeText(value, 128)
  if (!text || /[\\/]/.test(text)) return ''
  return text
}

function safeFamily(value) {
  const text = safeText(value, 64)
  if (!text || !FAMILY.test(text) || text.toLowerCase() === 'unknown') return ''
  return text
}

function safeModelName(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || CONTROL.test(value) || PLACEHOLDER.test(value)) return ''
  const name = value.trim().replace(/\\/g, '/')
  if (name.startsWith('/') || /^[a-z]:\//i.test(name) || /^[a-z][a-z0-9+.-]*:\/\//i.test(name)) return ''
  const parts = name.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) return ''
  return name
}

function modelNameKey(value) {
  const name = safeModelName(value)
  return name ? name.toLowerCase() : ''
}

function publicReason(value, fallback) {
  const text = safeText(value, 180)
  if (!text || /[\\/]/.test(text) || /(?:^|[^a-z])[a-z]:/i.test(text) || /:\/\//.test(text) || text.includes('..')) return fallback
  return text
}

function finiteInteger(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) return null
  if (value < min || value > max) return null
  return Object.is(value, -0) ? 0 : value
}

function numericValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) {
    const number = Number(value.trim())
    return Number.isFinite(number) ? number : null
  }
  return null
}

function normalizedMultiple(value) {
  const number = numericValue(value)
  if (number === null || number < 1 || number > 2048) return null
  return Math.max(8, Math.round(number))
}

function linkSource(value) {
  if (!Array.isArray(value) || value.length !== 2) return null
  if (typeof value[0] !== 'string' && typeof value[0] !== 'number') return null
  if (!Number.isInteger(value[1]) || value[1] < 0) return null
  return String(value[0])
}

function isOutputNode(node) {
  const classType = typeof node?.class_type === 'string' ? node.class_type : ''
  if (!classType) return false
  if (/loader|encode|sampler|conditioning|lora|vae|clip/i.test(classType)
    && !/save|preview|combine|output/i.test(classType)) return false
  return true
}

function activeGraphNodes(graph) {
  if (!isRecord(graph)) return []
  const entries = Object.entries(graph)
    .filter(([, node]) => isRecord(node) && typeof node.class_type === 'string' && isRecord(node.inputs))
    .map(([id, node]) => ({ id: String(id), node }))
  if (!entries.length) return []
  const referenced = new Set()
  for (const { node } of entries) {
    for (const value of Object.values(node.inputs)) {
      const source = linkSource(value)
      if (source !== null) referenced.add(source)
    }
  }
  const terminals = entries.filter(({ id }) => !referenced.has(id))
  let roots = terminals.filter(({ node }) => isOutputNode(node))
  if (!roots.length) roots = terminals
  if (!roots.length) return entries
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  const visited = new Set()
  const queue = roots.map(entry => entry.id)
  while (queue.length) {
    const id = queue.shift()
    if (!id || visited.has(id)) continue
    const entry = byId.get(id)
    if (!entry) continue
    visited.add(id)
    for (const value of Object.values(entry.node.inputs)) {
      const source = linkSource(value)
      if (source !== null && byId.has(source) && !visited.has(source)) queue.push(source)
    }
  }
  return entries.filter(({ id }) => visited.has(id))
}

function bindInputNames(slot) {
  const target = slot?.bind
  const targets = Array.isArray(target) ? target : target === undefined ? [] : [target]
  const names = []
  for (const item of targets) {
    if (typeof item !== 'string') continue
    const parts = item.split('.')
    if (parts.length === 3 && parts[1] === 'inputs') names.push(normalized(parts[2]))
  }
  return names
}

function slotMatchesParameter(slot, key) {
  const aliases = PARAMETER_ALIASES[key]
  if (!slot || !aliases) return false
  if (aliases.includes(normalized(slot.name))) return true
  return bindInputNames(slot).some(name => aliases.includes(name))
}

function resolveParameterSlot(slots, key) {
  const list = Array.isArray(slots) ? slots : []
  const aliases = PARAMETER_ALIASES[key]
  const matches = list.filter(slot => slotMatchesParameter(slot, key))
  const numeric = matches.filter(slot => slot?.type === 'number')
  if (!numeric.length) return null
  let candidates = numeric.filter(slot => aliases.includes(normalized(slot.name)))
  if (!candidates.length) candidates = numeric
  if (candidates.length > 1) {
    const exact = candidates.filter(slot => normalized(slot.name) === key)
    if (exact.length === 1) candidates = exact
  }
  return candidates.length === 1 ? candidates[0] : null
}

function slotDefault(slot, key) {
  if (!slot) return null
  const number = numericValue(slot.default)
  if (number === null || !Number.isInteger(number)) return null
  if (key === 'steps') return finiteInteger(number, 1, 10000)
  return finiteInteger(number, 1, 16384)
}

function inputNumber(inputs, aliases) {
  if (!isRecord(inputs)) return null
  const byName = new Map(Object.entries(inputs).map(([key, value]) => [normalized(key), value]))
  for (const alias of aliases) {
    const value = byName.get(alias)
    const number = numericValue(value)
    if (number !== null) return number
  }
  return null
}

function isLatentImageNode(node) {
  const classType = typeof node?.class_type === 'string' ? node.class_type : ''
  return /^(?:EmptyFlux2LatentImage|EmptyLatentImage)$/i.test(classType)
    || /^Empty.*Latent.*Image$/i.test(classType)
}

function isResolutionSelectorNode(node) {
  return /ResolutionSelector/i.test(typeof node?.class_type === 'string' ? node.class_type : '')
}

export function aspectRatioOf(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  const match = ASPECT_RATIO.exec(text)
  if (!match) return null
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  return [width, height]
}

function megapixelsOf(value) {
  const number = numericValue(value)
  if (number === null || number <= 0 || number > 64) return null
  return number
}

function resolutionFor(aspect, megapixels, multiple) {
  if (!Array.isArray(aspect) || aspect.length !== 2) return null
  const aspectRatio = aspect[0] / aspect[1]
  const area = megapixels * 1000000
  const minSide = Math.max(256, multiple)
  const maxSide = Math.min(4096, Math.floor(4096 / multiple) * multiple)
  if (!Number.isFinite(aspectRatio) || aspectRatio <= 0 || !Number.isFinite(area) || area <= 0 || maxSide < minSide) return null
  const idealWidth = Math.sqrt(area * aspectRatio)
  const idealHeight = Math.sqrt(area / aspectRatio)
  let best = null
  let cost = Infinity
  for (let widthStep = -4; widthStep <= 4; widthStep += 1) {
    for (let heightStep = -4; heightStep <= 4; heightStep += 1) {
      const width = multiple * (Math.round(idealWidth / multiple) + widthStep)
      const height = multiple * (Math.round(idealHeight / multiple) + heightStep)
      if (width < minSide || height < minSide || width > maxSide || height > maxSide) continue
      const ratioError = Math.log((width / height) / aspectRatio)
      const areaError = Math.log((width * height) / area)
      const score = 3 * ratioError * ratioError + areaError * areaError
      if (score < cost) {
        best = [width, height]
        cost = score
      }
    }
  }
  return best
}

function selectorResolution(active, graph) {
  const selectors = active.filter(({ node }) => isResolutionSelectorNode(node))
  const latentNodes = active.filter(({ node }) => isLatentImageNode(node))
  if (!selectors.length) return { width: null, height: null, multiple: null, selectorFound: false }
  if (latentNodes.length !== 1) return { width: null, height: null, multiple: null, selectorFound: true }
  const latent = latentNodes[0]
  const widthLink = latent.node.inputs.width
  const heightLink = latent.node.inputs.height
  if (!Array.isArray(widthLink) || !Array.isArray(heightLink)
    || widthLink.length !== 2 || heightLink.length !== 2
    || String(widthLink[0]) !== String(heightLink[0])
    || widthLink[1] !== 0 || heightLink[1] !== 1) {
    return { width: null, height: null, multiple: null, selectorFound: true }
  }
  const selectorId = String(widthLink[0])
  const chosen = selectors.find(({ id }) => id === selectorId)
  if (!chosen || !graph[selectorId]) return { width: null, height: null, multiple: null, selectorFound: true }
  const references = active.flatMap(({ node }) => Object.values(node.inputs))
    .filter(value => Array.isArray(value) && String(value[0]) === selectorId)
  if (references.length !== 2) return { width: null, height: null, multiple: null, selectorFound: true }

  const inputs = chosen.node.inputs
  const aspectValue = inputs.aspect_ratio ?? inputs.ratio ?? inputs.aspect
  const mpValue = inputs.megapixels ?? inputs.megapixel ?? inputs.mp
  const multipleRaw = inputs.multiple ?? inputs.multiple_of ?? inputs.round_to
  const multiple = normalizedMultiple(multipleRaw)
  const aspect = aspectRatioOf(typeof aspectValue === 'string' ? aspectValue : '')
  const megapixels = megapixelsOf(mpValue)
  const dimensions = aspect && megapixels !== null ? resolutionFor(aspect, megapixels, multiple ?? 8) : null
  return {
    width: dimensions ? dimensions[0] : null,
    height: dimensions ? dimensions[1] : null,
    multiple,
    selectorFound: true,
  }
}

function latentResolution(active) {
  const pairs = []
  const multiples = []
  for (const { node } of active) {
    if (!isLatentImageNode(node)) continue
    const multiple = normalizedMultiple(node.inputs.multiple ?? node.inputs.multiple_of ?? node.inputs.round_to)
    if (multiple !== null) multiples.push(multiple)
    const width = inputNumber(node.inputs, ['width', 'image_width', 'latent_width'])
    const height = inputNumber(node.inputs, ['height', 'image_height', 'latent_height'])
    const w = finiteInteger(width, 1, 16384)
    const h = finiteInteger(height, 1, 16384)
    if (w !== null && h !== null) pairs.push([w, h])
  }
  const unique = [...new Map(pairs.map(pair => [pair.join('x'), pair])).values()]
  const uniqueMultiples = [...new Set(multiples)]
  return {
    width: unique.length === 1 ? unique[0][0] : null,
    height: unique.length === 1 ? unique[0][1] : null,
    multiple: uniqueMultiples.length === 1 ? uniqueMultiples[0] : null,
  }
}

function graphSteps(active) {
  const samplerValues = []
  const allValues = []
  for (const { node } of active) {
    const classType = typeof node.class_type === 'string' ? node.class_type : ''
    const raw = inputNumber(node.inputs, PARAMETER_ALIASES.steps)
    const steps = finiteInteger(raw, 1, 10000)
    if (steps === null) continue
    allValues.push(steps)
    if (/sampler|scheduler|sigma/i.test(classType)) samplerValues.push(steps)
  }
  const source = samplerValues.length ? samplerValues : allValues
  const unique = [...new Set(source)]
  return unique.length === 1 ? unique[0] : null
}

function samplerSteps(active) {
  const values = []
  for (const { node } of active) {
    const classType = typeof node.class_type === 'string' ? node.class_type : ''
    if (!/sampler/i.test(classType)) continue
    const raw = inputNumber(node.inputs, PARAMETER_ALIASES.steps)
    const steps = finiteInteger(raw, 1, 10000)
    if (steps !== null) values.push(steps)
  }
  const unique = [...new Set(values)]
  return unique.length === 1 ? unique[0] : null
}

function extractBaseLoader(active) {
  const found = []
  for (const { node } of active) {
    const field = BASE_LOADERS.get(node.class_type)
    if (!field) continue
    const raw = node.inputs[field]
    const name = safeModelName(raw)
    if (!name) return null
    found.push({ className: node.class_type, name, key: modelNameKey(name) })
  }
  const uniqueNames = [...new Map(found.map(item => [item.key, item])).values()]
  const uniqueClasses = new Set(found.map(item => item.className))
  if (uniqueNames.length !== 1 || uniqueClasses.size !== 1) return null
  return uniqueNames[0]
}

function baseModelAcceleration(model) {
  const role = typeof model.knowledge?.role === 'string' ? model.knowledge.role : ''
  if (/加速|accelerator/i.test(role)) return true
  if (Array.isArray(model.tags) && model.tags.some(tag => typeof tag === 'string' && ACCELERATOR_TAG.test(tag.trim()))) return true
  const leaf = model.name.replace(/\\/g, '/').split('/').pop() ?? ''
  return ACCELERATOR_NAME.test(leaf)
}

/**
 * 底模本身是否算「原生加速底模」：直接复用后端 `isTurboBaseName`。
 * c2-profiles 以前自己用加速词命中底模文件名，于是 `schnell` 底模在网页被判成
 * 加速、后端 `templateAcceleration`/`graphAcceleration` 却判成原生（B-09 分叉）。
 */
function baseIsTurbo(model) {
  return typeof model?.name === 'string' && isTurboBaseName(model.name)
}

/**
 * 采样步数：与 `b3-plan` 的 `templateAcceleration` 用完全相同的公式与同一份
 * 系列步数表（`FAMILY_STEP_PROFILE`）。加速成立才用图里写死的加速步数，否则
 * 回退该架构的常规步数（`profile.regular`）——加速件缺失时后端 `prepare`
 * 就是这样执行的，网页档案必须报同一个数字（B-09 的残留）。
 */
function steppedProfile({ family, accelerated, graphSteps, slotSteps }) {
  const profile = FAMILY_STEP_PROFILE[family] ?? null
  const chosen = accelerated
    ? (graphSteps ?? slotSteps ?? profile?.accelerated ?? null)
    : (profile?.regular ?? graphSteps ?? slotSteps ?? null)
  return { steps: chosen, profile }
}

function baseAccelerationLabel(model) {
  const leaf = (model.name.replace(/\\/g, '/').split('/').pop() ?? '').toLowerCase()
  if (/turbo/.test(leaf)) return '原生 Turbo 加速'
  if (/schnell/.test(leaf)) return '原生 Schnell 加速'
  if (/lightning/.test(leaf)) return '原生 Lightning 加速'
  if (/dmd/.test(leaf)) return '原生 DMD 加速'
  if (/lcm/.test(leaf)) return '原生 LCM 加速'
  return '原生加速底模'
}

function indexModels(models) {
  const bases = new Map()
  const loras = new Map()
  for (const model of Array.isArray(models) ? models : []) {
    if (!isRecord(model)) continue
    const id = safeBaseId(model.id)
    const name = safeModelName(model.name)
    const family = safeFamily(model.family)
    if (!id || !name || !family || (model.kind !== 'base' && model.kind !== 'lora')) continue
    const role = typeof model.knowledge?.role === 'string'
      ? model.knowledge.role
      : typeof model.role === 'string' ? model.role : ''
    if (family.toLowerCase() === 'seedvr2' || /upscal|放大|seedvr/i.test(role)
      || /seed[\s_.-]*vr[\s_.-]*2(?!\d)/i.test(name)) continue
    const key = modelNameKey(name)
    const row = {
      id,
      name,
      family,
      kind: model.kind,
      available: model.available === true,
      tags: Array.isArray(model.tags) ? model.tags.filter(tag => typeof tag === 'string') : [],
      knowledge: isRecord(model.knowledge) ? model.knowledge : null,
    }
    const target = model.kind === 'base' ? bases : loras
    const bucket = target.get(key) ?? new Map()
    const conflictKey = `${id}:conflict`
    if (bucket.has(conflictKey)) {
      target.set(key, bucket)
      continue
    }
    const prior = bucket.get(id)
    if (!prior) bucket.set(id, row)
    else if (prior.family !== row.family || prior.available !== row.available || prior.kind !== row.kind) {
      bucket.delete(id)
      bucket.set(conflictKey, row)
    }
    target.set(key, bucket)
  }
  return { bases, loras }
}

function uniqueModels(bucket) {
  if (!bucket) return []
  const rows = [...bucket.entries()]
    .filter(([id]) => !id.endsWith(':conflict'))
    .map(([, model]) => model)
  return rows
}

function isEnabledLoraName(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (!text || /^none$/i.test(text) || PLACEHOLDER.test(text)) return false
  return Boolean(safeModelName(text))
}

function loaderLoras(active) {
  const found = []
  for (const { node } of active) {
    const classType = node.class_type
    const inputs = node.inputs
    if (classType === 'LoraLoader') {
      if (isEnabledLoraName(inputs.lora_name)) {
        found.push({ name: inputs.lora_name.trim(), classType })
      }
      continue
    }
    if (classType !== 'JosiaLoraStack' || inputs.total_switch !== true) continue
    const count = finiteInteger(inputs.lora_count, 0, 10)
    if (count === null) continue
    for (let index = 1; index <= count; index += 1) {
      if (inputs[`lora_switch_${index}`] !== true) continue
      const name = inputs[`lora_name_${index}`]
      if (isEnabledLoraName(name)) found.push({ name: name.trim(), classType })
    }
  }
  return found
}

function accelerationClassNodes(active) {
  return active.filter(({ node }) => {
    const classType = node.class_type
    if (classType === 'LoraLoader' || classType === 'JosiaLoraStack') return false
    if (/ResolutionSelector|Empty.*Latent/i.test(classType)) return false
    return ACCELERATOR_CLASS.test(classType)
  })
}

function classifyLoraAcceleration(name, loras, baseFamily) {
  const key = modelNameKey(name)
  const matches = uniqueModels(loras.get(key))
  const leaf = name.replace(/\\/g, '/').split('/').pop() ?? ''
  const looksAccelerated = ACCELERATOR_NAME.test(leaf)
  const modelAccelerated = matches.length === 1 && baseModelAcceleration(matches[0])
  if (!looksAccelerated && !modelAccelerated) return null
  if (matches.length === 0) return { verified: false, reason: '加速组件未核实' }
  if (matches.length > 1) return { verified: false, reason: '加速组件身份不明确' }
  const model = matches[0]
  if (!model.available) return { verified: false, reason: '加速组件不可用' }
  if (model.family !== baseFamily) return { verified: false, reason: '加速组件架构不兼容' }
  return { verified: true, reason: '' }
}

function workflowSizeAndMultiple(slots, active, slotWidth, slotHeight) {
  const selected = selectorResolution(active, Object.fromEntries(active.map(({ id, node }) => [id, node])))
  const latent = latentResolution(active)
  const slotMultiple = normalizedMultiple(resolveParameterSlot(slots, 'width')?.step)
    ?? normalizedMultiple(resolveParameterSlot(slots, 'height')?.step)
  const multiple = selected.multiple ?? latent.multiple ?? slotMultiple ?? null
  const width = slotWidth ?? selected.width ?? latent.width
  const height = slotHeight ?? selected.height ?? latent.height
  return { width, height, multiple }
}

function parameterCapabilities(template, slots, multiple) {
  const supplied = isRecord(template.parameters) ? template.parameters : null
  const output = {}
  for (const key of PARAMETER_KEYS) {
    const declared = isRecord(supplied?.[key]) ? supplied[key] : null
    const derived = Boolean(resolveParameterSlot(slots, key))
    const supported = typeof declared?.supported === 'boolean' ? declared.supported : derived
    const reason = supported
      ? ''
      : publicReason(declared?.reason, '模板不支持写入该参数')
    const entry = { supported, reason }
    if (key === 'width' || key === 'height') {
      const suppliedMultiple = normalizedMultiple(declared?.multiple)
        ?? normalizedMultiple(supplied?.multiple)
      entry.multiple = multiple ?? suppliedMultiple ?? 8
    }
    output[key] = entry
  }
  return output
}

function successfulJobIndex(successfulJobs) {
  const index = new Map()
  for (const job of Array.isArray(successfulJobs) ? successfulJobs : []) {
    if (!isRecord(job) || !Array.isArray(job.images) || !job.images.length) continue
    if (job.error !== undefined || job.uncertain === true || job.end === null) continue
    const template = safeWorkflowId(job.template)
    const hash = safeText(job.workflowHash, 128)
    if (!template || !hash) continue
    const key = `${template}\0${hash}`
    const rows = index.get(key) ?? []
    rows.push(job)
    index.set(key, rows)
  }
  return index
}

function jobBaseMatches(job, baseId) {
  if (!own(job, 'modelSelection') || job.modelSelection === undefined || job.modelSelection === null) return true
  if (!isRecord(job.modelSelection)) return false
  const selectedBase = job.modelSelection.baseId
  if (selectedBase === undefined || selectedBase === null) return true
  if (typeof selectedBase !== 'string') return false
  if (!selectedBase.trim()) return true
  return selectedBase === baseId
}

function jobHasEnabledAccelerator(job, acceleratorName) {
  if (!Array.isArray(job.loras)) return false
  const target = modelNameKey(acceleratorName)
  if (!target) return false
  return job.loras.some(item => isRecord(item)
    && item.enabled === true
    && modelNameKey(item.name) === target)
}

function hasFixedCombinationHistory(jobs, baseId, acceleratorName) {
  return jobs.some(job => jobBaseMatches(job, baseId)
    && jobHasEnabledAccelerator(job, acceleratorName))
}

function accelerationState({
  active,
  base,
  loraIndex,
  template,
  entry,
  steps,
  samplerStepValue,
  successfulJobs,
}) {
  const baseTurbo = baseIsTurbo(base)
  const componentStates = loaderLoras(active)
    .map(component => {
      const state = classifyLoraAcceleration(component.name, loraIndex, base.family)
      return state ? { ...state, ...component } : null
    })
    .filter(Boolean)
  const classNodes = accelerationClassNodes(active)
  const workflowText = [
    template.id,
    entry?.surface?.title,
    entry?.meta?.title,
  ].filter(value => typeof value === 'string').join(' ')
  const dedicated = ACCELERATOR_WORKFLOW.test(workflowText)
    && steps !== null
    && steps > 0
    && steps <= 12

  const unverified = componentStates.filter(item => !item.verified)
  const verifiedCount = componentStates.length - unverified.length
  const classCount = classNodes.length
  const componentMechanisms = verifiedCount + classCount
  if (unverified.length) {
    // 与规划共用加速口径（accelerationVerdict）：原生 Turbo 底模本身就是加速，
    // 不因模板里的加速件未核实而把整份档案改口成"不可用"。
    const verdict = accelerationVerdict({
      baseTurbo, acceleratorCount: componentMechanisms, missingCount: unverified.length,
    })
    return verdict.accelerated
      ? {accelerated: true, acceleration: verdict.acceleration}
      : {accelerated: false, acceleration: unverified[0].reason}
  }
  const fixedCombination = baseTurbo
    && verifiedCount === 1
    && classCount === 0
    && componentStates[0].classType === 'JosiaLoraStack'
    && steps !== null
    && hasFixedCombinationHistory(successfulJobs, base.id, componentStates[0].name)
  if (fixedCombination) {
    return {
      accelerated: true,
      acceleration: `已出图的固定组合 · ${steps} 步`,
    }
  }
  // 加速冲突与「Turbo 底模 + 加速件」统一走共享判定，和 b3-plan 的规划结论一致：
  // 出厂模板的 Turbo 底模 + 4/8 步加速件只算一次加速，不再判成「重复加速配置」，
  // 否则前端会过滤掉模板而后端照样选中它（B-09）。
  const verdict = accelerationVerdict({ baseTurbo, acceleratorCount: componentMechanisms })
  if (verdict.conflict) return { accelerated: false, acceleration: verdict.acceleration }
  if (baseTurbo && componentMechanisms > 0) {
    return { accelerated: true, acceleration: verdict.acceleration }
  }
  if (/-8step$/i.test(template.id) && steps === 8 && samplerStepValue === 8) {
    return { accelerated: true, acceleration: '专属8步工作流' }
  }
  if (baseTurbo) return { accelerated: true, acceleration: baseAccelerationLabel(base) }
  if (verifiedCount === 1 || classCount === 1) {
    return {
      accelerated: true,
      acceleration: steps !== null ? `内置 ${steps} 步加速` : '内置加速组件',
    }
  }
  if (dedicated) {
    return {
      accelerated: true,
      acceleration: steps !== null ? `专属 ${steps} 步加速工作流` : '专属加速工作流',
    }
  }
  return { accelerated: false, acceleration: '原生' }
}

export function buildProfiles({ templates, models, successfulJobs = [], adapt = false } = {}) {
  const list = Array.isArray(templates) ? templates : []
  const modelIndex = indexModels(models)
  const successfulIndex = successfulJobIndex(successfulJobs)
  const profiles = []
  const seen = new Set()
  for (const template of list) {
    if (!isRecord(template) || template.ready !== true || !isRecord(template.entry)) continue
    const id = safeWorkflowId(template.id)
    const hash = safeText(template.hash ?? template.entry?.surface?.workflowHash, 128)
    const entry = template.entry
    const graph = entry.workflow
    const slots = Array.isArray(entry.surface?.inputs) ? entry.surface.inputs : []
    if (!id || !hash || entry.surface?.enabled === false || !isRecord(graph)) continue

    const active = activeGraphNodes(graph)
    const loader = extractBaseLoader(active)
    if (!loader) continue
    const baseMatches = uniqueModels(modelIndex.bases.get(loader.key))
      .filter(model => model.available)
    if (baseMatches.length !== 1) continue
    const base = baseMatches[0]

    const widthSlot = resolveParameterSlot(slots, 'width')
    const heightSlot = resolveParameterSlot(slots, 'height')
    const stepsSlot = resolveParameterSlot(slots, 'steps')
    const slotWidth = slotDefault(widthSlot, 'width')
    const slotHeight = slotDefault(heightSlot, 'height')
    const slotSteps = slotDefault(stepsSlot, 'steps')
    const resolution = workflowSizeAndMultiple(slots, active, slotWidth, slotHeight)
    const width = finiteInteger(resolution.width, 1, 16384)
    const height = finiteInteger(resolution.height, 1, 16384)
    const graphStepValue = graphSteps(active)
    const samplerStepValue = samplerSteps(active)
    // 模板静态步数只用于「专属 N 步工作流」这类启发式判定；真正对外汇报的
    // 步数要等加速结论出来后，再按与后端同一公式结算（见 steppedProfile）。
    const templateSteps = slotSteps ?? graphStepValue
    const parameters = parameterCapabilities(template, slots, resolution.multiple)
    const acceleration = accelerationState({
      active,
      base,
      loraIndex: modelIndex.loras,
      template,
      entry,
      steps: templateSteps,
      samplerStepValue,
      successfulJobs: successfulIndex.get(`${id}\0${hash}`) ?? [],
    })
    // 已适配成本机版本的模板，图里就是真正要提交的步数，不再按系列表推算。
    const steps = steppedProfile({
      family: base.family,
      accelerated: acceleration.accelerated === true || template.localized === true,
      graphSteps: graphStepValue,
      slotSteps,
    }).steps
    const key = `${id}\0${hash}`
    if (seen.has(key)) continue
    seen.add(key)
    profiles.push({
      id,
      hash,
      baseId: base.id,
      baseName: base.name,
      family: base.family,
      steps,
      width,
      height,
      accelerated: acceleration.accelerated,
      acceleration: acceleration.acceleration,
      parameters,
    })
  }
  return adapt
    ? [...profiles, ...adaptProfiles({ profiles, models, templates })]
    : profiles
}
