import crypto from 'node:crypto'

const MODES = new Set(['auto', 'faithful', 'detail', 'redraw'])
const SUPPORTED_SCALES = [1.5, 2, 4]
const SCALE_SET = new Set(SUPPORTED_SCALES)
const SEEDVR2_ENGINE = 'seedvr2-7b'
const SEEDVR2_UPSCALER = 'SeedVR2 7B'
const SEEDVR2_VAE = 'seedvr2_ema_vae_fp16.safetensors'
const SEEDVR2_REQUIRED_NODES = [
  'LoadImage',
  'ImageScaleBy',
  'SeedVR2Preprocess',
  'VAELoader',
  'VAEEncodeTiled',
  'UNETLoader',
  'SeedVR2Conditioning',
  'KSampler',
  'VAEDecodeTiled',
  'SeedVR2PostProcessing',
  'SaveImage',
]
const MODEL_PIXEL_LIMIT = 100_000_000
const DEFAULT_POLL_MS = 500
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export class UpscaleCancelledError extends Error {
  constructor() {
    super('超分任务已取消')
    this.name = 'UpscaleCancelledError'
    this.code = 'CANCELLED'
  }
}

function cancelledError(error) {
  return error instanceof UpscaleCancelledError
    || error?.name === 'AbortError'
    || error?.code === 'ABORT_ERR'
}

function enumFromDeclaration(declaration) {
  if (!Array.isArray(declaration)) return []
  if (Array.isArray(declaration[0])) {
    return declaration[0].filter(item => typeof item === 'string' && item)
  }
  if (declaration[0] === 'COMBO' && isRecord(declaration[1]) && Array.isArray(declaration[1].options)) {
    return declaration[1].options.filter(item => typeof item === 'string' && item)
  }
  if (declaration.length && declaration.every(item => typeof item === 'string')) {
    return declaration.filter(Boolean)
  }
  return []
}

function enumsForNode(node, fieldPattern) {
  if (!isRecord(node)) return []
  const found = []
  for (const bag of [node.input?.required, node.input?.optional]) {
    if (!isRecord(bag)) continue
    for (const [field, declaration] of Object.entries(bag)) {
      if (!fieldPattern.test(field)) continue
      for (const value of enumFromDeclaration(declaration)) {
        if (!found.includes(value)) found.push(value)
      }
    }
  }
  return found
}

export async function inspectComfy(client, { refresh = false, skipEnsure = true, timeoutMs = 8000 } = {}) {
  if (!client || typeof client.objectInfo !== 'function') throw Error('ComfyUI 客户端不可用')
  const info = await client.objectInfo(refresh, { skipEnsure, timeoutMs })
  return isRecord(info) ? info : {}
}

function isSevenBModel(name) {
  if (typeof name !== 'string') return false
  return /seed[_ -]?vr[_ -]?2/i.test(name)
    && /(?:^|[^a-z0-9])7b(?:[^a-z0-9]|$)/i.test(name)
    && /int8/i.test(name)
    && /conv[ _-]?rot/i.test(name)
    && /\.safetensors$/i.test(name)
    && !/(?:^|[^a-z0-9])3b(?:[^a-z0-9]|$)/i.test(name)
}

function isThreeBModel(name) {
  return typeof name === 'string'
    && /seed[_ -]?vr[_ -]?2/i.test(name)
    && /(?:^|[^a-z0-9])3b(?:[^a-z0-9]|$)/i.test(name)
}

function pickOption(options, preferred, fallback) {
  for (const value of preferred) {
    if (options.includes(value)) return value
  }
  return options[0] || fallback
}

export function unavailableCapabilities(reason = '当前环境不支持 SeedVR2 7B') {
  return {
    available: false,
    engine: SEEDVR2_ENGINE,
    upscaler: SEEDVR2_UPSCALER,
    unet: '',
    vae: '',
    scales: [...SUPPORTED_SCALES],
    models: [],
    modes: [],
    reason: typeof reason === 'string' && reason.trim() ? reason.trim() : '当前环境不支持 SeedVR2 7B',
    info: {},
  }
}

