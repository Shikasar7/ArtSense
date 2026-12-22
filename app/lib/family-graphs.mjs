import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { buildFamilyDefinitions, FAMILY_IDS } from './family-graph-definitions.mjs'

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const SUPPORTED_FAMILIES = new Set(Object.keys(FAMILY_IDS))

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isLink(value) {
  return Array.isArray(value) && value.length === 2
    && (typeof value[0] === 'string' || typeof value[0] === 'number')
    && Number.isInteger(value[1])
}

function safeImageName(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || CONTROL.test(value)) return false
  const normalized = value.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[a-z]:\//i.test(normalized)) return false
  return normalized.split('/').every(part => part && part !== '.' && part !== '..')
}

function uniqueNode(workflow, classType) {
  const entries = Object.entries(workflow).filter(([, node]) => node?.class_type === classType)
  if (entries.length !== 1) {
    throw Error(`工作流需要且只能包含一个 ${classType} 节点`)
  }
  return entries[0]
}

function findLoadImage(workflow) {
  const entries = Object.entries(workflow).filter(([, node]) => node?.class_type === 'LoadImage')
  if (entries.length > 1) throw Error('工作流包含多个 LoadImage，无法确定原图入口')
  return entries[0] ?? null
}

function allocateNodeId(workflow) {
  let next = 1
  for (const id of Object.keys(workflow)) {
    if (!/^\d+$/.test(id)) continue
    const value = Number(id)
    if (Number.isSafeInteger(value) && value >= next) next = value + 1
  }
  return String(next)
}

function sourceLoadImage(workflow, imageName) {
  const existing = findLoadImage(workflow)
  if (existing) {
    const [id, node] = existing
    workflow[id] = {
      ...node,
      class_type: 'LoadImage',
      inputs: { ...(isRecord(node.inputs) ? node.inputs : {}), image: imageName },
    }
    return id
  }
  const id = allocateNodeId(workflow)
  workflow[id] = {
    class_type: 'LoadImage',
    inputs: { image: imageName },
  }
  return id
}

function clearAutoGrowImages(inputs) {
  for (const key of Object.keys(inputs)) {
    if (/^images\.image_\d+$/.test(key)) delete inputs[key]
  }
}

function referencedIds(workflow) {
  const ids = new Set()
  for (const node of Object.values(workflow)) {
    for (const value of Object.values(node?.inputs ?? {})) {
      if (isLink(value)) ids.add(String(value[0]))
    }
  }
  return ids
}

function pureQwen(workflow) {
  const [encoderId, encoder] = uniqueNode(workflow, 'TextEncodeQwenImage21')
  const [, sampler] = uniqueNode(workflow, 'KSampler')
  const emptyLatents = Object.entries(workflow).filter(([, node]) => (
    node?.class_type === 'EmptySD3LatentImage' || node?.class_type === 'EmptyLatentImage'
  ))
  if (emptyLatents.length !== 1) throw Error('Qwen 纯文本工作流需要唯一的空潜空间节点')
  if (!isRecord(encoder.inputs)) encoder.inputs = {}
  clearAutoGrowImages(encoder.inputs)
  if (!isRecord(sampler.inputs)) sampler.inputs = {}
  sampler.inputs.latent_image = [emptyLatents[0][0], 0]
  const load = findLoadImage(workflow)
  if (load) {
    workflow[encoderId] = encoder
    const used = referencedIds(workflow)
    if (!used.has(String(load[0]))) delete workflow[load[0]]
  }
}

function sourceQwen(workflow, imageName) {
  const [encoderId, encoder] = uniqueNode(workflow, 'TextEncodeQwenImage21')
  const [samplerId, sampler] = uniqueNode(workflow, 'KSampler')
  if (!isRecord(encoder.inputs)) encoder.inputs = {}
  if (!isRecord(sampler.inputs)) sampler.inputs = {}
  const loadId = sourceLoadImage(workflow, imageName)
  clearAutoGrowImages(encoder.inputs)
  encoder.inputs['images.image_1'] = [loadId, 0]
  sampler.inputs.latent_image = [encoderId, 2]
  const vaeLoaders = Object.entries(workflow).filter(([, node]) => node?.class_type === 'VAELoader')
  if (!encoder.inputs.vae && vaeLoaders.length === 1) encoder.inputs.vae = [vaeLoaders[0][0], 0]
  workflow[encoderId] = encoder
  workflow[samplerId] = sampler
}

