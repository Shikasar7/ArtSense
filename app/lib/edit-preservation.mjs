const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const MASK_POLARITIES = new Set(['white_edit', 'black_edit'])
const MASK_CHANNELS = new Set(['alpha', 'red', 'green', 'blue'])
const MAX_FEATHER_PX = 100
const INNER_FEATHER_NODE = 'ImageBlur'

export const PRESERVE25_VERSION = 'preserve25.v1'

export const PRESERVE25_NODE_GROUPS = Object.freeze({
  model: Object.freeze([
    'UNETLoader',
    'CLIPLoader',
    'VAELoader',
    'JosiaLoraStack',
    'QwenImage21Cache',
  ]),
  editor: Object.freeze([
    'TextEncodeQwenImage21',
    'TextEncodeQwenImageEdit',
    'TextEncodeQwenImageEditPlus',
    'TextEncodeFibo2',
    'ReferenceLatent',
  ]),
  geometry: Object.freeze([
    'EmptySD3LatentImage',
    'ResizeAndPadImage',
    'ImageScale',
  ]),
  mask: Object.freeze([
    'LoadImage',
    'LoadImageMask',
    'ImageToMask',
    'MaskToImage',
    'GrowMask',
    'FeatherMask',
    INNER_FEATHER_NODE,
    'ThresholdMask',
    'ToBinaryMask',
    'InvertMask',
    'MaskComposite',
  ]),
  inpaint: Object.freeze([
    'VAEEncode',
    'VAEEncodeForInpaint',
    'VAEEncodeTiled',
    'SetLatentNoiseMask',
    'InpaintModelConditioning',
    'ConditioningSetMask',
  ]),
  controlnet: Object.freeze([
    'ControlNetLoader',
    'ControlNetApplyAdvanced',
    'ControlNetInpaintingAliMamaApply',
  ]),
  output: Object.freeze([
    'ImageCompositeMasked',
    'KSampler',
    'VAEDecode',
    'SaveImage',
  ]),
})

export const PRESERVE25_NODE_WHITELIST = Object.freeze(
  Object.values(PRESERVE25_NODE_GROUPS).flat(),
)

const REQUIRED_INPUTS = Object.freeze({
  LoadImage: ['image'],
  LoadImageMask: ['image', 'channel'],
  ImageToMask: ['image', 'channel'],
  ThresholdMask: ['mask', 'value'],
  ToBinaryMask: ['mask', 'threshold'],
  InvertMask: ['mask'],
  MaskComposite: ['destination', 'source', 'x', 'y', 'operation'],
  ImageBlur: ['image', 'blur_radius', 'sigma'],
  ImageCompositeMasked: ['destination', 'source', 'x', 'y', 'resize_source', 'mask'],
  VAEEncode: ['pixels', 'vae'],
  VAEEncodeForInpaint: ['pixels', 'vae', 'mask', 'grow_mask_by'],
  InpaintModelConditioning: ['positive', 'negative', 'vae', 'pixels', 'mask', 'noise_mask'],
  SetLatentNoiseMask: ['samples', 'mask'],
  ControlNetLoader: ['control_net_name'],
  ControlNetApplyAdvanced: [
    'positive', 'negative', 'control_net', 'image', 'strength', 'start_percent', 'end_percent',
  ],
  ControlNetInpaintingAliMamaApply: [
    'positive', 'negative', 'control_net', 'vae', 'image', 'mask',
    'strength', 'start_percent', 'end_percent',
  ],
  TextEncodeQwenImage21: ['clip', 'prompt', 'negative_prompt', 'resolution', 'images'],
  TextEncodeFibo2: [
    'clip', 'prompt', 'negative_prompt', 'images', 'width', 'height', 'batch_size',
  ],
  KSampler: [
    'model', 'seed', 'steps', 'cfg', 'sampler_name', 'scheduler',
    'positive', 'negative', 'latent_image', 'denoise',
  ],
  VAEDecode: ['samples', 'vae'],
  SaveImage: ['images', 'filename_prefix'],
})

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isLink(value) {
  return Array.isArray(value) && value.length === 2
    && (typeof value[0] === 'string' || typeof value[0] === 'number')
    && Number.isInteger(value[1])
}

function normalizeFeatherPx(value) {
  if (value === undefined || value === null) return 0
  if (typeof value !== 'number' || !Number.isFinite(value)
    || value < 0 || value > MAX_FEATHER_PX) {
    throw Error(`自动区域羽化半径 featherPx 必须是 0 到 ${MAX_FEATHER_PX} 的数字`)
  }
  return value
}

function featherNodeParams(featherPx) {
  const px = normalizeFeatherPx(featherPx)
  if (px === 0) return null
  return {
    px,
    blurRadius: Math.max(1, Math.min(31, Math.round(px))),
    sigma: Math.max(0.1, Math.min(10, Math.round((px / 2) * 10) / 10)),
  }
}

function positiveDimension(value, name) {
  if (!isRecord(value) || !Number.isSafeInteger(value.width) || !Number.isSafeInteger(value.height)
    || value.width < 1 || value.height < 1 || value.width > 16384 || value.height > 16384) {
    throw Error(`${name} 必须包含 1 到 16384 的整数宽高`)
  }
  return { width: value.width, height: value.height }
}

function normalizeFamily(value) {
  const family = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!['krea2', 'moss', 'qwen', 'fibo2'].includes(family)) {
    throw Error('未知系列，无法选择局部一致性策略')
  }
  return family
}

function inputFields(node) {
  if (!isRecord(node) || !isRecord(node.input)) return null
  const fields = {}
  for (const section of ['required', 'optional']) {
    if (isRecord(node.input[section])) Object.assign(fields, node.input[section])
  }
  return fields
}

function schemaMatches(node, expected = []) {
  const fields = inputFields(node)
  if (!fields) return false
  return expected.every(name => Object.hasOwn(fields, name))
}

