import {normalizeEditSource} from './family-source.mjs'
import {revisionPrompt} from './render-record.mjs'

export const EDIT_KINDS = Object.freeze({
  tone: 'tone',
  local: 'local-edit',
  revise: 'revise',
})

const STRATEGIES = Object.freeze({
  tone: 'global-tone',
  'local-edit': 'masked-inpaint',
  revise: 'prompt-revise',
})

const MASK_CONSUMERS = new Set([
  'SetLatentNoiseMask',
  'VAEEncodeForInpaint',
  'InpaintModelConditioning',
])
const MASK_COMPOSITES = new Set([
  'ImageCompositeMasked',
  'LatentCompositeMasked',
])
const MASK_NON_PROVIDERS = new Set([
  ...MASK_CONSUMERS,
  ...MASK_COMPOSITES,
])
const IMAGE_ANCHOR_TYPES = new Set([
  'VAEEncode',
  'VAEEncodeTiled',
  'TextEncodeQwenImage21',
  'TextEncodeFibo2',
])
const PRESERVED_FIELDS = [
  'workflow',
  'workflowHash',
  'source',
  'base',
  'loras',
  'steps',
  'cfg',
  'sampler',
  'scheduler',
  'denoise',
  'seed',
  'width',
  'height',
  'requestedWidth',
  'requestedHeight',
  'parentImageId',
  'conversationGroup',
  'taskId',
]
const EDIT_FAMILIES = new Set(['qwen', 'fibo2'])
const KNOWN_FAMILIES = new Set(['krea2', 'moss', 'qwen', 'fibo2'])
const GLOBAL_TARGET = /^(?:整体|整个(?:场景|画面|图片|图像|照片)?|整张(?:图|图片|图像|照片)?|整幅(?:图|画面)?|全图|整个画面|画面(?:整体)?|图片(?:整体)?|图像(?:整体)?|照片(?:整体)?|这张图|色调|色温|色彩|配色|colou?r|tone|colou?r tone|colou?r palette|colou?r grade|palette|it|this image|the image|the photo|the picture|overall image|entire image|whole image)$/i
const LOCAL_MARKERS = /(?:局部(?:重绘|修改|编辑|调整)?|遮罩|蒙版|选区|仅改|只改(?:背景|前景|人物|物体|杯子|衣服|头发|脸部|面部|颜色|色彩)|背景(?:区域|部分|中|里|颜色|色彩)?|前景|inpaint(?:ing)?|local(?:ized)?\s+(?:edit|change|repaint)|mask(?:ed)?\b|selected area|only\s+(?:edit|change|modify|replace|adjust|recolor)|background|foreground|left side|right side|top[- ]left|top[- ]right|bottom[- ]left|bottom[- ]right|corner)/i
const GLOBAL_TONE_TERMS = /(?:色调|色温|饱和度|黑白|单色|暖调|冷调|暖色|冷色|胶片色|复古色|调色|色彩|配色|color tone|color palette|color grade|color grading|colou?r temperature|saturation|black and white|monochrome|warm tones?|cool tones?|vivid colors|muted colors|vintage film colors|neutral colors)/i
const GLOBAL_TONE_ACTIONS = /(?:(?:改|调|变|换|转)(?:成|为|得)?(?:更|偏|稍微|一点)?(?:暖|冷|黑白|单色|胶片|复古|中性|明亮|柔和)|(?:make|turn|grade)\s+(?:it|the\s+(?:image|photo|picture))\s+(?:warmer|cooler|brighter|darker|black and white|monochrome|more vibrant|less saturated))/i

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function firstText(...values) {
  for (const value of values) {
    const text = cleanText(value)
    if (text) return text
  }
  return ''
}

function firstValue(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value
  }
  return undefined
}

function positiveInteger(value) {
  const number = Number(value)
  return Number.isInteger(number) && number > 0 ? number : undefined
}

function safeUploadToken(value) {
  const text = cleanText(value)
  if (!text || text.length > 512) return ''
  if (/[\u0000-\u001f\u007f-\u009f\\/]/.test(text)) return ''
  if (/^[a-z]:/i.test(text) || text === '.' || text === '..' || text.includes('..')) return ''
  return text
}

