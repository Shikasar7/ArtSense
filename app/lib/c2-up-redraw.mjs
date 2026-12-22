import fs from 'node:fs'
import path from 'node:path'
import {
  applyVariables,
  buildSurface,
  detectFormat,
  isSafeWorkflowId,
} from '../engine/workflow.js'
import { readEmbeddedRecipeFromBuffer } from './pngmeta.mjs'
import { imageInputName, preferredScaleMethod } from './c2-up-comfy.mjs'
import { exposeSize } from './c2-size.mjs'

const RECIPE_SCHEMA = 'dsh_sop_recipe/v1'
const MAX_JOBS_BYTES = 32 * 1024 * 1024
const MAX_TEMPLATE_BYTES = 16 * 1024 * 1024
const REDRAW_MIN_DENOISE = 0.18
const REDRAW_MAX_DENOISE = 0.25
const REDRAW_DEFAULT_DENOISE = 0.22
const REDRAW_MAX_PIXELS = 8_000_000
const REDRAW_MAX_SIDE = 4096
const REDRAW_MULTIPLE = 8
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const PLACEHOLDER = /\{\{[^{}]+\}\}/
const EMPTY_LATENT = /^(?:Empty.*Latent.*Image|EmptyLatentImage)$/i
const DECODER_CLASSES = new Set(['VAEDecode', 'VAEDecodeTiled'])
const MODEL_CLASSES = new Set([
  'CheckpointLoaderSimple',
  'UNETLoader',
  'LoraLoader',
  'JosiaLoraStack',
])
const SAMPLER_CLASSES = new Set([
  'KSampler',
  'KSamplerAdvanced',
  'SamplerCustom',
  'SamplerCustomAdvanced',
])

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function isWithin(base, target) {
  const relative = path.relative(path.resolve(base), path.resolve(target))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function isLink(value) {
  return Array.isArray(value) && value.length === 2
    && (typeof value[0] === 'string' || typeof value[0] === 'number')
    && Number.isInteger(value[1]) && value[1] >= 0
}

function linkTarget(value) {
  return isLink(value) ? String(value[0]) : ''
}

function integerValue(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null
  return value
}

function numericValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return null
}

function sameNumber(value, expected) {
  const actual = numericValue(value)
  return actual !== null && actual === expected
}

function trustedJson(root, file, label, maxBytes) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !isWithin(root, file)) {
    throw Error(`${label}不在 Studio 数据目录内`)
  }
  let stat
  try {
    stat = fs.lstatSync(file)
  } catch {
    throw Error(`${label}不存在，无法高清重绘`)
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw Error(`${label}不是受信文件，无法高清重绘`)
  }
  if (stat.size < 1 || stat.size > maxBytes) {
    throw Error(`${label}大小异常，无法高清重绘`)
  }
  const realRoot = fs.realpathSync(root)
  const realFile = fs.realpathSync(file)
  if (!isWithin(realRoot, realFile)) throw Error(`${label}路径越界`)
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(realFile, 'utf8'))
  } catch {
    throw Error(`${label}不是合法 JSON，无法高清重绘`)
  }
  return parsed
}