function sourceFibo2(workflow, imageName) {
  const [encoderId, encoder] = uniqueNode(workflow, 'TextEncodeFibo2')
  const [samplerId, sampler] = uniqueNode(workflow, 'KSampler')
  if (!isRecord(encoder.inputs)) encoder.inputs = {}
  if (!isRecord(sampler.inputs)) sampler.inputs = {}
  const loadId = sourceLoadImage(workflow, imageName)
  clearAutoGrowImages(encoder.inputs)
  encoder.inputs['images.image_1'] = [loadId, 0]
  sampler.inputs.latent_image = [encoderId, 2]
  const vaeLoaders = Object.entries(workflow).filter(([, node]) => node?.class_type === 'VAELoader')
  if (!encoder.inputs.vae && vaeLoaders.length === 1) encoder.inputs.vae = [vaeLoaders[0][0], 0]
  workflow[encoderId] = encoder
  workflow[samplerId] = sampler
}

function validateEntry(entry) {
  if (!isRecord(entry) || !isRecord(entry.workflow)) {
    throw Error('entry 必须包含有效 workflow')
  }
  if (!Array.isArray(entry.surface?.inputs)) {
    throw Error('entry 必须包含有效 surface.inputs')
  }
}

export function withFamilySource(entry, family, imageName) {
  validateEntry(entry)
  if (!SUPPORTED_FAMILIES.has(family)) throw Error(`未知系列：${String(family)}`)
  if (imageName !== null && !safeImageName(imageName)) {
    throw Error('原图临时文件名无效')
  }
  const workflow = structuredClone(entry.workflow)
  if (family === 'krea2' || family === 'moss') {
    if (imageName !== null) throw Error(`${family} 仅支持文生图，不接受原图`)
    return { ...entry, workflow }
  }
  if (family === 'fibo2') {
    if (imageName === null) throw Error('FIBO2 Edit Turbo 需要原始图片，不能纯文本生成')
    sourceFibo2(workflow, imageName)
    return { ...entry, workflow }
  }
  if (imageName === null) pureQwen(workflow)
  else sourceQwen(workflow, imageName)
  return { ...entry, workflow }
}

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

function buildPayload(definition) {
  return [
    { suffix: '.json', data: jsonText(definition.workflow) },
    { suffix: '.schema.json', data: jsonText(definition.schema) },
    { suffix: '.meta.json', data: jsonText(definition.meta) },
  ]
}

function pathSet(directory, id) {
  return ['.json', '.schema.json', '.meta.json']
    .map(suffix => path.join(directory, `${id}${suffix}`))
}

function cleanup(paths) {
  for (const file of paths) {
    try {
      fs.unlinkSync(file)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
}

export function installFamilyGraphs({ workflows, models } = {}) {
  if (typeof workflows !== 'string' || !workflows.trim()) {
    throw Error('workflows 目录必填')
  }
  const directory = path.resolve(workflows)
  if (fs.existsSync(directory) && !fs.statSync(directory).isDirectory()) {
    throw Error('workflows 路径不是目录')
  }
  const definitions = buildFamilyDefinitions(models)
  const createdDirectory = !fs.existsSync(directory)
  fs.mkdirSync(directory, { recursive: true })

  const pending = []
  const installed = []
  const skipped = []
  for (const definition of definitions) {
    const paths = pathSet(directory, definition.id)
    if (paths.some(file => fs.existsSync(file))) {
      skipped.push(definition.id)
      continue
    }
    pending.push({ definition, files: buildPayload(definition).map(item => ({
      path: path.join(directory, `${definition.id}${item.suffix}`),
      data: item.data,
    })) })
    installed.push(definition.id)
  }

  const temporaries = []
  const finalFiles = []
  try {
    for (const item of pending) {
      for (const file of item.files) {
        const temporary = path.join(
          directory,
          `.${path.basename(file.path)}.${process.pid}.${randomUUID()}.tmp`,
        )
        fs.writeFileSync(temporary, file.data, { encoding: 'utf8', flag: 'wx' })
        temporaries.push(temporary)
      }
    }
    for (const item of pending) {
      for (const file of item.files) {
        fs.copyFileSync(
          temporaries[finalFiles.length],
          file.path,
          fs.constants.COPYFILE_EXCL,
        )
        finalFiles.push(file.path)
      }
    }
    cleanup(temporaries)
    return { workflows: directory, installed, skipped }
  } catch (error) {
    try {
      cleanup(finalFiles)
      cleanup(temporaries)
      if (createdDirectory) fs.rmdirSync(directory)
    } catch {
    }
    throw error
  }
}

export { FAMILY_IDS, FAMILY_ORDER, DEFAULT_MODELS } from './family-graph-definitions.mjs'