export function inspectPreserveNodes(objectInfo) {
  if (!isRecord(objectInfo)) throw Error('ComfyUI object_info 必须为节点映射')
  const available = []
  const invalid = []
  const missing = []
  for (const name of PRESERVE25_NODE_WHITELIST) {
    if (!Object.hasOwn(objectInfo, name) || objectInfo[name] == null) {
      missing.push(name)
      continue
    }
    if (!isRecord(objectInfo[name]) || !schemaMatches(objectInfo[name], REQUIRED_INPUTS[name])) {
      invalid.push(name)
      continue
    }
    available.push(name)
  }
  const present = new Set(available)
  const has = name => present.has(name)
  const maskLoad = has('LoadImageMask')
  const binaryMask = has('ThresholdMask')
  const latentSource = (has('SetLatentNoiseMask') && has('VAEEncode'))
    || has('VAEEncodeForInpaint')
    || has('InpaintModelConditioning')
  const capabilities = {
    loadImage: has('LoadImage'),
    imageToMask: has('ImageToMask'),
    maskLoad,
    binaryMask,
    binaryMaskNode: has('ThresholdMask') ? 'ThresholdMask' : null,
    invertMask: has('InvertMask'),
    maskComposite: has('MaskComposite'),
    maskGaussianBlur: has(INNER_FEATHER_NODE),
    innerMaskFeather: has('MaskComposite') && has(INNER_FEATHER_NODE),
    imageCompositeNode: has('ImageCompositeMasked'),
    vaeDecode: has('VAEDecode'),
    saveImage: has('SaveImage'),
    pixelComposite: has('ImageCompositeMasked') && maskLoad && binaryMask
      && has('LoadImage') && has('VAEDecode') && has('SaveImage'),
    maskedSampling: maskLoad && binaryMask && latentSource,
    nativeOriginalChain: has('LoadImage') && has('VAEEncode') && has('SetLatentNoiseMask'),
    setLatentNoiseMask: has('SetLatentNoiseMask'),
    vaeEncode: has('VAEEncode'),
    vaeEncodeForInpaint: has('VAEEncodeForInpaint'),
    inpaintModelConditioning: has('InpaintModelConditioning'),
    conditioningSetMask: has('ConditioningSetMask'),
    controlNetLoader: has('ControlNetLoader'),
    controlNetApply: has('ControlNetApplyAdvanced'),
    controlNetInpaintApply: has('ControlNetInpaintingAliMamaApply'),
    qwen21: has('TextEncodeQwenImage21'),
    qwenEdit: has('TextEncodeQwenImageEdit'),
    qwenEditPlus: has('TextEncodeQwenImageEditPlus'),
    fibo2: has('TextEncodeFibo2'),
  }
  return {
    version: PRESERVE25_VERSION,
    nodeCount: Object.keys(objectInfo).length,
    available: available.sort(),
    invalid: invalid.sort(),
    missing: missing.sort(),
    capabilities,
  }
}

export function assessPreservationGeometry({ image, mask, result, family } = {}) {
  const original = positiveDimension(image, '原图')
  const selection = positiveDimension(mask, '遮罩')
  const output = result == null ? null : positiveDimension(result, '生成结果')
  const maskMatches = selection.width === original.width && selection.height === original.height
  const resultMatches = output === null
    ? null
    : output.width === original.width && output.height === original.height
  const grid = family === 'qwen' ? 32 : family === 'fibo2' ? 16 : null
  const gridAdjusted = grid !== null
    && (original.width % grid !== 0 || original.height % grid !== 0)
  const warnings = []
  if (!maskMatches) {
    warnings.push('遮罩尺寸与原图不一致，缩放遮罩会改变选区边界，不能保证选区外像素不变。')
  }
  if (resultMatches === false) {
    warnings.push('生成结果尺寸与原图不同，合成前会缩放生成图；选区外像素仍取原图，但选区内可能出现轻微对齐偏差。')
  }
  if (gridAdjusted) {
    warnings.push(`原图尺寸不是 ${grid} 的整数倍，${family} 编辑链会先对齐网格，选区内外的边界需要人工复核。`)
  }
  return {
    original,
    mask: selection,
    ...(output === null ? {} : { result: output }),
    maskMatches,
    resultMatches,
    outsideExact: maskMatches,
    alignment: resultMatches === null
      ? 'unverified'
      : resultMatches ? 'pixel_aligned' : 'source_resampled',
    gridAdjusted,
    warnings,
  }
}

function requiredExactNodes(
  capabilities,
  family,
  maskPolarity,
  nativeOriginal = false,
  featherPx = 0,
) {
  const missing = []
  const editor = family === 'qwen'
    ? 'TextEncodeQwenImage21'
    : family === 'fibo2'
      ? 'TextEncodeFibo2'
      : null
  if (editor && !(family === 'qwen' ? capabilities.qwen21 : capabilities.fibo2)) {
    missing.push(editor)
  }
  if (nativeOriginal) {
    if (!capabilities.vaeEncode) missing.push('VAEEncode')
    if (!capabilities.setLatentNoiseMask) missing.push('SetLatentNoiseMask')
  }
  if (!capabilities.loadImage) missing.push('LoadImage')
  if (!capabilities.maskLoad) missing.push('LoadImageMask')
  if (!capabilities.binaryMask) missing.push('ThresholdMask')
  if (!capabilities.imageCompositeNode) missing.push('ImageCompositeMasked')
  if (!capabilities.vaeDecode) missing.push('VAEDecode')
  if (!capabilities.saveImage) missing.push('SaveImage')
  if (maskPolarity === 'black_edit' && !capabilities.invertMask) missing.push('InvertMask')
  if (featherPx > 0) {
    if (!capabilities.maskGaussianBlur) missing.push(INNER_FEATHER_NODE)
    if (!capabilities.maskComposite) missing.push('MaskComposite')
  }
  return [...new Set(missing)]
}