function normalizeImageReference(value) {
  if (value === undefined || value === null || value === '') {
    return {value: null, supplied: false, invalid: false}
  }
  try {
    return {value: normalizeEditSource(value), supplied: true, invalid: false}
  } catch {
    return {value: null, supplied: true, invalid: true}
  }
}

function normalizeMaskReference(value) {
  if (value === undefined || value === null || value === '') {
    return {value: null, supplied: false, invalid: false}
  }
  if (typeof value === 'string') {
    const id = safeUploadToken(value)
    return id
      ? {value: {source: 'upload', id}, supplied: true, invalid: false}
      : {value: null, supplied: true, invalid: true}
  }
  if (!isRecord(value)) {
    return {value: null, supplied: true, invalid: true}
  }
  const hasWidth = Object.hasOwn(value, 'width')
  const hasHeight = Object.hasOwn(value, 'height')
  const width = hasWidth ? positiveInteger(value.width) : undefined
  const height = hasHeight ? positiveInteger(value.height) : undefined
  if (hasWidth && width === undefined || hasHeight && height === undefined) {
    return {value: null, supplied: true, invalid: true}
  }
  const dimensions = {
    ...(width === undefined ? {} : {width}),
    ...(height === undefined ? {} : {height}),
  }
  if (typeof value.dataUrl === 'string') {
    const dataUrl = value.dataUrl.trim()
    const valid = /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/=\r\n]+$/i.test(dataUrl)
      && dataUrl.length <= 12 * 1024 * 1024
    return valid
      ? {value: {source: 'inline', dataUrl, ...dimensions}, supplied: true, invalid: false}
      : {value: null, supplied: true, invalid: true}
  }
  const source = cleanText(value.source)
  const rawId = firstValue(value.id, value.name)
  if (['studio', 'gallery', 'reference'].includes(source)) {
    try {
      return {
        value: {...normalizeEditSource({source, id: rawId}), ...dimensions},
        supplied: true,
        invalid: false,
      }
    } catch {
      return {value: null, supplied: true, invalid: true}
    }
  }
  if (source === 'upload' || !source) {
    const id = safeUploadToken(rawId)
    return id
      ? {value: {source: 'upload', id, ...dimensions}, supplied: true, invalid: false}
      : {value: null, supplied: true, invalid: true}
  }
  return {value: null, supplied: true, invalid: true}
}

function caseInsensitiveWord(value, words) {
  const text = cleanText(value).toLowerCase()
  return words.includes(text) ? text : ''
}

function familyName(value) {
  return caseInsensitiveWord(value, ['krea2', 'moss', 'qwen', 'fibo2'])
}

function workflowFamily(workflowId) {
  const match = /^studio23-(krea2|moss|qwen|fibo2)(?:$|[-_.])/.exec(cleanText(workflowId))
  return match?.[1] ?? ''
}