function optionalTrustedJson(root, file, label, maxBytes) {
  try {
    fs.lstatSync(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  return trustedJson(root, file, label, maxBytes)
}

function readStudioJob(root, imageId) {
  const jobs = trustedJson(
    root,
    path.join(root, 'jobs.json'),
    'Studio 任务记录',
    MAX_JOBS_BYTES,
  )
  if (!Array.isArray(jobs)) throw Error('Studio 任务记录格式无效，无法安全还原原始工作流')
  const matches = []
  for (const job of jobs) {
    if (!isRecord(job) || !Array.isArray(job.images)) continue
    for (const image of job.images) {
      if (isRecord(image) && image.image_id === imageId) matches.push({ job, image })
    }
  }
  if (matches.length === 0) {
    throw Error('找不到该 Studio 图片对应的原始任务记录，无法高清重绘')
  }
  if (matches.length > 1) {
    throw Error('Studio 任务记录中存在多个匹配项，无法安全还原原始工作流')
  }
  return matches[0]
}

function readTemplate(root, templateId) {
  if (typeof templateId !== 'string' || !isSafeWorkflowId(templateId)) {
    throw Error('原始工作流模板编号无效，无法高清重绘')
  }
  const workflows = path.join(root, 'workflows')
  if (!isWithin(root, workflows)) throw Error('工作流目录越界')
  if (fs.existsSync(workflows)) {
    const realRoot = fs.realpathSync(root)
    const realWorkflows = fs.realpathSync(workflows)
    if (!isWithin(realRoot, realWorkflows)) throw Error('工作流目录越出 Studio 数据目录')
  }
  const workflow = trustedJson(
    root,
    path.join(workflows, `${templateId}.json`),
    '原始工作流模板',
    MAX_TEMPLATE_BYTES,
  )
  if (detectFormat(workflow) !== 'api') {
    throw Error('原始工作流模板不是有效的 API 工作流，无法高清重绘')
  }
  const schema = optionalTrustedJson(
    root,
    path.join(workflows, `${templateId}.schema.json`),
    '原始工作流参数模板',
    MAX_TEMPLATE_BYTES,
  )
  const meta = optionalTrustedJson(
    root,
    path.join(workflows, `${templateId}.meta.json`),
    '原始工作流元数据',
    MAX_TEMPLATE_BYTES,
  )
  let surface
  try {
    surface = buildSurface({ workflowId: templateId, workflow, schema, meta })
  } catch {
    throw Error('原始工作流参数模板无效，无法高清重绘')
  }
  return { workflow, schema, meta, surface }
}

function validateRecipe({ root, studioId, source, job, image, recipe }) {
  if (!isRecord(recipe) || recipe.schema !== RECIPE_SCHEMA) {
    throw Error('Studio 图片缺少可验证的 dsh_sop_recipe 内嵌配方，无法高清重绘')
  }
  if (recipe.image_id !== studioId) {
    throw Error('内嵌配方的作品编号与当前 Studio 图片不一致，无法高清重绘')
  }
  if (typeof image.batch_id !== 'string' || !image.batch_id || recipe.batch_id !== image.batch_id) {
    throw Error('内嵌配方的批次与任务记录不一致，无法高清重绘')
  }
  if (typeof job.template !== 'string' || !job.template) {
    throw Error('原始任务缺少工作流模板记录，无法高清重绘')
  }
  if (typeof job.workflowHash !== 'string' || !/^[0-9a-f]{64}$/i.test(job.workflowHash)) {
    throw Error('原始任务缺少有效的工作流哈希，无法高清重绘')
  }
  if (!isRecord(recipe.workflow) || !isRecord(recipe.generation) || !isRecord(recipe.generation.effective_vars)) {
    throw Error('内嵌配方缺少原始工作流或生成参数，无法高清重绘')
  }
  if (recipe.workflow.template_id !== job.template) {
    throw Error('内嵌配方的工作流模板与任务记录不一致，无法高清重绘')
  }
  if (recipe.workflow.workflow_hash !== job.workflowHash) {
    throw Error('内嵌配方的工作流哈希与任务记录不一致，无法高清重绘')
  }

  const template = readTemplate(root, job.template)
  if (template.surface.workflowHash !== job.workflowHash) {
    throw Error('原始工作流模板已变更，哈希不一致，无法高清重绘')
  }

  const generation = recipe.generation
  const vars = generation.effective_vars
  const hasJobPrompt = job.prompt !== undefined
  if (hasJobPrompt && (typeof job.prompt !== 'string' || !job.prompt)) {
    throw Error('原始任务缺少提示词记录，无法高清重绘')
  }
  if (typeof generation.prompt !== 'string' || !generation.prompt) {
    throw Error('原始任务缺少提示词记录，无法高清重绘')
  }
  const expectedPrompt = hasJobPrompt ? job.prompt : generation.prompt
  if (generation.prompt !== expectedPrompt || (Object.hasOwn(vars, 'prompt') && vars.prompt !== expectedPrompt)) {
    throw Error('原始任务与内嵌配方的提示词不一致，无法高清重绘')
  }

  const negative = typeof job.negative === 'string' ? job.negative : ''
  if (negative) {
    const values = ['negative', 'negative_prompt']
      .filter(key => Object.hasOwn(vars, key))
      .map(key => vars[key])
    if (generation.negative !== negative || values.some(value => value !== negative)) {
      throw Error('原始任务与内嵌配方的负面提示词不一致，无法高清重绘')
    }
  }

  const jobSeed = integerValue(job.seed)
  const imageSeed = image.seed === undefined ? jobSeed : integerValue(image.seed)
  if (jobSeed === null || imageSeed === null) {
    throw Error('原始任务缺少有效的随机种子记录，无法高清重绘')
  }
  if (!sameNumber(generation.seed, imageSeed)) {
    throw Error('原始任务与内嵌配方的随机种子不一致，无法高清重绘')
  }
  for (const key of ['seed', 'noise_seed']) {
    if (Object.hasOwn(vars, key) && vars[key] !== undefined && vars[key] !== null
      && !sameNumber(vars[key], imageSeed)) {
      throw Error('原始工作流参数中的随机种子与任务记录不一致，无法高清重绘')
    }
  }

  if (generation.width !== source.width || generation.height !== source.height) {
    throw Error('内嵌配方的原始尺寸与当前 Studio 图片不一致，无法高清重绘')
  }
  for (const [key, expected] of [['width', source.width], ['height', source.height]]) {
    if (job[key] !== undefined && integerValue(job[key]) !== expected) {
      throw Error(`原始任务的工作流${key === 'width' ? '宽度' : '高度'}与图片不一致，无法高清重绘`)
    }
    for (const alias of [key, `image_${key}`, `latent_${key}`]) {
      if (Object.hasOwn(vars, alias) && vars[alias] !== undefined && vars[alias] !== null
        && !sameNumber(vars[alias], expected)) {
        throw Error('原始工作流参数中的尺寸与图片不一致，无法高清重绘')
      }
    }
  }

  const jobSteps = job.steps === undefined ? null : integerValue(job.steps)
  if (job.steps !== undefined && jobSteps === null) {
    throw Error('原始任务的步数记录无效，无法高清重绘')
  }
  if (jobSteps !== null && generation.steps !== null && generation.steps !== undefined
    && !sameNumber(generation.steps, jobSteps)) {
    throw Error('原始任务与内嵌配方的步数不一致，无法高清重绘')
  }
  for (const alias of ['steps', 'ks_steps', 'sample_steps']) {
    if (Object.hasOwn(vars, alias) && vars[alias] !== undefined && vars[alias] !== null) {
      const steps = numericValue(vars[alias])
      if (steps === null) throw Error('原始工作流步数参数无效，无法高清重绘')
      if (jobSteps !== null && steps !== jobSteps) {
        throw Error('原始任务与内嵌配方的步数不一致，无法高清重绘')
      }
      if (generation.steps !== null && generation.steps !== undefined
        && !sameNumber(generation.steps, steps)) {
        throw Error('内嵌配方中的步数参数不一致，无法高清重绘')
      }
    }
  }

  for (const [key, aliases] of [
    ['cfg', ['cfg', 'ks_cfg']],
    ['sampler_name', ['sampler_name', 'ks_sampler_name']],
    ['scheduler', ['scheduler', 'ks_scheduler']],
    ['denoise', ['denoise']],
  ]) {
    const expected = generation[key]
    if (expected === null || expected === undefined) continue
    for (const alias of aliases) {
      if (!Object.hasOwn(vars, alias) || vars[alias] === undefined || vars[alias] === null) continue
      if (typeof expected === 'number') {
        if (!sameNumber(vars[alias], expected)) {
          throw Error(`内嵌配方的 ${key} 参数不一致，无法高清重绘`)
        }
      } else if (String(vars[alias]) !== String(expected)) {
        throw Error(`内嵌配方的 ${key} 参数不一致，无法高清重绘`)
      }
    }
  }

  return template
}

function assertNoPlaceholders(value, label = '原始工作流') {
  if (typeof value === 'string') {
    if (PLACEHOLDER.test(value)) throw Error(`${label}仍有未解析参数，无法高清重绘`)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoPlaceholders(item, label)
    return
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) assertNoPlaceholders(item, label)
  }
}

function projectModelSlots(entry, boundGraph) {
  const targetsOf = slot => (
    slot.bind === undefined ? [] : Array.isArray(slot.bind) ? slot.bind : [slot.bind]
  )
  const isModelTarget = target => {
    const parts = String(target).split('.')
    const node = parts.length === 3 && parts[1] === 'inputs' ? boundGraph[parts[0]] : null
    return Boolean(node && MODEL_CLASSES.has(node.class_type))
  }
  const slots = []
  for (const slot of entry.surface.inputs) {
    const targets = targetsOf(slot)
    if (!targets.some(isModelTarget)) {
      slots.push(structuredClone(slot))
      continue
    }
    const regular = targets.filter(target => !isModelTarget(target))
    if (regular.length) {
      slots.push({
        ...structuredClone(slot),
        bind: regular.length === 1 ? regular[0] : regular,
      })
    }
  }
  const names = new Set(slots.map(slot => slot.name))
  const originalNames = new Set(entry.surface.inputs.map(slot => slot.name))
  const added = new Set()
  for (const [nodeId, node] of Object.entries(boundGraph)) {
    if (!MODEL_CLASSES.has(node.class_type) || !node.inputs) continue
    for (const [key, value] of Object.entries(node.inputs)) {
      if (value === undefined) continue
      const linked = Array.isArray(value) && value.length === 2
        && (typeof value[0] === 'string' || typeof value[0] === 'number')
        && Number.isInteger(value[1])
      if (linked || !['string', 'number', 'boolean'].includes(typeof value)) continue
      let preferred = node.class_type === 'LoraLoader' ? `${key}_${nodeId}` : key
      if (node.class_type === 'JosiaLoraStack') {
        const match = /^(lora_name_|lora_switch_|strength_model_|strength_clip_)([1-9]|10)$/.exec(key)
        if (match) {
          const conventional = match[1].replace(/_$/, '') + '_' + match[2]
          if (originalNames.has(conventional) && !added.has(conventional)) preferred = conventional
        }
      }
      let name = preferred
      for (let suffix = 2; names.has(name); suffix += 1) name = `${preferred}_${suffix}`
      names.add(name)
      added.add(name)
      slots.push({
        name,
        type: typeof value,
        default: structuredClone(value),
        bind: `${nodeId}.inputs.${key}`,
        label: '模型参数',
        required: false,
        group: 'advanced',
      })
    }
  }
  return slots
}

function reconstructWorkflow(template, effectiveVars, width, height) {
  const entry = exposeSize(template, width, height)
  const attempts = [entry.surface.inputs, projectModelSlots(entry, entry.workflow)]
  let result
  let standardError
  let projectedError
  for (const [index, slots] of attempts.entries()) {
    try {
      result = applyVariables(entry.workflow, slots, effectiveVars).workflow
      standardError = undefined
      projectedError = undefined
      break
    } catch (error) {
      if (index === 0) standardError = error
      else projectedError = error
    }
  }
  if (!result) {
    const error = standardError?.code === 'variable_unknown'
      && projectedError?.code !== 'variable_unknown'
      ? projectedError
      : standardError ?? projectedError
    const detail = error?.code === 'variable_unknown'
      ? '参数名不在原模板中'
      : error?.code === 'variable_unbound'
        ? '缺少必需参数'
        : error?.code === 'variable_type'
          ? '参数类型不匹配'
          : '参数绑定失败'
    throw Error(`原始工作流参数无法完整还原：${detail}`)
  }
  if (!isRecord(result) || detectFormat(result) !== 'api') {
    throw Error('原始工作流无法还原为有效的 API 工作流')
  }
  assertNoPlaceholders(result)
  for (const [id, node] of Object.entries(result)) {
    if (!isRecord(node) || typeof node.class_type !== 'string' || !node.class_type || !isRecord(node.inputs)) {
      throw Error(`原始工作流节点 ${id} 无效，无法高清重绘`)
    }
  }
  return result
}

function nodeFields(info, classType) {
  const node = isRecord(info?.[classType]) ? info[classType] : {}
  const fields = new Set()
  for (const bag of [node.input?.required, node.input?.optional]) {
    if (!isRecord(bag)) continue
    for (const key of Object.keys(bag)) fields.add(key)
  }
  return fields
}

function requireField(fields, candidates, label) {
  if (fields.size === 0) return candidates[0]
  for (const name of candidates) if (fields.has(name)) return name
  throw Error(`${label}缺少受支持的输入字段（${candidates.join(' / ')}），无法高清重绘`)
}

function dependencyClosure(graph, rootId, skipInput) {
  const kept = new Set()
  const queue = [String(rootId)]
  while (queue.length > 0) {
    const id = queue.shift()
    if (kept.has(id)) continue
    const node = graph[id]
    if (!isRecord(node) || !isRecord(node.inputs)) {
      throw Error('原始工作流连接指向不存在的节点，无法高清重绘')
    }
    kept.add(id)
    for (const [key, value] of Object.entries(node.inputs)) {
      if (skipInput(id, key)) continue
      if (!isLink(value)) continue
      const target = linkTarget(value)
      if (!graph[target]) {
        throw Error('原始工作流存在断开的节点连接，无法高清重绘')
      }
      if (!kept.has(target)) queue.push(target)
    }
  }
  return kept
}

function allocateIdFactory(graph) {
  let next = 1
  for (const id of Object.keys(graph)) {
    if (!/^\d+$/.test(id)) continue
    const value = Number(id)
    if (Number.isSafeInteger(value) && value >= next) next = value + 1
  }
  return () => {
    const id = String(next)
    next += 1
    return id
  }
}

function validateSamplerParams(sampler, {
  imageSeed,
  expectedSteps,
  expectedCfg,
  expectedSampler,
  expectedScheduler,
  expectedDenoise,
  source,
}) {
  if (!sameNumber(sampler.inputs.seed, imageSeed)) {
    throw Error('还原后的 KSampler 随机种子与任务参数不一致，无法高清重绘')
  }
  if (expectedSteps !== null && !sameNumber(sampler.inputs.steps, expectedSteps)) {
    throw Error('还原后的 KSampler 步数与任务参数不一致，无法高清重绘')
  }
  if (expectedCfg !== null && !sameNumber(sampler.inputs.cfg, expectedCfg)) {
    throw Error('还原后的 KSampler CFG 与任务参数不一致，无法高清重绘')
  }
  if (expectedSampler && sampler.inputs.sampler_name !== expectedSampler) {
    throw Error('还原后的 KSampler 采样器与任务参数不一致，无法高清重绘')
  }
  if (expectedScheduler && sampler.inputs.scheduler !== expectedScheduler) {
    throw Error('还原后的 KSampler 调度器与任务参数不一致，无法高清重绘')
  }
  if (expectedDenoise !== null && !sameNumber(sampler.inputs.denoise, expectedDenoise)) {
    throw Error('还原后的 KSampler 原 denoise 与任务参数不一致，无法高清重绘')
  }
  const latentRef = sampler.inputs.latent_image
  const latentId = linkTarget(latentRef)
  if (!latentId) throw Error('原工作流 KSampler 缺少 latent_image 输入，无法高清重绘')
  const latentSize = sampler.graph?.[latentId]?.inputs
  if (isRecord(latentSize)) {
    if (typeof latentSize.width === 'number' && latentSize.width !== source.width) {
      throw Error('原工作流潜空间宽度与源图不一致，无法高清重绘')
    }
    if (typeof latentSize.height === 'number' && latentSize.height !== source.height) {
      throw Error('原工作流潜空间高度与源图不一致，无法高清重绘')
    }
  }
}

export function normalizeRedrawDenoise(value) {
  if (value === undefined || value === null || value === '') return REDRAW_DEFAULT_DENOISE
  const denoise = typeof value === 'string' && value.trim() ? Number(value) : value
  if (typeof denoise !== 'number' || !Number.isFinite(denoise)
    || denoise < REDRAW_MIN_DENOISE || denoise > REDRAW_MAX_DENOISE) {
    throw Error('高清重绘 denoise 仅支持 0.18 至 0.25')
  }
  return denoise
}

export function prepareRedraw({
  root,
  studioId,
  source,
  scale,
  objectInfo,
  denoise,
}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw Error('Studio 数据目录无效')
  if (!source || source.kind !== 'studio') {
    throw Error('高清重绘仅支持可验证原始工作流的 Studio 图片，图库来源不支持')
  }
  if (source.id !== studioId) throw Error('Studio 图片编号不一致，无法高清重绘')
  if (source.mime !== 'image/png') {
    throw Error('高清重绘需要带内嵌配方的 PNG 原始图片，当前格式不支持')
  }
  if (![1.5, 2, 4].includes(scale)) throw Error('高清重绘倍率仅支持 1.5、2 或 4')
  if (!isRecord(objectInfo)) throw Error('ComfyUI 节点信息不可用，无法高清重绘')

  const redrawDenoise = normalizeRedrawDenoise(denoise)
  const targetWidth = Math.round(source.width * scale)
  const targetHeight = Math.round(source.height * scale)
  if (targetWidth > REDRAW_MAX_SIDE || targetHeight > REDRAW_MAX_SIDE) {
    throw Error(`高清重绘目标尺寸 ${targetWidth}×${targetHeight} 超过单边 ${REDRAW_MAX_SIDE} 像素限制`)
  }
  if (targetWidth * targetHeight > REDRAW_MAX_PIXELS) {
    throw Error(`高清重绘目标像素 ${targetWidth * targetHeight} 超过 ${REDRAW_MAX_PIXELS} 像素上限`)
  }
  if (targetWidth % REDRAW_MULTIPLE !== 0 || targetHeight % REDRAW_MULTIPLE !== 0) {
    throw Error(`高清重绘目标尺寸 ${targetWidth}×${targetHeight} 不是 ${REDRAW_MULTIPLE} 的倍数`)
  }

  let recipe
  try {
    recipe = readEmbeddedRecipeFromBuffer(source.bytes)
  } catch {
    throw Error('Studio 图片内嵌配方损坏，无法高清重绘')
  }
  if (!recipe) {
    throw Error('Studio 图片缺少内嵌配方，无法验证原始工作流，高清重绘暂不支持')
  }

  const { job, image } = readStudioJob(root, studioId)
  const template = validateRecipe({ root, studioId, source, job, image, recipe })
  const graph = reconstructWorkflow(
    template,
    recipe.generation.effective_vars,
    source.width,
    source.height,
  )

  const samplerEntries = Object.entries(graph)
    .filter(([, node]) => SAMPLER_CLASSES.has(node.class_type))
  if (samplerEntries.length === 0) {
    throw Error('原始工作流未找到 KSampler，无法高清重绘')
  }
  if (samplerEntries.length > 1) {
    throw Error('原始工作流包含多个 KSampler，无法安全选择采样流程')
  }
  const [samplerId, sampler] = samplerEntries[0]
  if (sampler.class_type !== 'KSampler' || !isRecord(sampler.inputs)) {
    throw Error('原始工作流唯一采样节点不是标准 KSampler，暂不支持高清重绘')
  }
  const latentId = linkTarget(sampler.inputs.latent_image)
  if (!latentId || !graph[latentId]) {
    throw Error('原始工作流 KSampler 缺少有效的 latent_image 来源')
  }
  if (!EMPTY_LATENT.test(graph[latentId].class_type)) {
    throw Error(`原始工作流 latent 来源不支持（${graph[latentId].class_type}）`)
  }

  const imageSeed = image.seed === undefined ? integerValue(job.seed) : integerValue(image.seed)
  const jobSteps = job.steps === undefined ? null : integerValue(job.steps)
  const vars = recipe.generation.effective_vars
  const generation = recipe.generation
  const firstNumeric = names => {
    for (const name of names) {
      if (!Object.hasOwn(vars, name)) continue
      const value = numericValue(vars[name])
      if (value !== null) return value
    }
    return null
  }
  const firstString = names => {
    for (const name of names) {
      if (typeof vars[name] === 'string' && vars[name]) return vars[name]
    }
    return ''
  }
  validateSamplerParams(
    { ...sampler, graph },
    {
      imageSeed,
      expectedSteps: jobSteps ?? numericValue(generation.steps) ?? firstNumeric(['steps', 'ks_steps', 'sample_steps']),
      expectedCfg: numericValue(generation.cfg) ?? firstNumeric(['cfg', 'ks_cfg']),
      expectedSampler: (typeof generation.sampler_name === 'string' && generation.sampler_name)
        || firstString(['sampler_name', 'ks_sampler_name']),
      expectedScheduler: (typeof generation.scheduler === 'string' && generation.scheduler)
        || firstString(['scheduler', 'ks_scheduler']),
      expectedDenoise: numericValue(generation.denoise) ?? firstNumeric(['denoise']),
      source,
    },
  )

  const decoderEntries = Object.entries(graph).filter(([, node]) => (
    DECODER_CLASSES.has(node.class_type)
    && linkTarget(node.inputs?.samples) === samplerId
  ))
  if (decoderEntries.length === 0) {
    throw Error('原始工作流无法确定与 KSampler 对应的 VAEDecode 输出')
  }
  if (decoderEntries.length > 1) {
    throw Error('原始工作流存在多个对应 VAEDecode，无法确定唯一输出路径')
  }
  const [decoderId, decoder] = decoderEntries[0]
  const vaeRef = decoder.inputs?.vae
  if (!isLink(vaeRef) || !graph[linkTarget(vaeRef)]) {
    throw Error('原始工作流 VAEDecode 缺少有效的 VAE 来源，无法高清重绘')
  }

  const encoderClass = Object.hasOwn(objectInfo, 'VAEEncodeTiled')
    ? 'VAEEncodeTiled'
    : Object.hasOwn(objectInfo, 'VAEEncode')
      ? 'VAEEncode'
      : ''
  if (!encoderClass) {
    throw Error('当前 ComfyUI 缺少 VAEEncode 或 VAEEncodeTiled，无法高清重绘')
  }
  for (const className of ['LoadImage', 'ImageScale', 'PreviewImage']) {
    if (!Object.hasOwn(objectInfo, className)) {
      throw Error(`当前 ComfyUI 缺少 ${className}，无法高清重绘`)
    }
  }

  const kept = dependencyClosure(graph, decoderId, (id, key) => (
    id === samplerId && key === 'latent_image'
  ))
  for (const id of kept) {
    const className = graph[id].class_type
    if (!Object.hasOwn(objectInfo, className)) {
      throw Error(`当前 ComfyUI 缺少原工作流节点 ${className}，无法高清重绘`)
    }
  }

  const loadFields = nodeFields(objectInfo, 'LoadImage')
  const scaleFields = nodeFields(objectInfo, 'ImageScale')
  const previewFields = nodeFields(objectInfo, 'PreviewImage')
  const encoderFields = nodeFields(objectInfo, encoderClass)
  const loadImageField = imageInputName(objectInfo, 'LoadImage', requireField(loadFields, ['image', 'images'], 'LoadImage'))
  const scaleImageField = imageInputName(objectInfo, 'ImageScale', requireField(scaleFields, ['image', 'images'], 'ImageScale'))
  const previewField = imageInputName(objectInfo, 'PreviewImage', requireField(previewFields, ['images', 'image'], 'PreviewImage'))
  const encoderPixelsField = requireField(encoderFields, ['pixels', 'image', 'images'], encoderClass)
  const encoderVaeField = requireField(encoderFields, ['vae'], encoderClass)
  const scaleMethodField = requireField(scaleFields, ['upscale_method'], 'ImageScale')
  requireField(scaleFields, ['width'], 'ImageScale')
  requireField(scaleFields, ['height'], 'ImageScale')

  const clone = {}
  for (const id of [...kept]) clone[id] = structuredClone(graph[id])
  clone[samplerId].inputs.latent_image = null
  clone[samplerId].inputs.denoise = redrawDenoise

  const alloc = allocateIdFactory(graph)
  const loadImageId = alloc()
  const scaleId = alloc()
  const encodeId = alloc()
  const previewId = alloc()
  const fields = {
    loadImage: loadImageField,
    scaleImage: scaleImageField,
    preview: previewField,
    encoderPixels: encoderPixelsField,
    encoderVae: encoderVaeField,
    scaleMethod: scaleMethodField,
    scaleCrop: scaleFields.has('crop') ? 'crop' : '',
    tiled: encoderClass === 'VAEEncodeTiled' ? {
      tile_size: encoderFields.has('tile_size') ? 512 : null,
      overlap: encoderFields.has('overlap') ? 64 : null,
      temporal_size: encoderFields.has('temporal_size') ? 64 : null,
      temporal_overlap: encoderFields.has('temporal_overlap') ? 8 : null,
    } : null,
  }

  return {
    graph: clone,
    targetWidth,
    targetHeight,
    denoise: redrawDenoise,
    templateId: job.template,
    workflowHash: job.workflowHash,
    encoderClass,
    upscaleMethod: preferredScaleMethod(objectInfo),
    vaeRef: structuredClone(vaeRef),
    ids: {
      sampler: samplerId,
      decoder: decoderId,
      loadImage: loadImageId,
      scale: scaleId,
      encode: encodeId,
      preview: previewId,
    },
    fields,
  }
}

export function buildRedrawWorkflow({ prepared, uploadedName }) {
  if (!isRecord(prepared) || !isRecord(prepared.graph) || !isRecord(prepared.ids)
    || !isRecord(prepared.fields)) {
    throw Error('高清重绘预检结果无效')
  }
  if (typeof uploadedName !== 'string' || !uploadedName || CONTROL.test(uploadedName)) {
    throw Error('高清重绘临时输入文件名无效')
  }
  const workflow = structuredClone(prepared.graph)
  const { ids, fields } = prepared
  if (Object.hasOwn(workflow, ids.loadImage) || Object.hasOwn(workflow, ids.scale)
    || Object.hasOwn(workflow, ids.encode) || Object.hasOwn(workflow, ids.preview)) {
    throw Error('高清重绘新节点编号与原始工作流冲突')
  }
  workflow[ids.loadImage] = {
    class_type: 'LoadImage',
    inputs: { [fields.loadImage]: uploadedName },
  }
  const scaleInputs = {
    [fields.scaleImage]: [ids.loadImage, 0],
    [fields.scaleMethod]: prepared.upscaleMethod,
    width: prepared.targetWidth,
    height: prepared.targetHeight,
  }
  if (fields.scaleCrop) scaleInputs[fields.scaleCrop] = 'disabled'
  workflow[ids.scale] = {
    class_type: 'ImageScale',
    inputs: scaleInputs,
  }
  const encodeInputs = {
    [fields.encoderPixels]: [ids.scale, 0],
    [fields.encoderVae]: structuredClone(prepared.vaeRef),
  }
  if (fields.tiled) {
    for (const [key, value] of Object.entries(fields.tiled)) {
      if (value !== null) encodeInputs[key] = value
    }
  }
  workflow[ids.encode] = {
    class_type: prepared.encoderClass,
    inputs: encodeInputs,
  }
  if (!isRecord(workflow[ids.sampler]) || !isRecord(workflow[ids.sampler].inputs)) {
    throw Error('高清重绘丢失原始 KSampler 节点')
  }
  workflow[ids.sampler].inputs.latent_image = [ids.encode, 0]
  workflow[ids.sampler].inputs.denoise = prepared.denoise
  workflow[ids.preview] = {
    class_type: 'PreviewImage',
    inputs: { [fields.preview]: [ids.decoder, 0] },
  }
  return {
    workflow,
    targetWidth: prepared.targetWidth,
    targetHeight: prepared.targetHeight,
    denoise: prepared.denoise,
    templateId: prepared.templateId,
    workflowHash: prepared.workflowHash,
    encoder: prepared.encoderClass,
  }
}

export {
  REDRAW_DEFAULT_DENOISE,
  REDRAW_MAX_DENOISE,
  REDRAW_MAX_PIXELS,
  REDRAW_MAX_SIDE,
  REDRAW_MIN_DENOISE,
  REDRAW_MULTIPLE,
}