function controlNetReport(capabilities, compatibleModelDeclared) {
  const nodesAvailable = capabilities.controlNetLoader
    && (capabilities.controlNetApply || capabilities.controlNetInpaintApply)
  return {
    nodesAvailable,
    compatibleModelDeclared: compatibleModelDeclared === true,
    usedForExactGuarantee: false,
  }
}

export function choosePreservationPlan({
  family,
  objectInfo,
  capabilities,
  hasMask = true,
  maskPolarity = 'white_edit',
  geometry,
  requireOutsideUnchanged = false,
  allowDegrade = true,
  controlNetCompatible = false,
  nativeOriginal = false,
  featherPx = 0,
} = {}) {
  const normalizedFamily = normalizeFamily(family)
  if (!MASK_POLARITIES.has(maskPolarity)) throw Error('遮罩极性只支持 white_edit 或 black_edit')
  const normalizedFeatherPx = normalizeFeatherPx(featherPx)
  const resolved = capabilities ?? inspectPreserveNodes(objectInfo).capabilities
  if (!isRecord(resolved)) throw Error('缺少可用的 ComfyUI 节点能力')
  const nativeRequested = (normalizedFamily === 'moss' || normalizedFamily === 'krea2')
    && nativeOriginal === true
  const editorAvailable = normalizedFamily === 'qwen'
    ? resolved.qwen21 === true
    : normalizedFamily === 'fibo2'
      ? resolved.fibo2 === true
      : nativeRequested
  const controlNet = controlNetReport(resolved, controlNetCompatible)
  const base = {
    version: PRESERVE25_VERSION,
    family: normalizedFamily,
    hasMask: hasMask === true,
    maskPolarity,
    outsidePreservation: 'not_guaranteed',
    exactOutside: false,
    degraded: false,
    blocked: false,
    canGenerate: false,
    requiresConfirmation: false,
    missing: [],
    requiredNodes: [],
    warnings: [],
    reasons: [],
    notice: '',
    controlNet,
  }
  if (!editorAvailable) {
    return {
      ...base,
      strategy: 'blocked',
      blocked: true,
      missing: normalizedFamily === 'qwen'
        ? ['TextEncodeQwenImage21']
        : normalizedFamily === 'fibo2'
          ? ['TextEncodeFibo2']
          : ['原图编辑系列'],
      reasons: [normalizedFamily === 'qwen' || normalizedFamily === 'fibo2'
        ? `当前缺少 ${normalizedFamily} 原图编辑编码器，不能静默切换到其他系列。`
        : `${normalizedFamily} 是文生图系列，当前没有可用的原图续改路径。`],
      notice: '缺少当前系列的原图编辑编码器，未提交生成。',
    }
  }
  if (!hasMask) {
    if (requireOutsideUnchanged || nativeRequested) {
      return {
        ...base,
        strategy: 'blocked',
        blocked: true,
        missing: ['MASK'],
        reasons: ['要求选区外保持不变，但没有提供选区遮罩。'],
        notice: '缺少选区遮罩，无法保证选区外不变。',
      }
    }
    return {
      ...base,
      strategy: 'full_frame',
      outsidePreservation: 'not_applicable',
      canGenerate: true,
      requiredNodes: [normalizedFamily === 'qwen'
        ? 'TextEncodeQwenImage21'
        : 'TextEncodeFibo2'],
      notice: '没有选区，按整图续改处理。',
    }
  }
  const assessedGeometry = geometry === undefined || geometry === null
    ? null
    : (Object.hasOwn(geometry, 'outsideExact')
      ? geometry
      : assessPreservationGeometry({ ...geometry, family: normalizedFamily }))
  const geometryWarnings = Array.isArray(assessedGeometry?.warnings)
    ? assessedGeometry.warnings
    : []
  const exactMissing = requiredExactNodes(
    resolved,
    normalizedFamily,
    maskPolarity,
    nativeRequested,
    normalizedFeatherPx,
  )
  if (assessedGeometry?.outsideExact === false) exactMissing.push('MATCHING_MASK_SIZE')
  const exactCapable = exactMissing.length === 0
  if (exactCapable) {
    const primaryNodes = nativeRequested
      ? ['LoadImage', 'VAEEncode', 'SetLatentNoiseMask']
      : [normalizedFamily === 'qwen' ? 'TextEncodeQwenImage21' : 'TextEncodeFibo2', 'LoadImage']
    return {
      ...base,
      strategy: 'pixel_composite',
      outsidePreservation: 'exact',
      exactOutside: true,
      canGenerate: true,
      requiredNodes: [
        ...primaryNodes,
        'LoadImageMask',
        'ThresholdMask',
        'ImageCompositeMasked',
        'VAEDecode',
        'SaveImage',
        ...(maskPolarity === 'black_edit' ? ['InvertMask'] : []),
        ...(normalizedFeatherPx > 0 ? [INNER_FEATHER_NODE, 'MaskComposite'] : []),
      ],
      warnings: [...geometryWarnings],
      reasons: [nativeRequested
        ? normalizedFeatherPx > 0
          ? '原图经 VAEEncode 与二值硬遮罩进入采样，最终合成只使用硬遮罩内侧羽化，选区外仍严格取原图。'
          : '原图经 VAEEncode 与同一二值遮罩进入采样，最终通过像素合成直接保留选区外原图。'
        : normalizedFeatherPx > 0
          ? '最终合成只使用原二值硬遮罩内侧的羽化遮罩，硬遮罩外仍直接使用原图。'
          : '最终图通过二值选区遮罩与原图合成，遮罩为 0 的像素直接使用原图。'],
      notice: nativeRequested
        ? normalizedFeatherPx > 0
          ? '按选区局部续改，潜空间保留硬遮罩，最终合成在内侧羽化，选区外像素严格保留。'
          : '按选区局部续改，原图进入潜空间采样，选区外像素以原图合成保留。'
        : normalizedFeatherPx > 0
          ? '按选区局部续改，最终合成在硬遮罩内侧羽化，选区外像素严格保留。'
          : '按选区局部续改，选区外像素以原图合成保留。',
    }
  }
  if (normalizedFeatherPx > 0 && exactMissing.length > 0) {
    return {
      ...base,
      strategy: 'blocked',
      blocked: true,
      missing: [...new Set(exactMissing)],
      warnings: [...geometryWarnings],
      reasons: ['自动区域需要可验证的内侧羽化节点，不能静默退回硬边合成。'],
      notice: '缺少自动区域内侧羽化所需节点，未提交生成。',
    }
  }
  if (nativeRequested && exactMissing.length > 0) {
    return {
      ...base,
      strategy: 'blocked',
      blocked: true,
      missing: [...new Set(exactMissing)],
      warnings: [...geometryWarnings],
      reasons: [`${normalizedFamily} 原生局部编辑缺少可验证的原图编码或像素合成链。`],
      notice: '缺少 MOSS/Krea2 原生原图编码或像素合成所需节点，未提交生成。',
    }
  }
  if (requireOutsideUnchanged || !allowDegrade) {
    return {
      ...base,
      strategy: 'blocked',
      blocked: true,
      degraded: true,
      missing: [...new Set(exactMissing)],
      warnings: [...geometryWarnings],
      reasons: ['缺少可验证的像素级选区外保留链，严格模式不允许降级提交。'],
      notice: '缺少局部一致性所需节点，未提交生成。',
    }
  }
  const commonWarnings = [
    ...geometryWarnings,
    '当前未使用像素级最终合成，不能保证选区外像素保持不变。',
  ]
  if (resolved.maskedSampling) {
    return {
      ...base,
      strategy: 'masked_sampling',
      degraded: true,
      canGenerate: true,
      requiresConfirmation: true,
      missing: [...new Set(exactMissing)],
      requiredNodes: [
        normalizedFamily === 'qwen' ? 'TextEncodeQwenImage21' : 'TextEncodeFibo2',
        'MASK',
        'SetLatentNoiseMask',
      ],
      warnings: commonWarnings,
      reasons: ['可用遮罩约束采样，但 VAE 解码可能改变选区外像素。'],
      notice: '已降级为遮罩约束采样，选区外不保证不变，需要明确确认。',
    }
  }
  return {
    ...base,
    strategy: 'full_frame',
    degraded: true,
    canGenerate: true,
    requiresConfirmation: true,
    missing: [...new Set(exactMissing)],
    requiredNodes: [normalizedFamily === 'qwen' ? 'TextEncodeQwenImage21' : 'TextEncodeFibo2'],
    warnings: commonWarnings,
    reasons: ['没有局部合成或可用遮罩采样链，只能执行整图续改。'],
    notice: '已降级为整图续改，选区外不保证不变，需要明确确认。',
  }
}