export function comfyCapabilities(info) {
  const source = isRecord(info) ? info : {}
  const missingNodes = SEEDVR2_REQUIRED_NODES.filter(name => !isRecord(source[name]))
  const unetOptions = enumsForNode(source.UNETLoader, /^(?:unet_name|model_name)$/i)
  const sevenBModels = [...new Set(unetOptions.filter(isSevenBModel))].sort((left, right) => left.localeCompare(right))
  const hasThreeB = unetOptions.some(isThreeBModel)
  const vaeOptions = enumsForNode(source.VAELoader, /^vae_name$/i)
  const hasVae = vaeOptions.includes(SEEDVR2_VAE)
  const scaleMethod = pickOption(
    enumsForNode(source.ImageScaleBy, /^upscale_method$/i),
    ['lanczos', 'bicubic', 'bilinear', 'area', 'nearest-exact'],
    'lanczos',
  )
  const colorCorrectionMethod = pickOption(
    enumsForNode(source.SeedVR2PostProcessing, /^color_correction_method$/i),
    ['wavelet', 'lab', 'adain', 'none'],
    'wavelet',
  )
  let reason = ''
  if (missingNodes.length) {
    reason = `缺少 SeedVR2 原生放大节点：${missingNodes.join('、')}`
  } else if (!sevenBModels.length) {
    reason = hasThreeB
      ? '未检测到 SeedVR2 7B INT8 convrot 模型（3B 不可用于 SeedVR2 7B 超分）'
      : '未检测到 SeedVR2 7B INT8 convrot 模型'
  } else if (!hasVae) {
    reason = `缺少对应的 SeedVR2 VAE：${SEEDVR2_VAE}`
  }
  const available = !reason
  return {
    available,
    engine: SEEDVR2_ENGINE,
    upscaler: SEEDVR2_UPSCALER,
    unet: available ? sevenBModels[0] : '',
    vae: available ? SEEDVR2_VAE : '',
    scales: [...SUPPORTED_SCALES],
    models: available ? [SEEDVR2_UPSCALER] : [],
    modes: available ? ['auto'] : [],
    reason,
    upscaleMethod: scaleMethod,
    colorCorrectionMethod,
    hasNative: false,
    hasModelChain: false,
    hasSharpen: false,
    hasRedraw: false,
    info: source,
  }
}

export function publicCapabilities(capabilities) {
  const source = isRecord(capabilities) ? capabilities : unavailableCapabilities()
  const available = source.available === true
  return {
    available,
    engine: SEEDVR2_ENGINE,
    upscaler: SEEDVR2_UPSCALER,
    models: available && Array.isArray(source.models) ? [...source.models] : [],
    modes: available && Array.isArray(source.modes) ? [...source.modes] : [],
    scales: [...SUPPORTED_SCALES],
    reason: available ? '' : (typeof source.reason === 'string' && source.reason.trim()
      ? source.reason.trim().slice(0, 360)
      : '当前环境不支持 SeedVR2 7B'),
  }
}

export function preferredScaleMethod(info) {
  const options = [
    ...enumsForNode(info?.ImageScaleBy, /^upscale_method$/i),
    ...enumsForNode(info?.ImageScale, /^upscale_method$/i),
  ]
  return pickOption(
    options,
    ['lanczos', 'bicubic', 'bilinear', 'area', 'nearest-exact'],
    'lanczos',
  )
}

export function imageInputName(info, nodeName, fallback = 'image') {
  const node = isRecord(info?.[nodeName]) ? info[nodeName] : {}
  for (const bag of [node.input?.required, node.input?.optional]) {
    if (!isRecord(bag)) continue
    if (Object.hasOwn(bag, 'images')) return 'images'
    if (Object.hasOwn(bag, 'image')) return 'image'
  }
  return fallback
}

export function resolveUpscalePlan({
  capabilities,
  mode = 'auto',
  scale,
  model = '',
  targetPixels,
}) {
  const requestedMode = mode === undefined || mode === null || mode === ''
    ? 'auto'
    : String(mode).trim()
  if (!MODES.has(requestedMode)) throw Error('模式仅支持 auto、faithful、detail 或 redraw')
  if (model !== undefined && model !== null && typeof model !== 'string') {
    throw Error('放大模型名称无效')
  }
  const explicitModel = typeof model === 'string' ? model.trim() : ''
  if (explicitModel.length > 512 || CONTROL.test(explicitModel)) throw Error('放大模型名称无效')
  const numericScale = typeof scale === 'string' && scale.trim() ? Number(scale) : scale
  if (typeof numericScale !== 'number' || !Number.isFinite(numericScale) || !SCALE_SET.has(numericScale)) {
    throw Error('倍率仅支持 1.5、2 或 4')
  }
  if (Number.isFinite(targetPixels) && targetPixels > MODEL_PIXEL_LIMIT) {
    throw Error('输出像素过大，已阻止本次超分以保护显存')
  }
  if (!isRecord(capabilities) || capabilities.available !== true
    || typeof capabilities.unet !== 'string' || !capabilities.unet
    || typeof capabilities.vae !== 'string' || !capabilities.vae) {
    const reason = isRecord(capabilities) && typeof capabilities.reason === 'string' && capabilities.reason.trim()
      ? capabilities.reason.trim()
      : '运行环境未就绪'
    throw Error(`SeedVR2 7B 当前不可用：${reason}`)
  }
  return {
    engine: SEEDVR2_ENGINE,
    upscaler: SEEDVR2_UPSCALER,
    mode: 'auto',
    requestedMode,
    scale: numericScale,
    model: SEEDVR2_UPSCALER,
    unet: capabilities.unet,
    vae: capabilities.vae,
    upscaleMethod: capabilities.upscaleMethod || 'lanczos',
    colorCorrectionMethod: capabilities.colorCorrectionMethod || 'wavelet',
  }
}