function specificColorTarget(instruction) {
  const zh = /(?:把|将)\s*([^，。,.；;]{1,24}?)(?:的)?(?:颜色|色彩|色调)?\s*(?:改|调|变|换)(?:成|为|一下)?\s*[^，。,.；;]{0,12}(?:色|色调)/u.exec(instruction)
  if (zh && !GLOBAL_TARGET.test(zh[1].trim())) return zh[1].trim()
  const en = /(?:change|turn|recolor|make|adjust)\s+(?:the\s+)?([^,.]+?)(?:'s|\s+)?(?:colou?r|colour|tone)?\s+(?:to|into)\s+(?:a\s+)?[a-z][a-z -]{0,24}/i.exec(instruction)
  if (en && !GLOBAL_TARGET.test(en[1].trim())) return en[1].trim()
  const direct = /(?:make|turn|recolor)\s+(?:the\s+)?([^,.]+?)\s+(?:blue|red|green|yellow|orange|purple|pink|black|white|gr[ae]y|bluer|redder|greener|warmer|cooler)\b/i.exec(instruction)
  if (direct && !GLOBAL_TARGET.test(direct[1].trim())) return direct[1].trim()
  return ''
}

function looksLikeGlobalTone(instruction) {
  if (!instruction || specificColorTarget(instruction)) return false
  if (LOCAL_MARKERS.test(instruction)) return false
  return GLOBAL_TONE_TERMS.test(instruction) || GLOBAL_TONE_ACTIONS.test(instruction)
}

export function classifyEditIntent(input) {
  const source = isRecord(input) ? input : {instruction: input}
  const revision = isRecord(source.revision) ? source.revision : {}
  const instruction = firstText(revision.instruction, source.instruction)
  const mask = firstValue(source.mask, revision.mask)
  const scope = firstText(revision.scope, source.scope).toLowerCase()
  const explicitKind = firstText(revision.kind, source.kind).toLowerCase()
  if (explicitKind === EDIT_KINDS.local || mask !== undefined || scope === 'local' || scope === 'mask' || LOCAL_MARKERS.test(instruction)) {
    return {kind: EDIT_KINDS.local, strategy: STRATEGIES.local, reason: '请求限定局部区域或带有遮罩。'}
  }
  if (specificColorTarget(instruction)) {
    return {kind: EDIT_KINDS.local, strategy: STRATEGIES.local, reason: '请求只改变具体对象的颜色，需限制重绘范围。'}
  }
  if (looksLikeGlobalTone(instruction)) {
    return {kind: EDIT_KINDS.tone, strategy: STRATEGIES.tone, reason: '请求只调整全图色调、色温或饱和度。'}
  }
  return {kind: EDIT_KINDS.revise, strategy: STRATEGIES.revise, reason: '请求需要改写完整画面描述后续改。'}
}

export const classifyRevisionIntent = classifyEditIntent

function isLink(value) {
  return Array.isArray(value) && value.length === 2
    && (typeof value[0] === 'string' || typeof value[0] === 'number')
    && Number.isInteger(value[1])
}

function isMaskProviderType(classType) {
  if (!classType || MASK_NON_PROVIDERS.has(classType)) return false
  return /mask|alpha/i.test(classType)
}

function isMaskConsumerType(classType, inputs) {
  if (MASK_CONSUMERS.has(classType)) return true
  return /inpaint/i.test(classType)
    && Object.keys(inputs).some((key) => /mask/i.test(key))
}

function normalizeAvailableNodes(...values) {
  for (const value of values) {
    if (value instanceof Set) return new Set([...value].filter((item) => typeof item === 'string' && item))
    if (Array.isArray(value)) return new Set(value.filter((item) => typeof item === 'string' && item))
    if (isRecord(value)) {
      const keys = Object.keys(value).filter((item) => item)
      if (keys.length) return new Set(keys)
    }
  }
  return null
}

function nodeOptions(availableNodes, classTypes) {
  return classTypes.map((classType) => ({
    classType,
    available: availableNodes ? availableNodes.has(classType) : null,
  }))
}

function upstreamUsesImageInput(graph, startIds) {
  const seen = new Set()
  const queue = [...startIds]
  while (queue.length) {
    const id = String(queue.shift())
    const node = graph[id]
    if (!isRecord(node) || !isRecord(node.inputs)) continue
    for (const value of Object.values(node.inputs)) {
      if (!isLink(value)) continue
      const sourceId = String(value[0])
      const source = graph[sourceId]
      if (!isRecord(source)) continue
      if (source.class_type === 'LoadImage') {
        if (value[1] === 0) return true
        continue
      }
      if (!seen.has(sourceId)) {
        seen.add(sourceId)
        queue.push(sourceId)
      }
    }
  }
  return false
}

function graphOf(...values) {
  for (const value of values) {
    if (!isRecord(value)) continue
    if (Object.values(value).some((node) => isRecord(node) && typeof node.class_type === 'string')) return value
    for (const nested of [value.workflow, value.entry?.workflow, value.template?.entry?.workflow]) {
      if (isRecord(nested) && Object.values(nested).some((node) => isRecord(node) && typeof node.class_type === 'string')) {
        return nested
      }
    }
  }
  return null
}

export function inspectLocalEditCapabilities(graph, options = {}) {
  const availableNodes = normalizeAvailableNodes(options.availableNodes, options.objectInfo)
  if (!isRecord(graph) || !Object.keys(graph).length) {
    return {
      checked: false,
      graphValid: false,
      supportsMaskedEdit: false,
      image: {wired: false, loaders: [], anchors: []},
      mask: {wired: false, providers: [], consumers: [], links: []},
      blockers: [{
        code: 'workflow_graph_required',
        field: 'workflow.graph',
        message: '局部编辑需要核对可运行工作流；请补充当前工作流节点图后再预检。',
      }],
    }
  }

  const entries = Object.entries(graph)
    .filter(([, node]) => isRecord(node) && typeof node.class_type === 'string' && isRecord(node.inputs))
  const loaders = entries.filter(([, node]) => node.class_type === 'LoadImage')
  const consumers = entries.filter(([id, node]) => (
    isMaskConsumerType(node.class_type, node.inputs)
    || MASK_COMPOSITES.has(node.class_type)
    || node.class_type === 'SetLatentNoiseMask'
  ))
  const providers = entries.filter(([, node]) => isMaskProviderType(node.class_type))
  const imageAnchors = entries.filter(([id, node]) => (
    IMAGE_ANCHOR_TYPES.has(node.class_type)
    || isMaskConsumerType(node.class_type, node.inputs)
    || MASK_COMPOSITES.has(node.class_type)
    || Object.keys(node.inputs).some((key) => /^(?:images\.image_\d+|init_image|reference_image)$/i.test(key))
  ))
  const imageUsed = imageAnchors.some(([id]) => upstreamUsesImageInput(graph, [id]))

  const maskLinks = []
  for (const [targetId, node] of consumers) {
    for (const [key, value] of Object.entries(node.inputs)) {
      if (!/mask/i.test(key) || !isLink(value)) continue
      const sourceId = String(value[0])
      const source = graph[sourceId]
      if (!isRecord(source)) continue
      const sourceType = typeof source.class_type === 'string' ? source.class_type : ''
      const fromImageMask = sourceType === 'LoadImage' && value[1] === 1
      if (fromImageMask || isMaskProviderType(sourceType)) {
        maskLinks.push({nodeId: String(targetId), classType: node.class_type, input: key, sourceId, sourceType, slot: value[1]})
      }
    }
  }
  const maskWired = maskLinks.length > 0
  const supportsMaskedEdit = imageUsed && maskWired && consumers.length > 0
  const blockers = []
  const add = (code, field, message, extra = {}) => blockers.push({code, field, message, ...extra})

  if (!loaders.length) {
    add('missing_image_input_node', 'workflow.imageInput', '当前工作流缺少原图输入节点 LoadImage，需要补充原图入口。', {
      options: nodeOptions(availableNodes, ['LoadImage']),
    })
  } else if (!imageUsed) {
    add('image_input_not_connected', 'workflow.imageInput', '工作流包含 LoadImage，但原图没有连接到编辑或采样链。', {
      nodes: loaders.map(([id, node]) => ({nodeId: String(id), classType: node.class_type})),
    })
  }
  if (!consumers.length) {
    add('missing_mask_consumer', 'workflow.maskConsumer', '当前工作流缺少局部重绘节点，需要补充 SetLatentNoiseMask、VAEEncodeForInpaint 或 InpaintModelConditioning。', {
      options: nodeOptions(availableNodes, ['SetLatentNoiseMask', 'VAEEncodeForInpaint', 'InpaintModelConditioning']),
    })
  }
  if (!maskWired) {
    if (!providers.length) {
      add('missing_mask_input', 'workflow.maskInput', '当前工作流没有可用的遮罩入口；请补充 LoadImageMask，或把 LoadImage 的 MASK 输出连接到重绘节点的 mask 输入端。', {
        options: nodeOptions(availableNodes, ['LoadImageMask']),
      })
    } else if (consumers.length) {
      add('mask_not_connected', 'workflow.maskInput', '工作流已有遮罩入口和重绘节点，但二者尚未连接。', {
        providers: providers.map(([id, node]) => ({nodeId: String(id), classType: node.class_type})),
        consumers: consumers.map(([id, node]) => ({nodeId: String(id), classType: node.class_type})),
      })
    }
  }

  return {
    checked: true,
    graphValid: true,
    supportsMaskedEdit,
    image: {
      wired: imageUsed,
      loaders: loaders.map(([id, node]) => ({nodeId: String(id), classType: node.class_type})),
      anchors: imageAnchors.map(([id, node]) => ({nodeId: String(id), classType: node.class_type})),
    },
    mask: {
      wired: maskWired,
      providers: providers.map(([id, node]) => ({nodeId: String(id), classType: node.class_type})),
      consumers: consumers.map(([id, node]) => ({nodeId: String(id), classType: node.class_type})),
      links: maskLinks,
    },
    blockers,
  }
}

function resolveParent(request, context, revision, parentImageId) {
  const jobs = Array.isArray(context.jobs) ? context.jobs : null
  const parentInput = isRecord(context.parent) ? context.parent : isRecord(request.parent) ? request.parent : null
  let job = isRecord(context.job) ? context.job : null
  let image = isRecord(context.image) ? context.image : null
  if (jobs && parentImageId) {
    job = jobs.find((candidate) => Array.isArray(candidate?.images)
      && candidate.images.some((item) => item?.image_id === parentImageId)) ?? null
    image = job?.images?.find((item) => item?.image_id === parentImageId) ?? null
  }
  if (!job && isRecord(parentInput?.job)) job = parentInput.job
  if (!image && isRecord(parentInput?.image)) image = parentInput.image
  const actual = image?.renderRecord
    ?? job?.renderRecord
    ?? parentInput?.renderRecord
    ?? context.renderRecord
    ?? request.renderRecord
    ?? null
  const id = cleanText(image?.image_id) || cleanText(parentInput?.imageId) || cleanText(parentInput?.image_id) || parentImageId
  return {
    job,
    image,
    actual: isRecord(actual) ? actual : null,
    imageId: id,
    project: firstText(job?.project, parentInput?.project, request.project),
    missingFromJobs: Boolean(jobs && parentImageId && !job),
  }
}

function preservedRecord(actual, job) {
  const out = {}
  if (!actual) return out
  for (const field of PRESERVED_FIELDS) {
    if (!Object.hasOwn(actual, field) || actual[field] === undefined) continue
    out[field] = structuredClone(actual[field])
  }
  if (!out.workflow && cleanText(job?.template)) out.workflow = job.template
  return out
}

function sizeOf(actual) {
  return {
    width: positiveInteger(actual?.requestedWidth) ?? positiveInteger(actual?.width),
    height: positiveInteger(actual?.requestedHeight) ?? positiveInteger(actual?.height),
  }
}

export function composeLocalEditConsistency(request, context = {}) {
  const blockers = []
  const add = (code, field, message, extra = {}) => blockers.push({code, field, message, ...extra})
  if (!isRecord(request) || !isRecord(context)) {
    add('invalid_request', 'request', '局部一致性策略需要请求对象与上下文对象。')
    return {
      ok: false,
      kind: null,
      strategy: null,
      blockers,
      missing: blockers,
      plan: null,
      preserved: {},
    }
  }

  const revision = isRecord(request.revision) ? request.revision : {}
  const instruction = firstText(revision.instruction, request.instruction)
  const rewrittenPrompt = firstText(revision.rewrittenPrompt, request.rewrittenPrompt)
  const maskInput = firstValue(request.mask, revision.mask)
  const intent = classifyEditIntent({...request, instruction, mask: maskInput})
  const kind = intent.kind
  const rawEditSource = firstValue(request.editSource, revision.editSource)
  const normalizedEdit = normalizeImageReference(rawEditSource)
  const parentImageId = firstText(
    revision.parentImageId,
    request.parentImageId,
    context.parentImageId,
    normalizedEdit.value?.source === 'studio' ? normalizedEdit.value.id : '',
  )
  const parent = resolveParent(request, context, revision, parentImageId)
  const actual = parent.actual
  const imageId = parent.imageId
  const normalizedMask = normalizeMaskReference(maskInput)
  const graph = graphOf(context.graph, context.workflow, context.entry, context.template, request.graph)
  const availableNodes = normalizeAvailableNodes(
    context.availableNodes,
    context.objectInfo,
    context.capabilities?.availableNodes,
  )

  if (parent.missingFromJobs) {
    add('parent_image_not_found', 'revision.parentImageId', '当前任务记录中找不到父作品，请重新选择原图后再续改。')
  }
  if (parent.job && request.project !== undefined && parent.job.project !== request.project) {
    add('project_mismatch', 'project', '当前项目没有这张作品，请切换到原项目。')
  }
  if (!instruction) {
    add('instruction_required', 'instruction', '请说明希望修改的内容。')
  }

  let editSource = normalizedEdit.value
  if (normalizedEdit.invalid) {
    add('invalid_original_image', 'editSource', '原图引用无效；请选择已登记的 Studio 作品、图库作品或参考素材。')
  } else if (!editSource) {
    const shouldUseParentImage = kind === EDIT_KINDS.local
      || Boolean(parent.job?.editSource && [EDIT_KINDS.tone, EDIT_KINDS.revise].includes(kind))
    if (shouldUseParentImage && imageId) {
      const derived = normalizeImageReference({source: 'studio', id: imageId})
      if (derived.invalid) {
        add('invalid_original_image', 'editSource', '父作品编号不能作为 Studio 原图引用，请重新选择原图。')
      } else {
        editSource = derived.value
      }
    }
  }

  const workflowId = firstText(actual?.workflow, parent.job?.template, context.workflowId)
  const family = familyName(request.family)
    || familyName(parent.job?.family)
    || familyName(context.family)
    || workflowFamily(workflowId)
  if (editSource && family && !EDIT_FAMILIES.has(family)) {
    add('image_edit_unsupported', 'editSource', `${family} 系列不接受原图编辑，请改用 Qwen、FIBO2 或明确支持遮罩编辑的工作流。`)
  }
  if (!editSource && !normalizedEdit.invalid) {
    if (family === 'fibo2') {
      add('original_image_required', 'editSource', 'FIBO2 Edit Turbo 必须提供原图，请先选择 Studio 作品、图库作品或参考素材。')
    } else if (kind === EDIT_KINDS.local) {
      add('original_image_required', 'editSource', '局部编辑需要原图引用；请选择 Studio 作品、图库作品或参考素材。')
    }
  }

  let finalPrompt = ''
  let promptSource = ''
  if (kind === EDIT_KINDS.tone || kind === EDIT_KINDS.revise) {
    if (!actual) {
      add('render_record_required', 'renderRecord', '旧作品缺少实际参数记录，无法沿用底模、工作流与提示词。')
    }
    if (actual && !cleanText(actual.workflowHash)) {
      add('workflow_version_missing', 'renderRecord.workflowHash', '作品缺少工作流版本记录，无法核对续改使用的骨干版本。')
    }
    const originalPrompt = firstText(
      actual?.prompt,
      context.originalPrompt,
      request.originalPrompt,
      request.prompt !== instruction ? request.prompt : '',
    )
    if (!originalPrompt) {
      add('original_prompt_required', 'renderRecord.prompt', '缺少原图的最终提示词，无法基于实际参数续改。')
    } else if (kind === EDIT_KINDS.tone && instruction) {
      try {
        const generated = revisionPrompt(originalPrompt, instruction, rewrittenPrompt)
        finalPrompt = generated.text
        promptSource = 'tone-rewrite'
      } catch (error) {
        add('tone_prompt_unavailable', 'instruction', error instanceof Error ? error.message : '无法生成纯调色提示词。')
      }
    } else if (kind === EDIT_KINDS.revise) {
      if (!rewrittenPrompt) {
        add('rewritten_prompt_required', 'rewrittenPrompt', '请提供修改后的完整提示词，或使用 AI 优化后再生成。')
      } else if (rewrittenPrompt === instruction || rewrittenPrompt === originalPrompt) {
        add('rewritten_prompt_required', 'rewrittenPrompt', '修改后的完整提示词必须区别于原提示词和修改指令。')
      } else {
        finalPrompt = rewrittenPrompt
        promptSource = 'full-rewrite'
      }
    }
  } else if (kind === EDIT_KINDS.local) {
    finalPrompt = rewrittenPrompt || instruction
    promptSource = rewrittenPrompt ? 'local-rewrite' : 'local-instruction'
  }

  let capabilities = null
  if (kind === EDIT_KINDS.local) {
    if (normalizedMask.invalid) {
      add('invalid_mask', 'mask', '遮罩引用无效；请提供已登记的遮罩、安全的上传文件名或 PNG/WebP/JPEG 数据。')
    } else if (!normalizedMask.value) {
      add('mask_required', 'mask', '局部编辑需要与原图对齐的遮罩，并明确遮罩内的重绘区域。')
    }
    const mask = normalizedMask.value
    const {width, height} = sizeOf(actual)
    if (mask?.width && width && mask.width !== width || mask?.height && height && mask.height !== height) {
      add('mask_size_mismatch', 'mask', '遮罩尺寸与原图不一致；请提供与原图同尺寸的遮罩。', {
        expected: {width: width ?? null, height: height ?? null},
        actual: {width: mask.width ?? null, height: mask.height ?? null},
      })
    }
    capabilities = inspectLocalEditCapabilities(graph, {availableNodes})
    blockers.push(...capabilities.blockers)
  }

  const preserved = preservedRecord(actual, parent.job)
  const ok = blockers.length === 0
  if (!ok) {
    return {
      ok: false,
      kind,
      strategy: STRATEGIES[kind],
      requirements: {
        originalPrompt: [EDIT_KINDS.tone, EDIT_KINDS.revise].includes(kind),
        rewrittenPrompt: kind === EDIT_KINDS.revise,
        imageReference: kind === EDIT_KINDS.local || Boolean(editSource),
        mask: kind === EDIT_KINDS.local,
        maskNodes: kind === EDIT_KINDS.local,
      },
      capabilities,
      blockers,
      missing: blockers,
      plan: null,
      preserved,
    }
  }

  const revisionPlan = {
    mode: 'revise',
    ...(imageId ? {parentImageId: imageId} : {}),
    instruction,
  }
  if (rewrittenPrompt && kind !== EDIT_KINDS.tone) revisionPlan.rewrittenPrompt = rewrittenPrompt
  for (const key of ['manual', 'keepSeed', 'keepSize']) {
    if (typeof revision[key] === 'boolean') revisionPlan[key] = revision[key]
  }
  if ([EDIT_KINDS.tone, EDIT_KINDS.revise].includes(kind) && cleanText(actual?.workflowHash)) {
    revisionPlan.expectedHash = actual.workflowHash
  }

  const plan = {
    prompt: finalPrompt,
    promptSource,
    count: 1,
    revision: revisionPlan,
  }
  const project = firstText(request.project, parent.project)
  if (project) plan.project = project
  if (family) plan.family = family
  if (editSource) plan.editSource = structuredClone(editSource)
  if (kind === EDIT_KINDS.local) plan.mask = structuredClone(normalizedMask.value)
  if (kind === EDIT_KINDS.tone) {
    const workflow = firstText(actual?.workflow, parent.job?.template)
    if (workflow) plan.workflow = workflow
    if (actual?.steps !== undefined) plan.steps = actual.steps
    const {width, height} = sizeOf(actual)
    if (width) plan.width = width
    if (height) plan.height = height
    const seed = firstValue(parent.image?.seed, actual?.seed)
    if (seed !== undefined) plan.seed = seed
    plan.ignoreMemory = true
  }

  return {
    ok: true,
    kind,
    strategy: STRATEGIES[kind],
    requirements: {
      originalPrompt: [EDIT_KINDS.tone, EDIT_KINDS.revise].includes(kind),
      rewrittenPrompt: kind === EDIT_KINDS.revise,
      imageReference: kind === EDIT_KINDS.local || Boolean(editSource),
      mask: kind === EDIT_KINDS.local,
      maskNodes: kind === EDIT_KINDS.local,
    },
    capabilities,
    blockers: [],
    missing: [],
    plan,
    preserved,
  }
}

export const planLocalEditConsistency = composeLocalEditConsistency