export function preservationRecord(plan, details = {}) {
  if (!isRecord(plan)) throw Error('缺少局部一致性计划')
  if (plan.exactOutside === true && plan.strategy !== 'pixel_composite') {
    throw Error('只有像素级合成策略可以声明选区外严格不变')
  }
  if (plan.outsidePreservation === 'exact' && plan.exactOutside !== true) {
    throw Error('局部一致性记录自相矛盾')
  }
  const warnings = Array.isArray(plan.warnings)
    ? plan.warnings.filter(item => typeof item === 'string' && item.trim()).slice(0, 12)
    : []
  const missing = Array.isArray(plan.missing)
    ? plan.missing.filter(item => typeof item === 'string' && item.trim()).slice(0, 24)
    : []
  const mask = isRecord(details.mask)
    ? {
        ...(typeof details.mask.channel === 'string' && MASK_CHANNELS.has(details.mask.channel)
          ? { channel: details.mask.channel }
          : {}),
        ...(Number.isSafeInteger(details.mask.width) ? { width: details.mask.width } : {}),
        ...(Number.isSafeInteger(details.mask.height) ? { height: details.mask.height } : {}),
        ...(Number.isFinite(details.mask.threshold) ? { threshold: details.mask.threshold } : {}),
        ...(typeof details.mask.featherPx === 'number' && Number.isFinite(details.mask.featherPx)
          && details.mask.featherPx > 0
          ? { featherPx: details.mask.featherPx }
          : {}),
        ...(details.mask.featherMode === 'inner' ? { featherMode: 'inner' } : {}),
        ...(typeof details.mask.digest === 'string' && /^[a-f0-9]{64}$/.test(details.mask.digest)
          ? { digest: details.mask.digest }
          : {}),
      }
    : null
  const feather = isRecord(details.feather)
    ? {
        ...(typeof details.feather.px === 'number' && Number.isFinite(details.feather.px)
          && details.feather.px > 0
          ? { px: details.feather.px }
          : {}),
        ...(details.feather.mode === 'inner' ? { mode: 'inner' } : {}),
        ...(details.feather.node === INNER_FEATHER_NODE
          ? { node: INNER_FEATHER_NODE }
          : {}),
        ...(Number.isSafeInteger(details.feather.blurRadius)
          ? { blurRadius: details.feather.blurRadius }
          : {}),
        ...(typeof details.feather.sigma === 'number' && Number.isFinite(details.feather.sigma)
          ? { sigma: details.feather.sigma }
          : {}),
        ...(details.feather.outsideLeak === false ? { outsideLeak: false } : {}),
      }
    : null
  const allowedAlignment = new Set(['pixel_aligned', 'source_resampled', 'unverified'])
  const alignment = allowedAlignment.has(details.alignment)
    ? details.alignment
    : allowedAlignment.has(plan.geometry?.alignment)
      ? plan.geometry.alignment
      : undefined
  const nodeIds = isRecord(details.nodeIds)
    ? Object.fromEntries(
        [
          'original', 'mask', 'invert', 'binary', 'feather', 'maskMultiply',
          'encode', 'noiseMask', 'composite',
        ]
          .filter(key => typeof details.nodeIds[key] === 'string' || Number.isInteger(details.nodeIds[key]))
          .map(key => [key, String(details.nodeIds[key])]),
      )
    : null
  return {
    version: PRESERVE25_VERSION,
    strategy: plan.strategy,
    outsidePreservation: plan.outsidePreservation,
    exactOutside: plan.exactOutside === true,
    degraded: plan.degraded === true,
    blocked: plan.blocked === true,
    requiresConfirmation: plan.requiresConfirmation === true,
    maskPolarity: plan.maskPolarity,
    ...(mask ? { mask } : {}),
    ...(feather && Object.keys(feather).length ? { feather } : {}),
    ...(alignment ? { alignment } : {}),
    ...(missing.length ? { missing } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(nodeIds && Object.keys(nodeIds).length ? { nodeIds } : {}),
  }
}

function entriesOfType(graph, classType) {
  return Object.entries(graph).filter(([, node]) => node?.class_type === classType)
}

function uniqueNode(graph, classType, message) {
  const entries = entriesOfType(graph, classType)
  if (entries.length !== 1) throw Error(message)
  return entries[0]
}

function allocateNodeId(graph) {
  let maximum = 0
  for (const id of Object.keys(graph)) {
    if (!/^\d+$/.test(id)) continue
    const value = Number(id)
    if (Number.isSafeInteger(value) && value > maximum) maximum = value
  }
  return String(maximum + 1)
}

function dependsOn(graph, link, targetId, seen = new Set()) {
  if (!isLink(link)) return false
  const id = String(link[0])
  if (id === String(targetId)) return true
  if (seen.has(id)) return false
  seen.add(id)
  const inputs = graph[id]?.inputs
  if (!isRecord(inputs)) return false
  return Object.values(inputs).some(value => dependsOn(graph, value, targetId, seen))
}

function safeMaskImageName(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || CONTROL.test(value)) return false
  const normalized = value.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[a-z]:\//i.test(normalized)) return false
  return normalized.split('/').every(part => part && part !== '.' && part !== '..')
}

