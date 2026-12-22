import { hashWorkflow } from '../engine/workflow.js'

export const FAMILY_IDS = Object.freeze({
  krea2: 'studio23-krea2',
  moss: 'studio23-moss',
  qwen: 'studio23-qwen',
  fibo2: 'studio23-fibo2',
})

export const FAMILY_ORDER = Object.freeze(['krea2', 'moss', 'qwen', 'fibo2'])

export const DEFAULT_MODELS = Object.freeze({
  krea2: Object.freeze({
    base: 'krea2_turbo_int8_convrot.safetensors',
    clip: 'Huihui-Qwen3-VL-4B-Instruct-abliterated-int8_convrot.safetensors',
    vae: 'qwen_image_vae.safetensors',
    accelerator: 'krea2\\krea2_turbo_4step_rank_64_lora_comfyui.safetensors',
    acceleratorStrength: 1,
  }),
  moss: Object.freeze({
    base: 'PornMaster_Moss_MIX_V2_int8_convrot.safetensors',
    clip: 'qwen3.5_9b_ultra_uncensored_heretic_int8_convrot.safetensors',
    vae: 'flux2-vae.safetensors',
    accelerator: 'moss\\moss_image_8_steps_lora.safetensors',
    acceleratorStrength: 1,
  }),
  qwen: Object.freeze({
    base: 'qwen_image_2.1_int8_convrot.safetensors',
    clip: 'qwen3vl_8b_int8_convrot.safetensors',
    vae: 'qwen_image_2.1_vae_bf16.safetensors',
  }),
  fibo2: Object.freeze({
    base: 'fibo2_edit_turbo_int8_convrot.safetensors',
    clip: 'Huihui-Qwen3-VL-4B-Instruct-abliterated-int8_convrot.safetensors',
    vae: 'flux2-vae.safetensors',
  }),
})

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const ACCELERATOR_NAME = /(^|[^a-z0-9])(accelerat(?:or|ed|ion)|4step|four[-_ ]?step|4[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora|8[-_ ]?steps?)(?=$|[^a-z0-9])|加速/i
const ACCELERATOR_TAG = /^(accelerator|accelerated|acceleration|speed[-_ ]?lora|distill(?:ed)?|4[-_ ]?step|4step|four[-_ ]?step|fourstep|8[-_ ]?step|8step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|加速|加速件|加速lora)$/i
const BASE_MIN = 64
const BASE_MAX = 8192
const BASE_STEP = 8

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeName(value) {
  return String(value).replaceAll('\\', '/')
}

function safeModelName(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || CONTROL.test(value)) return false
  const normalized = normalizeName(value)
  if (normalized.startsWith('/') || /^[a-z]:\//i.test(normalized)) return false
  return normalized.split('/').every(part => part && part !== '.' && part !== '..')
}

function modelList(models) {
  if (models === undefined || models === null) return []
  if (Array.isArray(models)) return models
  if (isRecord(models) && Array.isArray(models.models)) return models.models
  throw Error('models 必须是模型档案数组、{ models } 包装或空值')
}

function isAvailable(model) {
  return model.available !== false
}

function isAccelerator(model) {
  const tags = Array.isArray(model.tags) ? model.tags : []
  return tags.some(tag => typeof tag === 'string' && ACCELERATOR_TAG.test(tag.trim()))
    || ACCELERATOR_NAME.test(normalizeName(model.name))
}

function selectBase(family, models, fallback) {
  const candidates = models.filter(model => (
    isRecord(model)
    && model.kind === 'base'
    && model.family === family
    && isAvailable(model)
    && safeModelName(model.name)
  ))
  const exact = candidates.find(model => normalizeName(model.name) === normalizeName(fallback))
  return exact?.name ?? candidates[0]?.name ?? fallback
}

function selectAccelerator(family, models, fallback) {
  const candidates = models.filter(model => (
    isRecord(model)
    && model.kind === 'lora'
    && model.family === family
    && isAvailable(model)
    && safeModelName(model.name)
    && isAccelerator(model)
  ))
  const exact = candidates.find(model => normalizeName(model.name) === normalizeName(fallback))
  if (exact) return exact.name
  return candidates.length === 1 ? candidates[0].name : fallback
}

function slot(name, type, bind, options = {}) {
  return {
    name,
    type,
    bind,
    required: options.required === true,
    label: options.label ?? name,
    group: options.group ?? (options.required ? 'basic' : 'advanced'),
    ...(options.default === undefined ? {} : { default: options.default }),
    ...(options.options === undefined ? {} : { options: [...options.options] }),
    ...(options.min === undefined ? {} : { min: options.min }),
    ...(options.max === undefined ? {} : { max: options.max }),
    ...(options.step === undefined ? {} : { step: options.step }),
  }
}

function promptSlots(promptBind, negativeBind) {
  return [
    slot('prompt', 'string', promptBind, { required: true, label: '提示词', group: 'basic' }),
    slot('negative', 'string', negativeBind, { default: '', label: '负面提示词', group: 'basic' }),
  ]
}

function renderSlots({
  widthBind,
  heightBind,
  stepsBind,
  cfgBind,
  samplerBind,
  schedulerBind,
  width,
  height,
  steps,
  sampler,
}) {
  return [
    slot('width', 'number', widthBind, {
      default: width,
      label: '宽度',
      min: BASE_MIN,
      max: BASE_MAX,
      step: BASE_STEP,
    }),
    slot('height', 'number', heightBind, {
      default: height,
      label: '高度',
      min: BASE_MIN,
      max: BASE_MAX,
      step: BASE_STEP,
    }),
    slot('steps', 'number', stepsBind, {
      default: steps,
      label: '步数',
      min: 1,
      max: 200,
      step: 1,
    }),
    slot('cfg', 'number', cfgBind, {
      default: 1,
      label: 'CFG',
      min: 0,
      max: 30,
      step: 0.1,
    }),
    slot('sampler_name', 'enum', samplerBind, {
      default: sampler,
      label: '采样器',
      options: [sampler],
    }),
    slot('scheduler', 'enum', schedulerBind, {
      default: 'simple',
      label: '调度器',
      options: ['simple'],
    }),
  ]
}

function seedSlot(bind, defaultValue) {
  return slot('seed', 'number', bind, {
    default: defaultValue,
    label: '随机种子',
    min: 0,
    max: 4294967292,
    step: 1,
  })
}

function loraStackInputs(model, clip, accelerator) {
  const inputs = {
    model,
    ...(clip === undefined ? {} : { clip }),
    total_switch: true,
    cpu_offload: false,
    lora_count: 10,
  }
  for (let index = 1; index <= 10; index += 1) {
    const fixed = Boolean(index === 1 && accelerator)
    inputs[`lora_name_${index}`] = fixed ? accelerator.name : 'None'
    inputs[`lora_switch_${index}`] = fixed
    inputs[`strength_model_${index}`] = fixed ? accelerator.strength : 1
    inputs[`strength_clip_${index}`] = fixed ? accelerator.clipStrength : (clip === undefined ? 0 : 1)
  }
  return inputs
}

function allScalarInputKeys(workflow) {
  const keys = new Set()
  for (const node of Object.values(workflow)) {
    for (const [key, value] of Object.entries(node?.inputs ?? {})) {
      const linked = Array.isArray(value) && value.length === 2
        && (typeof value[0] === 'string' || typeof value[0] === 'number')
        && Number.isInteger(value[1])
      if (!linked) keys.add(key)
    }
  }
  return [...keys].sort()
}

function makeSchema(workflow, vars, title, description) {
  return {
    title,
    description,
    workflowHash: hashWorkflow(workflow),
    internalInputs: allScalarInputKeys(workflow),
    vars,
  }
}

function kreaDefinition(models) {
  const defaults = DEFAULT_MODELS.krea2
  const base = selectBase('krea2', models, defaults.base)
  const accelerator = selectAccelerator('krea2', models, defaults.accelerator)
  const width = 1024
  const height = 1024
  const seed = 20261211
  const workflow = {
    10: {
      class_type: 'UNETLoader',
      inputs: { unet_name: base, weight_dtype: 'default' },
    },
    11: {
      class_type: 'CLIPLoader',
      inputs: { clip_name: defaults.clip, type: 'krea2', device: 'default' },
    },
    12: {
      class_type: 'VAELoader',
      inputs: { vae_name: defaults.vae },
    },
    15: {
      class_type: 'ModelSamplingAuraFlow',
      inputs: { model: ['10', 0], shift: 1.73 },
    },
    20: {
      class_type: 'JosiaLoraStack',
      inputs: loraStackInputs(
        ['15', 0],
        ['11', 0],
        { name: accelerator, strength: defaults.acceleratorStrength, clipStrength: 1 },
      ),
    },
    30: {
      class_type: 'CLIPTextEncode',
      inputs: { clip: ['20', 1], text: '' },
    },
    31: {
      class_type: 'CLIPTextEncode',
      inputs: { clip: ['20', 1], text: '' },
    },
    41: {
      class_type: 'EmptyLatentImage',
      inputs: { width, height, batch_size: 1 },
    },
    50: {
      class_type: 'KSampler',
      inputs: {
        model: ['20', 0],
        positive: ['30', 0],
        negative: ['31', 0],
        latent_image: ['41', 0],
        seed,
        steps: 4,
        cfg: 1,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1,
      },
    },
    60: {
      class_type: 'VAEDecode',
      inputs: { samples: ['50', 0], vae: ['12', 0] },
    },
    70: {
      class_type: 'SaveImage',
      inputs: { images: ['60', 0], filename_prefix: 'studio23-krea2' },
    },
  }
  const vars = [
    ...promptSlots('30.inputs.text', '31.inputs.text'),
    seedSlot('50.inputs.seed', seed),
    ...renderSlots({
      widthBind: '41.inputs.width',
      heightBind: '41.inputs.height',
      stepsBind: '50.inputs.steps',
      cfgBind: '50.inputs.cfg',
      samplerBind: '50.inputs.sampler_name',
      schedulerBind: '50.inputs.scheduler',
      width,
      height,
      steps: 4,
      sampler: 'euler',
    }),
    slot('denoise', 'number', '50.inputs.denoise', {
      default: 1,
      label: '降噪',
      min: 0,
      max: 1,
      step: 0.01,
    }),
    slot('shift', 'number', '15.inputs.shift', {
      default: 1.73,
      label: 'Shift',
      min: 0,
      max: 100,
      step: 0.01,
    }),
  ]
  return {
    family: 'krea2',
    id: FAMILY_IDS.krea2,
    workflow,
    schema: makeSchema(workflow, vars, 'Krea2 文生图骨干', 'Studio 2.3 Krea2 4 步加速保护基础工作流'),
    meta: {
      enabled: true,
      family: 'krea2',
      version: 1,
      title: 'Krea2 文生图骨干',
      description: '固定已验证 4 步加速槽位，其余 JosiaLoraStack 槽位供普通 LoRA 绑定。',
      accelerated: true,
    },
  }
}

function mossDefinition(models) {
  const defaults = DEFAULT_MODELS.moss
  const base = selectBase('moss', models, defaults.base)
  const accelerator = selectAccelerator('moss', models, defaults.accelerator)
  const width = 608
  const height = 816
  const seed = 893314176563448
  const workflow = {
    28: {
      class_type: 'UNETLoader',
      inputs: { unet_name: base, weight_dtype: 'default' },
    },
    30: {
      class_type: 'CLIPLoader',
      inputs: { clip_name: defaults.clip, type: 'moss_image', device: 'default' },
    },
    32: {
      class_type: 'VAELoader',
      inputs: { vae_name: defaults.vae },
    },
    72: {
      class_type: 'JosiaLoraStack',
      inputs: loraStackInputs(
        ['28', 0],
        undefined,
        { name: accelerator, strength: defaults.acceleratorStrength, clipStrength: 0 },
      ),
    },
    38: {
      class_type: 'SkipLayerGuidanceDiTSimple',
      inputs: {
        model: ['72', 0],
        double_layers: '',
        single_layers: '22',
        start_percent: 0,
        end_percent: 0.5,
      },
    },
    29: {
      class_type: 'CLIPTextEncode',
      inputs: { clip: ['30', 0], text: '' },
    },
    36: {
      class_type: 'CLIPTextEncode',
      inputs: { clip: ['30', 0], text: '' },
    },
    35: {
      class_type: 'EmptyFlux2LatentImage',
      inputs: { width, height, batch_size: 1 },
    },
    31: {
      class_type: 'KSampler',
      inputs: {
        model: ['38', 0],
        positive: ['29', 0],
        negative: ['36', 0],
        latent_image: ['35', 0],
        seed,
        steps: 8,
        cfg: 1,
        sampler_name: 'er_sde',
        scheduler: 'simple',
        denoise: 1,
      },
    },
    37: {
      class_type: 'VAEDecode',
      inputs: { samples: ['31', 0], vae: ['32', 0] },
    },
    9: {
      class_type: 'SaveImage',
      inputs: { images: ['37', 0], filename_prefix: 'studio23-moss' },
    },
  }
  const vars = [
    ...promptSlots('29.inputs.text', '36.inputs.text'),
    seedSlot('31.inputs.seed', seed),
    ...renderSlots({
      widthBind: '35.inputs.width',
      heightBind: '35.inputs.height',
      stepsBind: '31.inputs.steps',
      cfgBind: '31.inputs.cfg',
      samplerBind: '31.inputs.sampler_name',
      schedulerBind: '31.inputs.scheduler',
      width,
      height,
      steps: 8,
      sampler: 'er_sde',
    }),
    slot('denoise', 'number', '31.inputs.denoise', {
      default: 1,
      label: '降噪',
      min: 0,
      max: 1,
      step: 0.01,
    }),
  ]
  return {
    family: 'moss',
    id: FAMILY_IDS.moss,
    workflow,
    schema: makeSchema(workflow, vars, 'MOSS 文生图骨干', 'Studio 2.3 MOSS 8 步加速保护基础工作流'),
    meta: {
      enabled: true,
      family: 'moss',
      version: 1,
      title: 'MOSS 文生图骨干',
      description: '固定已验证 8 步加速槽位，保留跳过层引导与 EmptyFlux2LatentImage 采样链。',
      accelerated: true,
    },
  }
}

function qwenDefinition(models) {
  const defaults = DEFAULT_MODELS.qwen
  const base = selectBase('qwen', models, defaults.base)
  const width = 1024
  const height = 1024
  const seed = 20261223
  const workflow = {
    1: {
      class_type: 'UNETLoader',
      inputs: { unet_name: base, weight_dtype: 'default' },
    },
    2: {
      class_type: 'CLIPLoader',
      inputs: { clip_name: defaults.clip, type: 'qwen_image', device: 'default' },
    },
    3: {
      class_type: 'VAELoader',
      inputs: { vae_name: defaults.vae },
    },
    20: {
      class_type: 'JosiaLoraStack',
      inputs: loraStackInputs(['1', 0], undefined, null),
    },
    339: {
      class_type: 'QwenImage21Cache',
      inputs: { model: ['20', 0], device: 'auto', dtype: 'default' },
    },
    40: {
      class_type: 'TextEncodeQwenImage21',
      inputs: {
        clip: ['2', 0],
        prompt: '',
        negative_prompt: '',
        resolution: 1024,
        vae: ['3', 0],
      },
    },
    41: {
      class_type: 'EmptySD3LatentImage',
      inputs: { width, height, batch_size: 1 },
    },
    50: {
      class_type: 'KSampler',
      inputs: {
        model: ['339', 0],
        positive: ['40', 0],
        negative: ['40', 1],
        latent_image: ['41', 0],
        seed,
        steps: 4,
        cfg: 1,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1,
      },
    },
    60: {
      class_type: 'VAEDecode',
      inputs: { samples: ['50', 0], vae: ['3', 0] },
    },
    70: {
      class_type: 'SaveImage',
      inputs: { images: ['60', 0], filename_prefix: 'studio23-qwen' },
    },
  }
  const vars = [
    ...promptSlots('40.inputs.prompt', '40.inputs.negative_prompt'),
    seedSlot('50.inputs.seed', seed),
    ...renderSlots({
      widthBind: '41.inputs.width',
      heightBind: '41.inputs.height',
      stepsBind: '50.inputs.steps',
      cfgBind: '50.inputs.cfg',
      samplerBind: '50.inputs.sampler_name',
      schedulerBind: '50.inputs.scheduler',
      width,
      height,
      steps: 4,
      sampler: 'euler',
    }),
    slot('denoise', 'number', '50.inputs.denoise', {
      default: 1,
      label: '降噪',
      min: 0,
      max: 1,
      step: 0.01,
    }),
    slot('resolution', 'number', '40.inputs.resolution', {
      default: 1024,
      label: '参考图分辨率',
      min: 0,
      max: 4096,
      step: 32,
    }),
  ]
  return {
    family: 'qwen',
    id: FAMILY_IDS.qwen,
    workflow,
    schema: makeSchema(workflow, vars, 'Qwen Image 2.1 骨干', '同一模板支持纯文生图与参考图编辑'),
    meta: {
      enabled: true,
      family: 'qwen',
      version: 1,
      title: 'Qwen Image 2.1 骨干',
      description: '纯文本时由空潜空间采样，原图编辑时切换到 TextEncodeQwenImage21 的参考潜空间。',
      supportsEdit: true,
    },
  }
}

function fiboDefinition(models) {
  const defaults = DEFAULT_MODELS.fibo2
  const base = selectBase('fibo2', models, defaults.base)
  const width = 1024
  const height = 1024
  const seed = 911052853528541
  const workflow = {
    1: {
      class_type: 'UNETLoader',
      inputs: { unet_name: base, weight_dtype: 'default' },
    },
    2: {
      class_type: 'CLIPLoader',
      inputs: { clip_name: defaults.clip, type: 'fibo2', device: 'default' },
    },
    3: {
      class_type: 'VAELoader',
      inputs: { vae_name: defaults.vae },
    },
    20: {
      class_type: 'JosiaLoraStack',
      inputs: loraStackInputs(['1', 0], undefined, null),
    },
    4: {
      class_type: 'TextEncodeFibo2',
      inputs: {
        clip: ['2', 0],
        prompt: '',
        negative_prompt: '',
        width,
        height,
        batch_size: 1,
        'images.image_1': ['10', 0],
        vae: ['3', 0],
      },
    },
    5: {
      class_type: 'KSampler',
      inputs: {
        model: ['20', 0],
        positive: ['4', 0],
        negative: ['4', 1],
        latent_image: ['4', 2],
        seed,
        steps: 4,
        cfg: 1,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1,
      },
    },
    6: {
      class_type: 'VAEDecode',
      inputs: { samples: ['5', 0], vae: ['3', 0] },
    },
    7: {
      class_type: 'SaveImage',
      inputs: { images: ['6', 0], filename_prefix: 'studio23-fibo2' },
    },
    10: {
      class_type: 'LoadImage',
      inputs: { image: 'studio23-input.png' },
    },
  }
  const vars = [
    ...promptSlots('4.inputs.prompt', '4.inputs.negative_prompt'),
    seedSlot('5.inputs.seed', seed),
    ...renderSlots({
      widthBind: '4.inputs.width',
      heightBind: '4.inputs.height',
      stepsBind: '5.inputs.steps',
      cfgBind: '5.inputs.cfg',
      samplerBind: '5.inputs.sampler_name',
      schedulerBind: '5.inputs.scheduler',
      width,
      height,
      steps: 4,
      sampler: 'euler',
    }),
    slot('denoise', 'number', '5.inputs.denoise', {
      default: 1,
      label: '降噪',
      min: 0,
      max: 1,
      step: 0.01,
    }),
  ]
  return {
    family: 'fibo2',
    id: FAMILY_IDS.fibo2,
    workflow,
    schema: makeSchema(workflow, vars, 'FIBO2 Edit Turbo 骨干', 'Studio 2.3 FIBO2 单原图编辑基础工作流'),
    meta: {
      enabled: true,
      family: 'fibo2',
      version: 1,
      title: 'FIBO2 Edit Turbo 骨干',
      description: 'TextEncodeFibo2 单原图编辑，LoadImage 占位不暴露为图片类型槽位。',
      requiresSource: true,
    },
  }
}

export function buildFamilyDefinitions(models) {
  const list = modelList(models)
  return [
    kreaDefinition(list),
    mossDefinition(list),
    qwenDefinition(list),
    fiboDefinition(list),
  ]
}