export function buildUpscaleWorkflow({
  plan,
  uploadedName,
  width,
  height,
  scale,
}) {
  if (!isRecord(plan) || plan.engine !== SEEDVR2_ENGINE
    || typeof plan.unet !== 'string' || !plan.unet
    || typeof plan.vae !== 'string' || !plan.vae) {
    throw Error('SeedVR2 7B 放大计划无效')
  }
  if (typeof uploadedName !== 'string' || !uploadedName || CONTROL.test(uploadedName)) {
    throw Error('临时输入文件名无效')
  }
  const numericScale = Number(scale ?? plan.scale)
  if (!SCALE_SET.has(numericScale)) throw Error('倍率仅支持 1.5、2 或 4')
  const sourceWidth = Number(width)
  const sourceHeight = Number(height)
  if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth < 1 || sourceHeight < 1) {
    throw Error('原图尺寸无效')
  }
  const targetWidth = Math.max(1, Math.round(sourceWidth * numericScale))
  const targetHeight = Math.max(1, Math.round(sourceHeight * numericScale))
  const workflow = {
    1: {
      class_type: 'LoadImage',
      inputs: { image: uploadedName },
    },
    2: {
      class_type: 'ImageScaleBy',
      inputs: {
        image: ['1', 0],
        upscale_method: plan.upscaleMethod || 'lanczos',
        scale_by: numericScale,
      },
    },
    3: {
      class_type: 'SeedVR2Preprocess',
      inputs: { resized_images: ['2', 0] },
    },
    4: {
      class_type: 'VAELoader',
      inputs: { vae_name: plan.vae },
    },
    5: {
      class_type: 'VAEEncodeTiled',
      inputs: {
        pixels: ['3', 0],
        vae: ['4', 0],
        tile_size: 512,
        overlap: 128,
        temporal_size: 64,
        temporal_overlap: 8,
      },
    },
    6: {
      class_type: 'UNETLoader',
      inputs: {
        unet_name: plan.unet,
        weight_dtype: 'default',
      },
    },
    7: {
      class_type: 'SeedVR2Conditioning',
      inputs: {
        model: ['6', 0],
        vae_conditioning: ['5', 0],
      },
    },
    8: {
      class_type: 'KSampler',
      inputs: {
        model: ['6', 0],
        positive: ['7', 0],
        negative: ['7', 1],
        latent_image: ['5', 0],
        seed: 20261208402,
        steps: 1,
        cfg: 1,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1,
      },
    },
    9: {
      class_type: 'VAEDecodeTiled',
      inputs: {
        samples: ['8', 0],
        vae: ['4', 0],
        tile_size: 512,
        overlap: 128,
        temporal_size: 64,
        temporal_overlap: 8,
      },
    },
    10: {
      class_type: 'SeedVR2PostProcessing',
      inputs: {
        images: ['9', 0],
        original_resized_images: ['2', 0],
        color_correction_method: plan.colorCorrectionMethod || 'wavelet',
      },
    },
    11: {
      class_type: 'SaveImage',
      inputs: {
        images: ['10', 0],
        filename_prefix: '',
      },
    },
  }
  return { workflow, targetWidth, targetHeight }
}

export async function uploadTemporaryInput(client, source) {
  if (!client || typeof client.uploadImage !== 'function') throw Error('ComfyUI 上传接口不可用')
  if (typeof globalThis.FormData !== 'function' || typeof globalThis.Blob !== 'function') {
    throw Error('当前 Node 环境不支持上传临时输入')
  }
  const extension = source.mime === 'image/png' ? 'png' : source.mime === 'image/jpeg' ? 'jpg' : 'webp'
  const filename = `studio-upscale-${source.sha256.slice(0, 24)}.${extension}`
  const form = new FormData()
  form.append('image', new Blob([source.bytes], { type: source.mime }), filename)
  form.append('overwrite', 'true')
  const result = await client.uploadImage(form)
  if (typeof result === 'string' && result) return result
  if (!isRecord(result) || typeof result.name !== 'string' || !result.name
    || CONTROL.test(result.name) || /[\\/]/.test(result.name) || result.name === '.' || result.name === '..') {
    throw Error('ComfyUI 上传返回了无效文件名')
  }
  const subfolder = typeof result.subfolder === 'string' ? result.subfolder.replace(/^\/+|\/+$/g, '') : ''
  if (subfolder && (CONTROL.test(subfolder) || subfolder.split(/[\\/]/).some(part => part === '..'))) {
    throw Error('ComfyUI 上传返回了无效子目录')
  }
  return subfolder ? `${subfolder}/${result.name}` : result.name
}