function latentReachesEncoder(graph, link, encoderId) {
  let current = link
  for (let depth = 0; depth < 16; depth += 1) {
    if (!isLink(current)) return false
    const id = String(current[0])
    if (id === String(encoderId)) return current[1] === 2
    const node = graph[id]
    if (node?.class_type !== 'SetLatentNoiseMask') return false
    current = node.inputs?.samples
  }
  return false
}

function sameLink(left, right) {
  return isLink(left) && isLink(right)
    && String(left[0]) === String(right[0])
    && left[1] === right[1]
}

function linkTarget(graph, link) {
  return isLink(link) ? graph[String(link[0])] : null
}

function hasStepEditor(graph) {
  return entriesOfType(graph, 'TextEncodeQwenImage21').length > 0
    || entriesOfType(graph, 'TextEncodeFibo2').length > 0
}

function isBinaryMaskNode(node) {
  return ['ThresholdMask', 'ToBinaryMask'].includes(node?.class_type)
}

function inspectCompositeMaskChain(graph, finalMask) {
  if (!isLink(finalMask) || finalMask[1] !== 0) throw Error('像素合成缺少选区遮罩')
  const finalNode = graph[String(finalMask[0])]
  let hardMask = finalMask
  let feather = null
  if (finalNode?.class_type === 'MaskComposite') {
    const fields = finalNode.inputs ?? {}
    if (fields.operation !== 'multiply' || fields.x !== 0 || fields.y !== 0) {
      throw Error('自动区域内侧羽化必须用 MaskComposite multiply 且坐标为 0，禁止向硬遮罩外扩散')
    }
    const links = [fields.destination, fields.source]
    if (links.some(link => !isLink(link) || link[1] !== 0)) {
      throw Error('自动区域羽化遮罩连接无效')
    }
    const nodes = links.map(link => graph[String(link[0])])
    const blurIndex = nodes.findIndex(node => node?.class_type === INNER_FEATHER_NODE)
    const hardIndex = nodes.findIndex(node => isBinaryMaskNode(node))
    if (blurIndex < 0 || hardIndex < 0 || blurIndex === hardIndex) {
      throw Error('自动区域羽化必须先模糊原二值硬遮罩，再以 multiply 乘回同一硬遮罩')
    }
    hardMask = links[hardIndex]
    const blurNode = nodes[blurIndex]
    if (!sameLink(blurNode.inputs?.image, hardMask)) {
      throw Error('自动区域模糊节点必须直接读取原二值硬遮罩')
    }
    const blurRadius = blurNode.inputs?.blur_radius
    const sigma = blurNode.inputs?.sigma
    if (!Number.isSafeInteger(blurRadius) || blurRadius < 1 || blurRadius > 31
      || typeof sigma !== 'number' || !Number.isFinite(sigma) || sigma < 0.1 || sigma > 10) {
      throw Error('自动区域羽化参数无效')
    }
    feather = {
      blurNodeId: String(links[blurIndex][0]),
      multiplyNodeId: String(finalMask[0]),
      blurRadius,
      sigma,
    }
  } else if (!isBinaryMaskNode(finalNode)) {
    throw Error('像素合成遮罩必须先二值化')
  }
  if (!isLink(hardMask) || hardMask[1] !== 0) throw Error('二值遮罩连接无效')
  const binary = graph[String(hardMask[0])]
  if (!isBinaryMaskNode(binary)) throw Error('像素合成遮罩必须先二值化')
  return {hardMask, binary, feather}
}

function validateNativeOriginalChain(graph, {
  originalId,
  sampler,
  decoder,
  hardMask,
}) {
  const noiseMasks = entriesOfType(graph, 'SetLatentNoiseMask')
  if (noiseMasks.length !== 1) {
    throw Error('MOSS/Krea2 原生局部编辑需要唯一的 SetLatentNoiseMask 节点')
  }
  const [noiseMaskId, noiseMask] = noiseMasks[0]
  if (!isLink(sampler.inputs?.latent_image)
    || String(sampler.inputs.latent_image[0]) !== String(noiseMaskId)
    || sampler.inputs.latent_image[1] !== 0) {
    throw Error('MOSS/Krea2 的 KSampler.latent_image 必须连接唯一的 SetLatentNoiseMask 节点')
  }
  if (!isLink(noiseMask.inputs?.samples) || noiseMask.inputs.samples[1] !== 0) {
    throw Error('SetLatentNoiseMask 的 samples 必须连接 VAEEncode 输出')
  }
  const encodeId = String(noiseMask.inputs.samples[0])
  const encode = graph[encodeId]
  if (encode?.class_type !== 'VAEEncode') {
    throw Error('SetLatentNoiseMask 的 samples 必须来自 VAEEncode')
  }
  if (entriesOfType(graph, 'VAEEncode').length !== 1) {
    throw Error('MOSS/Krea2 原生局部编辑需要唯一的 VAEEncode 节点')
  }
  if (!isLink(encode.inputs?.pixels)
    || String(encode.inputs.pixels[0]) !== String(originalId)
    || encode.inputs.pixels[1] !== 0) {
    throw Error('VAEEncode 的 pixels 必须直接连接唯一原图 LoadImage')
  }
  if (!isLink(encode.inputs?.vae)
    || !isLink(decoder.inputs?.vae)
    || !sameLink(encode.inputs.vae, decoder.inputs.vae)) {
    throw Error('VAEEncode 必须复用 VAEDecode 的同一 VAE 连接')
  }
  if (!isLink(noiseMask.inputs?.mask)
    || !isLink(hardMask)
    || !sameLink(noiseMask.inputs.mask, hardMask)) {
    throw Error('SetLatentNoiseMask 必须保留原二值硬遮罩，不能被羽化遮罩替换')
  }
  return {originalId: String(originalId), encodeId, noiseMaskId}
}

export function encoderUsesOriginalImage(graph, family, encoderId, originalId) {
  const encoder = graph?.[String(encoderId)]
  const imageLink = encoder?.inputs?.['images.image_1']
  if (!isLink(imageLink) || imageLink[1] !== 0) return false
  if (String(imageLink[0]) === String(originalId)) return true
  if (family !== 'qwen') return false
  const resized = graph?.[String(imageLink[0])]
  return resized?.class_type === 'ResizeAndPadImage'
    && isLink(resized.inputs?.image)
    && String(resized.inputs.image[0]) === String(originalId)
    && resized.inputs.image[1] === 0
}

export function validateOutsideComposite(graph, options = {}) {
  if (!isRecord(graph)) throw Error('工作流图无效')
  let compositeId = options.compositeNodeId === undefined
    ? null
    : String(options.compositeNodeId)
  let saveId = options.saveNodeId === undefined ? null : String(options.saveNodeId)
  if (compositeId === null) compositeId = uniqueNode(graph, 'ImageCompositeMasked', '需要唯一的像素合成节点')[0]
  if (saveId === null) saveId = uniqueNode(graph, 'SaveImage', '需要唯一的输出节点')[0]
  const composite = graph[compositeId]
  const save = graph[saveId]
  if (composite?.class_type !== 'ImageCompositeMasked') throw Error('缺少像素合成节点')
  if (save?.class_type !== 'SaveImage') throw Error('缺少输出节点')
  if (!isLink(save.inputs?.images) || String(save.inputs.images[0]) !== compositeId
    || save.inputs.images[1] !== 0) {
    throw Error('输出节点未使用像素合成结果')
  }
  const inputs = composite.inputs ?? {}
  const destination = inputs.destination
  const source = inputs.source
  const mask = inputs.mask
  const originals = entriesOfType(graph, 'LoadImage')
  if (originals.length !== 1 || !isLink(destination)
    || String(destination[0]) !== String(originals[0][0]) || destination[1] !== 0) {
    throw Error('像素合成缺少原图目标')
  }
  if (!safeMaskImageName(originals[0][1]?.inputs?.image)) {
    throw Error('原图 LoadImage 文件名无效')
  }
  if (!isLink(source) || String(source[0]) === compositeId) throw Error('像素合成缺少生成图来源')
  const samplers = entriesOfType(graph, 'KSampler')
  const decoders = entriesOfType(graph, 'VAEDecode')
  if (samplers.length !== 1 || decoders.length !== 1
    || !dependsOn(graph, source, samplers[0][0])
    || !dependsOn(graph, source, decoders[0][0])) {
    throw Error('像素合成缺少生成图来源')
  }
  const {hardMask, binary} = inspectCompositeMaskChain(graph, mask)
  let current = binary.inputs?.mask
  if (!isLink(current)) throw Error('二值遮罩缺少输入')
  let cursor = graph[String(current[0])]
  if (cursor?.class_type === 'InvertMask') {
    current = cursor.inputs?.mask
    if (!isLink(current)) throw Error('遮罩反相节点缺少输入')
    cursor = graph[String(current[0])]
  }
  if (cursor?.class_type !== 'LoadImageMask') throw Error('二值遮罩未直接读取原尺寸遮罩图')
  if (inputs.x !== 0 || inputs.y !== 0 || typeof inputs.resize_source !== 'boolean') {
    throw Error('像素合成坐标或缩放设置无效')
  }
  const nativeChain = !hasStepEditor(graph) && (
    entriesOfType(graph, 'VAEEncode').some(([, node]) =>
      isLink(node?.inputs?.pixels)
      && String(node.inputs.pixels[0]) === String(originals[0][0])
      && node.inputs.pixels[1] === 0)
    || linkTarget(graph, samplers[0][1]?.inputs?.latent_image)?.class_type === 'SetLatentNoiseMask'
  )
  if (nativeChain) {
    validateNativeOriginalChain(graph, {
      originalId: originals[0][0],
      sampler: samplers[0][1],
      decoder: decoders[0][1],
      hardMask,
    })
  }
  return true
}