function delay(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UpscaleCancelledError())
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, milliseconds)
    function onAbort() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(new UpscaleCancelledError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function historyFailure(entry) {
  const status = isRecord(entry?.status) ? entry.status : {}
  for (const message of Array.isArray(status.messages) ? status.messages : []) {
    if (!Array.isArray(message)) continue
    const payload = message[1]
    if (message[0] === 'execution_error' && isRecord(payload)) {
      const text = payload.exception_message || payload.exception_type
      if (typeof text === 'string' && text.trim()) return text.trim()
    }
  }
  if (status.status_str === 'error') return 'ComfyUI 执行失败'
  return ''
}

function historyImageRef(entry) {
  if (!isRecord(entry?.outputs)) return null
  for (const output of Object.values(entry.outputs)) {
    if (!isRecord(output) || !Array.isArray(output.images)) continue
    for (const image of output.images) {
      if (!isRecord(image) || typeof image.filename !== 'string' || !image.filename) continue
      return {
        filename: image.filename,
        subfolder: typeof image.subfolder === 'string' ? image.subfolder : '',
        type: typeof image.type === 'string' && image.type ? image.type : 'output',
      }
    }
  }
  return null
}

export async function interruptComfyJob(client, promptId) {
  if (!client) return false
  if (!promptId) return false
  if (typeof client.fetchQueue === 'function' || typeof client.queue === 'function') {
    try {
      const queue = await (typeof client.fetchQueue === 'function' ? client.fetchQueue() : client.queue())
      const running = Array.isArray(queue?.running) ? queue.running : []
      const pending = Array.isArray(queue?.pending) ? queue.pending : []
      if (running.includes(promptId)) {
        return typeof client.interrupt === 'function' ? Boolean(await client.interrupt()) : false
      }
      if (pending.includes(promptId) && typeof client.request === 'function') {
        const response = await client.request('/queue', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ delete: [promptId] }),
        }, 5000, true)
        if (response?.ok) return true
      }
      return false
    } catch {
      return false
    }
  }
  if (typeof client.interrupt !== 'function') return false
  try {
    return Boolean(await client.interrupt())
  } catch {
    return false
  }
}

export async function submitAndWait(client, workflow, {
  signal,
  pollIntervalMs = DEFAULT_POLL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onPrompt,
} = {}) {
  if (!client || typeof client.queuePrompt !== 'function') throw Error('ComfyUI 提交接口不可用')
  if (typeof client.history !== 'function' || typeof client.view !== 'function') {
    throw Error('ComfyUI 结果接口不可用')
  }
  if (signal?.aborted) throw new UpscaleCancelledError()
  const submitted = await client.queuePrompt(workflow)
  const promptId = typeof submitted === 'string' ? submitted : submitted?.promptId ?? submitted?.prompt_id
  if (typeof promptId !== 'string' || !promptId) throw Error('ComfyUI 没有返回任务编号')
  if (typeof onPrompt === 'function') await onPrompt(promptId)
  if (signal?.aborted) {
    await interruptComfyJob(client, promptId)
    throw new UpscaleCancelledError()
  }
  const deadline = Date.now() + Math.max(1000, timeoutMs)
  let transientFailures = 0
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new UpscaleCancelledError()
    let entry
    try {
      entry = await client.history(promptId, { signal })
      transientFailures = 0
    } catch (error) {
      if (signal?.aborted || cancelledError(error)) throw new UpscaleCancelledError()
      transientFailures += 1
      if (transientFailures >= 3) throw error
      await delay(Math.min(1000, pollIntervalMs), signal)
      continue
    }
    if (entry) {
      const failure = historyFailure(entry)
      if (failure) throw Error(failure)
      const ref = historyImageRef(entry)
      if (ref) {
        let result
        try {
          result = await client.view(ref, { signal })
        } catch (error) {
          if (signal?.aborted || cancelledError(error)) throw new UpscaleCancelledError()
          throw error
        }
        if (!Buffer.isBuffer(result)) result = Buffer.from(result ?? [])
        if (!result.length) throw Error('ComfyUI 返回了空图片')
        return { promptId, bytes: result }
      }
      if (entry?.status?.completed === true) throw Error('ComfyUI 已完成但没有返回图片')
    }
    await delay(pollIntervalMs, signal)
  }
  throw Error('超分等待超时，任务可能仍在 ComfyUI 中运行')
}

export {
  MODES,
  SUPPORTED_SCALES,
  SEEDVR2_ENGINE,
  SEEDVR2_UPSCALER,
  SEEDVR2_VAE,
  SEEDVR2_REQUIRED_NODES,
  DEFAULT_POLL_MS,
  DEFAULT_TIMEOUT_MS,
  MODEL_PIXEL_LIMIT,
}