export function applyOutsideComposite(graph, {
  family,
  objectInfo,
  maskImage,
  maskChannel = 'red',
  maskPolarity = 'white_edit',
  threshold = 0.5,
  geometry,
  maskDigest,
  uploaded,
  featherPx,
  autoRegion,
} = {}) {
  if (!isRecord(graph)) throw Error('工作流图无效')
  if (!safeMaskImageName(maskImage)) throw Error('遮罩图名称无效')
  if (!MASK_CHANNELS.has(maskChannel)) throw Error('遮罩通道无效')
  if (!MASK_POLARITIES.has(maskPolarity)) throw Error('遮罩极性只支持 white_edit 或 black_edit')
  if (autoRegion !== undefined && autoRegion !== null && !isRecord(autoRegion)) {
    throw Error('自动区域参数 autoRegion 无效，请重新规划')
  }
  if (featherPx === undefined && autoRegion !== undefined && autoRegion !== null
    && (autoRegion.featherPx === undefined || autoRegion.featherPx === null)) {
    throw Error('自动区域缺少羽化半径 featherPx，请重新规划')
  }
  const feather = featherNodeParams(
    featherPx !== undefined ? featherPx : autoRegion?.featherPx,
  )
  if (!Number.isFinite(threshold) || threshold < 0 || threshold >= 1) {
    throw Error('遮罩阈值必须在 0 到小于 1 之间')
  }
  if (!isRecord(geometry)) {
    throw Error('执行像素合成前必须核对原图、遮罩和生成结果的尺寸')
  }
  const normalizedFamily = normalizeFamily(family)
  const nativeRequested = normalizedFamily === 'moss' || normalizedFamily === 'krea2'
  if (nativeRequested
    && (typeof uploaded !== 'string'
      || !safeMaskImageName(uploaded)
      || uploaded === 'studio23-input.png'
      || !/\.png$/i.test(uploaded))) {
    throw Error('MOSS/Krea2 原生局部编辑缺少由受信上传提供的已上传原图 uploaded 文件名')
  }
  if (!isRecord(objectInfo)) throw Error('缺少 ComfyUI 节点能力')
  const inspection = inspectPreserveNodes(objectInfo)
  const plan = choosePreservationPlan({
    family: normalizedFamily,
    capabilities: inspection.capabilities,
    hasMask: true,
    maskPolarity,
    geometry,
    requireOutsideUnchanged: true,
    allowDegrade: false,
    nativeOriginal: nativeRequested,
    featherPx: feather?.px ?? 0,
  })
  if (!plan.canGenerate || plan.strategy !== 'pixel_composite') {
    throw Error(`缺少可保证选区外不变的局部编辑链：${plan.missing.join('、') || plan.notice}`)
  }
  const next = structuredClone(graph)
  const [samplerId, sampler] = uniqueNode(next, 'KSampler', '需要唯一的 KSampler 节点')
  const [decodeId, decode] = uniqueNode(next, 'VAEDecode', '需要唯一的 VAEDecode 节点')
  const [saveId, save] = uniqueNode(next, 'SaveImage', '需要唯一的 SaveImage 节点')
  let originalId
  let encodeNodeId
  let generated
  if (nativeRequested) {
    for (const classType of [
      'LoadImage',
      'LoadImageMask',
      'VAEEncode',
      'SetLatentNoiseMask',
      'ImageCompositeMasked',
    ]) {
      if (entriesOfType(next, classType).length > 0) {
        throw Error(`MOSS/Krea2 原生局部编辑只接受不含 ${classType} 的纯文生图骨干`)
      }
    }
    for (const field of ['model', 'positive', 'negative', 'latent_image']) {
      if (!isLink(sampler?.inputs?.[field])) {
        throw Error(`MOSS/Krea2 原生骨干的 KSampler 缺少有效 ${field} 连接`)
      }
    }
    if (!isLink(decode?.inputs?.vae)) {
      throw Error('MOSS/Krea2 原生编辑的 VAEDecode 缺少有效 VAE 连接')
    }
    if (!isLink(decode?.inputs?.samples) || !dependsOn(next, decode.inputs.samples, samplerId)) {
      throw Error('VAEDecode 没有接在 KSampler 采样结果之后')
    }
    generated = save?.inputs?.images
    if (!isLink(generated) || !dependsOn(next, generated, samplerId)
      || !dependsOn(next, generated, decodeId)) {
      throw Error('输出节点没有接在 VAE 解码结果之后')
    }
    const decodeVae = structuredClone(decode.inputs.vae)
    originalId = allocateNodeId(next)
    next[originalId] = {
      class_type: 'LoadImage',
      inputs: { image: uploaded },
    }
    encodeNodeId = allocateNodeId(next)
    next[encodeNodeId] = {
      class_type: 'VAEEncode',
      inputs: { pixels: [originalId, 0], vae: decodeVae },
    }
  } else {
    const editorClass = normalizedFamily === 'qwen' ? 'TextEncodeQwenImage21' : 'TextEncodeFibo2'
    const [encoderId] = uniqueNode(next, editorClass, `需要唯一的 ${editorClass} 节点`)
    const [existingOriginalId, original] = uniqueNode(
      next,
      'LoadImage',
      '需要唯一的原图 LoadImage 节点',
    )
    originalId = existingOriginalId
    if (!safeMaskImageName(original?.inputs?.image)) throw Error('原图 LoadImage 文件名无效')
    if (!encoderUsesOriginalImage(next, normalizedFamily, encoderId, originalId)) {
      throw Error('原图编辑编码器未使用原图 LoadImage')
    }
    if (!latentReachesEncoder(next, sampler?.inputs?.latent_image, encoderId)) {
      throw Error('原图编辑工作流尚未把编码器潜空间接入采样器')
    }
    if (!isLink(decode?.inputs?.samples) || !dependsOn(next, decode.inputs.samples, samplerId)) {
      throw Error('解码节点没有接在采样器之后')
    }
    generated = save?.inputs?.images
    if (!isLink(generated) || !dependsOn(next, generated, samplerId)
      || !dependsOn(next, generated, decodeId)) {
      throw Error('输出节点没有接在采样结果之后')
    }
  }
  const maskNodeId = allocateNodeId(next)
  next[maskNodeId] = {
    class_type: 'LoadImageMask',
    inputs: { image: maskImage, channel: maskChannel },
  }
  let maskLink = [maskNodeId, 0]
  let invertNodeId
  if (maskPolarity === 'black_edit') {
    invertNodeId = allocateNodeId(next)
    next[invertNodeId] = { class_type: 'InvertMask', inputs: { mask: maskLink } }
    maskLink = [invertNodeId, 0]
  }
  const binaryNodeId = allocateNodeId(next)
  next[binaryNodeId] = { class_type: 'ThresholdMask', inputs: { mask: maskLink, value: threshold } }
  let compositeMaskLink = [binaryNodeId, 0]
  let featherNodeId
  let maskMultiplyNodeId
  if (feather) {
    featherNodeId = allocateNodeId(next)
    next[featherNodeId] = {
      class_type: INNER_FEATHER_NODE,
      inputs: {
        image: [binaryNodeId, 0],
        blur_radius: feather.blurRadius,
        sigma: feather.sigma,
      },
    }
    maskMultiplyNodeId = allocateNodeId(next)
    next[maskMultiplyNodeId] = {
      class_type: 'MaskComposite',
      inputs: {
        destination: [binaryNodeId, 0],
        source: [featherNodeId, 0],
        x: 0,
        y: 0,
        operation: 'multiply',
      },
    }
    compositeMaskLink = [maskMultiplyNodeId, 0]
  }
  let noiseMaskNodeId
  if (nativeRequested) {
    noiseMaskNodeId = allocateNodeId(next)
    next[noiseMaskNodeId] = {
      class_type: 'SetLatentNoiseMask',
      inputs: {
        samples: [encodeNodeId, 0],
        mask: [binaryNodeId, 0],
      },
    }
    next[samplerId] = {
      ...sampler,
      inputs: {
        ...sampler.inputs,
        latent_image: [noiseMaskNodeId, 0],
      },
    }
  }
  const compositeNodeId = allocateNodeId(next)
  next[compositeNodeId] = {
    class_type: 'ImageCompositeMasked',
    inputs: {
      destination: [originalId, 0],
      source: generated,
      x: 0,
      y: 0,
      resize_source: true,
      mask: compositeMaskLink,
    },
  }
  next[saveId] = {
    ...save,
    inputs: { ...save.inputs, images: [compositeNodeId, 0] },
  }
  validateOutsideComposite(next, { compositeNodeId, saveNodeId: saveId })
  const assessed = !Object.hasOwn(geometry, 'outsideExact')
    ? assessPreservationGeometry({ ...geometry, family: normalizedFamily })
    : geometry
  if (assessed.outsideExact !== true) {
    throw Error('原图与遮罩尺寸不一致，无法保证选区外像素不变')
  }
  const record = preservationRecord(plan, {
    mask: {
      channel: maskChannel,
      threshold,
      ...(Number.isSafeInteger(assessed.mask?.width)
        ? { width: assessed.mask.width, height: assessed.mask.height }
        : {}),
      ...(typeof maskDigest === 'string' ? { digest: maskDigest } : {}),
      ...(feather ? { featherPx: feather.px, featherMode: 'inner' } : {}),
    },
    ...(feather ? {
      feather: {
        px: feather.px,
        mode: 'inner',
        node: INNER_FEATHER_NODE,
        blurRadius: feather.blurRadius,
        sigma: feather.sigma,
        outsideLeak: false,
      },
    } : {}),
    alignment: assessed?.alignment,
    nodeIds: {
      original: originalId,
      mask: maskNodeId,
      ...(invertNodeId ? { invert: invertNodeId } : {}),
      binary: binaryNodeId,
      ...(featherNodeId ? { feather: featherNodeId } : {}),
      ...(maskMultiplyNodeId ? { maskMultiply: maskMultiplyNodeId } : {}),
      ...(encodeNodeId ? { encode: encodeNodeId } : {}),
      ...(noiseMaskNodeId ? { noiseMask: noiseMaskNodeId } : {}),
      composite: compositeNodeId,
    },
  })
  return {
    graph: next,
    plan,
    record,
    nodeIds: {
      original: originalId,
      mask: maskNodeId,
      ...(invertNodeId ? { invert: invertNodeId } : {}),
      binary: binaryNodeId,
      ...(featherNodeId ? { feather: featherNodeId } : {}),
      ...(maskMultiplyNodeId ? { maskMultiply: maskMultiplyNodeId } : {}),
      ...(encodeNodeId ? { encode: encodeNodeId } : {}),
      ...(noiseMaskNodeId ? { noiseMask: noiseMaskNodeId } : {}),
      composite: compositeNodeId,
    },
  }
}
