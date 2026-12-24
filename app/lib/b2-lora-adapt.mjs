// Native ComfyUI LoraLoader chaining plus per-architecture adaptation.
//
// Zero third-party custom nodes: every LoRA is applied with the stock
// `LoraLoader` node. A template that carries no LoRA node can receive a freshly
// spliced chain (0..N LoRAs) and unused placeholders are pruned so the graph
// falls back to a direct model/CLIP connection. Legacy graphs that still carry
// a `JosiaLoraStack` node stay readable: they are detected here and remain
// usable by the binder, they are never required.

export const NATIVE_LORA_CLASS = 'LoraLoader'
export const LEGACY_LORA_CLASS = 'JosiaLoraStack'
export const BASE_CLASSES = Object.freeze(['CheckpointLoaderSimple', 'UNETLoader'])

// Sampling steps per architecture. `accelerated` applies when a distilled /
// turbo accelerator LoRA (or a native Turbo base) is in play, `regular` is the
// plain base-model step count.
export const FAMILY_STEP_PROFILE = Object.freeze({
  krea2: Object.freeze({accelerated: 4, regular: 20}),
  // 模板为 8 步加速 LoRA 设的 CFG 是 1；不加速时 MOSS 需要正常引导，否则画面发灰、有重影。
  moss: Object.freeze({accelerated: 8, regular: 24, regularCfg: 2.5}),
  qwen: Object.freeze({accelerated: 4, regular: 20}),
  fibo2: Object.freeze({accelerated: 4, regular: 20}),
})

export const ROLE_LABELS = Object.freeze({
  base: '底模',
  clip: '文本编码器',
  vae: 'VAE',
  accelerator: '加速 LoRA',
})

const ACCELERATOR_NAME = /(?:accelerat|4[-_ ]?steps?|8[-_ ]?steps?|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill|speed[-_ ]?lora|加速)/i
// 认 krea2_turbo、krea2turbo、krea2Turbo、KREA2_TURBO，不认 turbocharged 这类普通单词。
const TURBO_BASE_NAME = /(?:^|[^A-Za-z])[Tt]urbo(?![a-z])|[a-z]Turbo(?![a-z])|(?:^|[^A-Za-z])TURBO(?![A-Za-z])/
const VAE_NAME = /vae/i
const CLIP_NAME = /clip|text[-_ ]?encoder|(?:^|[^a-z0-9])t5(?:[^a-z0-9]|$)|umt5|qwen[._-]?(?:2[._]5[._-]?vl|3[._-]?(?:vl|[0-9]))|gemma|llm/i
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isLink(value) {
  return Array.isArray(value) && value.length === 2
    && (typeof value[0] === 'string' || typeof value[0] === 'number')
    && Number.isInteger(value[1])
}

function sameRef(left, right) {
  return isLink(left) && isLink(right) && String(left[0]) === String(right[0]) && left[1] === right[1]
}

function normalName(value) {
  return String(value ?? '').replaceAll('\\', '/')
}

function leafName(value) {
  const name = normalName(value)
  return name.slice(name.lastIndexOf('/') + 1)
}

function safeFileName(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || CONTROL.test(value)) return false
  const name = normalName(value)
  if (name.startsWith('/') || /^[a-z]:\//i.test(name)) return false
  return name.split('/').every(part => part && part !== '.' && part !== '..')
}

// ---------------------------------------------------------------------------
// LoRA rows
// ---------------------------------------------------------------------------

export function isAcceleratorName(name) {
  if (typeof name !== 'string' || !name || /^none$/i.test(name)) return false
  return ACCELERATOR_NAME.test(leafName(name))
}

export function isTurboBaseName(name) {
  if (typeof name !== 'string' || !name) return false
  return TURBO_BASE_NAME.test(leafName(name))
}

export function isAcceleratorModel(model) {
  if (!isRecord(model)) return false
  const tags = Array.isArray(model.tags) ? model.tags : []
  if (tags.some(tag => typeof tag === 'string' && /^(?:accelerator|accelerated|acceleration|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|4step|8step|加速|加速件|加速lora)$/i.test(tag.trim()))) {
    return true
  }
  return isAcceleratorName(model.name)
}

/**
 * Normalise manual LoRA rows into chain entries. Disabled or placeholder rows
 * are dropped so `0` LoRAs really means "connect the model directly".
 */
export function normalizeLoraRows(rows) {
  if (!Array.isArray(rows)) return []
  const out = []
  for (const row of rows) {
    if (!isRecord(row)) continue
    if (row.enabled === false) continue
    const name = typeof row.name === 'string' ? row.name.trim() : ''
    if (!name || /^none$/i.test(name)) continue
    if (!safeFileName(name)) throw Error(`LoRA 文件名无效：${name.slice(0, 80)}`)
    const strength = Number(row.strength)
    const clipStrength = row.clipStrength === undefined ? (Number.isFinite(strength) ? strength : 1) : Number(row.clipStrength)
    out.push({
      name,
      strength: Number.isFinite(strength) ? strength : 1,
      clipStrength: Number.isFinite(clipStrength) ? clipStrength : 1,
    })
  }
  return out
}

export function nativeLoraInputs(row) {
  return {
    lora_name: row.name,
    strength_model: row.strength,
    strength_clip: row.clipStrength ?? row.strength,
  }
}

// ---------------------------------------------------------------------------
// Graph inspection and chain splicing
// ---------------------------------------------------------------------------

export function findBaseNode(graph) {
  if (!isRecord(graph)) return null
  const entries = Object.entries(graph).filter(([, node]) => isRecord(node) && BASE_CLASSES.includes(node.class_type))
  if (entries.length !== 1) return null
  const [id, node] = entries[0]
  const field = node.class_type === 'CheckpointLoaderSimple' ? 'ckpt_name' : 'unet_name'
  const name = node?.inputs?.[field]
  return {id, classType: node.class_type, field, name: typeof name === 'string' ? name : ''}
}

export function nativeLoraIds(graph) {
  if (!isRecord(graph)) return []
  return Object.entries(graph)
    .filter(([, node]) => isRecord(node) && node.class_type === NATIVE_LORA_CLASS)
    .map(([id]) => id)
}

export function legacyStackIds(graph) {
  if (!isRecord(graph)) return []
  return Object.entries(graph)
    .filter(([, node]) => isRecord(node) && node.class_type === LEGACY_LORA_CLASS)
    .map(([id]) => id)
}

/**
 * Ordered native chain (head -> tail). Returns null for a branched or broken
 * layout so callers never guess where to splice.
 */
export function nativeChainOrder(graph) {
  const ids = new Set(nativeLoraIds(graph))
  if (!ids.size) return {ids: [], head: null, tail: null}
  const successor = new Map()
  for (const id of ids) {
    const model = graph[id]?.inputs?.model
    if (!isLink(model) || !ids.has(String(model[0]))) continue
    const source = String(model[0])
    if (source === id || successor.has(source)) return null
    successor.set(source, id)
  }
  const heads = [...ids].filter(id => {
    const model = graph[id]?.inputs?.model
    return !(isLink(model) && ids.has(String(model[0])))
  })
  if (heads.length !== 1) return null
  const order = []
  let cursor = heads[0]
  while (cursor !== undefined && !order.includes(cursor)) {
    order.push(cursor)
    cursor = successor.get(cursor)
  }
  if (order.length !== ids.size) return null
  return {ids: order, head: order[0], tail: order[order.length - 1]}
}

function nextIdAllocator(graph) {
  let max = 0
  for (const id of Object.keys(graph)) {
    if (!/^\d+$/.test(id)) continue
    const value = Number(id)
    if (Number.isSafeInteger(value) && value > max) max = value
  }
  const used = new Set(Object.keys(graph))
  return () => {
    let candidate = max + 1
    while (used.has(String(candidate))) candidate += 1
    max = candidate
    used.add(String(candidate))
    return String(candidate)
  }
}

function clipSourceOf(graph, base) {
  if (base?.classType === 'CheckpointLoaderSimple') return [base.id, 1]
  const loaders = Object.entries(graph).filter(([, node]) => isRecord(node) && node.class_type === 'CLIPLoader')
  if (loaders.length === 1) return [loaders[0][0], 0]
  return null
}

/**
 * Remove native LoraLoader nodes that carry no LoRA (`None`), reconnecting
 * their consumers to the upstream model/CLIP. This is what makes a template
 * fall back to a direct model/CLIP connection.
 */
export function pruneEmptyLoras(graph) {
  if (!isRecord(graph)) throw Error('工作流图无效，无法清理 LoRA 节点')
  const workflow = structuredClone(graph)
  const removed = []
  for (const id of Object.keys(workflow)) {
    const node = workflow[id]
    if (!isRecord(node) || node.class_type !== NATIVE_LORA_CLASS) continue
    const name = node?.inputs?.lora_name
    if (typeof name === 'string' && name.trim() && !/^none$/i.test(name)) continue
    const modelRef = node?.inputs?.model
    const clipRef = node?.inputs?.clip
    for (const target of Object.values(workflow)) {
      if (!isRecord(target) || !isRecord(target.inputs)) continue
      for (const [key, value] of Object.entries(target.inputs)) {
        if (!isLink(value) || String(value[0]) !== id) continue
        if (value[1] === 0 && isLink(modelRef)) target.inputs[key] = [String(modelRef[0]), modelRef[1]]
        else if (value[1] === 1 && isLink(clipRef)) target.inputs[key] = [String(clipRef[0]), clipRef[1]]
      }
    }
    delete workflow[id]
    removed.push(id)
  }
  return {workflow, removed}
}

/**
 * Splice `rows` as a native LoraLoader chain. Existing placeholder nodes are
 * pruned first, then the chain is appended after the current tail (or right
 * after the base loader when the graph has no LoRA node at all).
 */
function trimToNativeChain(graph, rows) {
  if (!isRecord(graph)) throw Error('工作流图无效，无法拼接 LoRA 链')
  return rebuildNativeLoraChain(graph, rows)
}

function externalReferences(graph, ids) {
  const refs = []
  for (const [nodeId, node] of Object.entries(graph)) {
    if (ids.has(nodeId) || !isRecord(node) || !isRecord(node.inputs)) continue
    for (const [key, value] of Object.entries(node.inputs)) {
      if (!isLink(value) || !ids.has(String(value[0]))) continue
      refs.push({nodeId, field: key, ref: [String(value[0]), value[1]]})
    }
  }
  return refs
}

function anchorReferences(graph, anchor, skip) {
  const refs = []
  for (const [nodeId, node] of Object.entries(graph)) {
    if (skip.has(nodeId) || !isRecord(node) || !isRecord(node.inputs)) continue
    for (const [key, value] of Object.entries(node.inputs)) {
      if (!sameRef(value, anchor)) continue
      refs.push({nodeId, field: key})
    }
  }
  return refs
}

/**
 * Rebuild the native LoRA chain so it carries exactly `rows` (0..N). The
 * anchors are taken from the current chain head (or the base loader when the
 * graph has no LoRA node), every existing native node is dropped, and all
 * external consumers are re-pointed at the new tail — or straight at the
 * anchors when `rows` is empty.
 */
export function rebuildNativeLoraChain(graph, rows) {
  if (!isRecord(graph)) throw Error('工作流图无效，无法重建 LoRA 链')
  const list = normalizeLoraRows(rows)
  const workflow = structuredClone(graph)
  const chain = nativeChainOrder(workflow)
  if (chain === null) throw Error('工作流中的原生 LoRA 链不连续，无法重建')
  const ids = new Set(chain.ids)
  let modelAnchor
  let clipAnchor
  if (chain.head) {
    const head = workflow[chain.head]
    modelAnchor = head?.inputs?.model
    clipAnchor = head?.inputs?.clip
    if (!isLink(modelAnchor) || !isLink(clipAnchor)) {
      throw Error('工作流中的原生 LoRA 节点缺少 model/clip 连线，无法重建')
    }
    modelAnchor = [String(modelAnchor[0]), modelAnchor[1]]
    clipAnchor = [String(clipAnchor[0]), clipAnchor[1]]
  } else {
    const base = findBaseNode(workflow)
    if (!base) throw Error('工作流缺少唯一的底模节点，无法重建原生 LoRA 链')
    modelAnchor = [String(base.id), 0]
    clipAnchor = clipSourceOf(workflow, base)
    if (!clipAnchor) throw Error('工作流缺少唯一的 CLIP 来源，无法重建原生 LoRA 链')
    clipAnchor = [String(clipAnchor[0]), clipAnchor[1]]
  }
  // Downstream consumers that must keep receiving the final model/CLIP:
  //   1. nodes reading the old chain (model or clip outputs), and
  //   2. nodes reading an anchor directly.
  // Group 2 used to be handled only when the graph had no LoRA node at all.
  // That misses the CLIP side of templates like studio23-moss, whose
  // CLIPTextEncodes are wired straight to the CLIPLoader while a LoRA chain
  // exists: rebuilding then leaves the encoders on the raw CLIP, so the LoRA's
  // `strength_clip` never reaches the text encoders. Re-point those CLIP
  // consumers at the new chain tail as well.
  const consumers = []
  const seenRefs = new Set()
  const pushConsumer = item => {
    const key = `${item.nodeId}\0${item.field}`
    if (seenRefs.has(key)) return
    seenRefs.add(key)
    consumers.push(item)
  }
  for (const item of externalReferences(workflow, ids)) pushConsumer(item)
  if (!ids.size) {
    // No chain: consumers of both anchors are the only thing to reconnect.
    for (const item of anchorReferences(workflow, modelAnchor, ids)) pushConsumer({...item, slot: 0})
  }
  // A checkpoint loader exposes model and clip on different outputs, so the two
  // anchors only collide for a malformed graph; skip the ambiguous case.
  if (!sameRef(modelAnchor, clipAnchor)) {
    for (const item of anchorReferences(workflow, clipAnchor, ids)) pushConsumer({...item, slot: 1})
  }
  for (const id of ids) delete workflow[id]
  const nextId = nextIdAllocator(workflow)
  const nodeIds = []
  let previousModel = modelAnchor
  let previousClip = clipAnchor
  for (const row of list) {
    const id = nextId()
    workflow[id] = {
      class_type: NATIVE_LORA_CLASS,
      inputs: {
        model: [String(previousModel[0]), previousModel[1]],
        clip: [String(previousClip[0]), previousClip[1]],
        ...nativeLoraInputs(row),
      },
    }
    nodeIds.push(id)
    previousModel = [id, 0]
    previousClip = [id, 1]
  }
  for (const item of consumers) {
    const node = workflow[item.nodeId]
    if (!isRecord(node) || !isRecord(node.inputs)) continue
    // Same linked target as before, so a model-text encoder keeps its CLIP and
    // a sampler keeps its MODEL instead of silently swapping inputs.
    if (item.ref) {
      const target = item.ref[1] === 1 ? previousClip : previousModel
      node.inputs[item.field] = [String(target[0]), target[1]]
      continue
    }
    const target = item.slot === 1 ? previousClip : previousModel
    node.inputs[item.field] = [String(target[0]), target[1]]
  }
  return {workflow, nodeIds, removed: chain.ids, inserted: nodeIds.length}
}

/** Replace every native LoRA node of `graph` in place with `rows`. */
export function applyNativeLoraChainInPlace(graph, rows) {
  const result = rebuildNativeLoraChain(graph, rows)
  for (const key of Object.keys(graph)) delete graph[key]
  for (const [key, value] of Object.entries(result.workflow)) graph[key] = value
  return result
}

/**
 * Current native chain rows (head → tail) with their real model/clip strengths.
 * Used when a chain has to be rebuilt without losing an accelerator's
 * `strength_clip` (MOSS ships 0 there).
 */
export function nativeLoraRows(graph) {
  if (!isRecord(graph)) return []
  const chain = nativeChainOrder(graph)
  const ids = chain === null ? nativeLoraIds(graph) : chain.ids
  const rows = []
  for (const id of ids) {
    const inputs = graph[id]?.inputs
    if (!isRecord(inputs)) continue
    const name = inputs.lora_name
    if (typeof name !== 'string' || !name || /^none$/i.test(name)) continue
    const strength = Number(inputs.strength_model)
    const clipStrength = Number(inputs.strength_clip)
    rows.push({
      name,
      strength: Number.isFinite(strength) ? strength : 1,
      clipStrength: Number.isFinite(clipStrength) ? clipStrength : 1,
    })
  }
  return rows
}

/**
 * Drop accelerator LoRA nodes that this machine cannot resolve and rewire the
 * chain, so a template whose accelerator file is missing still renders with the
 * regular step count instead of failing on a file ComfyUI does not have.
 * A stack slot is switched off instead of removed, because the stack node also
 * carries the ordinary slots.
 */
export function dropMissingAccelerators(graph, names = []) {
  if (!isRecord(graph)) throw Error('工作流图无效，无法剪除缺失的加速件')
  const targets = new Set((Array.isArray(names) ? names : [])
    .map(name => typeof name === 'string' ? normalName(name).toLowerCase() : '')
    .filter(Boolean))
  if (!targets.size) return {workflow: structuredClone(graph), dropped: []}
  const dropped = []
  let workflow = structuredClone(graph)
  const keep = []
  let skipped = false
  for (const row of nativeLoraRows(workflow)) {
    if (targets.has(normalName(row.name).toLowerCase())) {
      dropped.push(row.name)
      skipped = true
      continue
    }
    keep.push(row)
  }
  if (skipped) {
    const chain = nativeChainOrder(workflow)
    if (chain === null) {
      // A branched native chain cannot be rebuilt safely: leave it to the
      // binder instead of guessing which links to re-point.
      return {workflow: structuredClone(graph), dropped: []}
    }
    workflow = rebuildNativeLoraChain(workflow, keep).workflow
  }
  for (const [id, node] of Object.entries(workflow)) {
    if (!isRecord(node) || node.class_type !== LEGACY_LORA_CLASS || !isRecord(node.inputs)) continue
    const count = Number.isInteger(node.inputs.lora_count) ? Math.max(0, Math.min(10, node.inputs.lora_count)) : 0
    for (let index = 1; index <= count; index += 1) {
      const name = node.inputs[`lora_name_${index}`]
      if (typeof name !== 'string' || !targets.has(normalName(name).toLowerCase())) continue
      if (node.inputs[`lora_switch_${index}`] !== true) continue
      workflow[id].inputs[`lora_switch_${index}`] = false
      dropped.push(name)
    }
  }
  return {workflow, dropped}
}

/**
 * Splice `rows` onto a copy of `graph` as a fresh native chain. This is the
 * append-only helper: existing `None` placeholders are pruned first, so the
 * result never keeps an empty LoRA node.
 */
export function installNativeLoraChain(graph, rows) {
  if (!isRecord(graph)) throw Error('工作流图无效，无法拼接 LoRA 链')
  const pruned = pruneEmptyLoras(graph)
  return rebuildNativeLoraChain(pruned.workflow, rows)
}

/**
 * Insert a fresh native chain right after explicit model/CLIP anchors and
 * re-point every consumer of those anchors to the new tail. Used by the family
 * graph generator so generated templates never need a third-party stack node.
 */
export function insertLoraChainAfterInPlace(graph, {modelAnchor, clipAnchor, rows} = {}) {
  if (!isRecord(graph)) throw Error('工作流图无效，无法插入 LoRA 链')
  const list = normalizeLoraRows(rows)
  if (!list.length) return {nodeIds: [], modelRef: modelAnchor, clipRef: clipAnchor}
  if (!isLink(modelAnchor)) throw Error('缺少有效的模型连线，无法插入 LoRA 链')
  if (!isLink(clipAnchor)) throw Error('缺少有效的 CLIP 连线，无法插入 LoRA 链')
  const modelRef = [String(modelAnchor[0]), modelAnchor[1]]
  const clipRef = [String(clipAnchor[0]), clipAnchor[1]]
  const modelConsumers = anchorReferences(graph, modelRef, new Set())
  const clipConsumers = sameRef(modelRef, clipRef) ? [] : anchorReferences(graph, clipRef, new Set())
  const nextId = nextIdAllocator(graph)
  const nodeIds = []
  let previousModel = modelRef
  let previousClip = clipRef
  for (const row of list) {
    const id = nextId()
    graph[id] = {
      class_type: NATIVE_LORA_CLASS,
      inputs: {
        model: [String(previousModel[0]), previousModel[1]],
        clip: [String(previousClip[0]), previousClip[1]],
        ...nativeLoraInputs(row),
      },
    }
    nodeIds.push(id)
    previousModel = [id, 0]
    previousClip = [id, 1]
  }
  for (const item of modelConsumers) {
    const node = graph[item.nodeId]
    if (!isRecord(node) || !isRecord(node.inputs)) continue
    node.inputs[item.field] = [String(previousModel[0]), previousModel[1]]
  }
  for (const item of clipConsumers) {
    const node = graph[item.nodeId]
    if (!isRecord(node) || !isRecord(node.inputs)) continue
    node.inputs[item.field] = [String(previousClip[0]), previousClip[1]]
  }
  return {nodeIds, modelRef: previousModel, clipRef: previousClip}
}

/**
 * Read the LoRA layout of one graph without changing it.
 * `native` is the supported stock path, `legacy` keeps old local templates.
 */
export function loraLayout(graph) {
  if (!isRecord(graph)) return {mode: 'none', native: [], legacy: []}
  const native = nativeLoraIds(graph)
  const legacy = legacyStackIds(graph)
  const mode = native.length && legacy.length ? 'mixed' : native.length ? 'native' : legacy.length ? 'legacy' : 'none'
  return {mode, native, legacy}
}

// ---------------------------------------------------------------------------
// Architecture aware model binding
// ---------------------------------------------------------------------------

export function modelRoleOfName(name) {
  const leaf = leafName(name)
  if (VAE_NAME.test(leaf)) return 'vae'
  if (CLIP_NAME.test(leaf)) return 'clip'
  return 'base'
}

// ---------------------------------------------------------------------------
// 文本编码器与 VAE：认"是哪一个模型"，不认具体文件名
// ---------------------------------------------------------------------------

// 只描述精度、量化或打包方式的词，与"是哪个模型"无关。
const PACKAGING_WORDS = /(?:^|[-_ .])(?:fp(?:8|16|32)|bf16|f16|f32|int(?:4|8)|nf4|nvfp4|awq|gptq|gguf|q\d(?:_[a-z0-9]+)*|e4m3fn|e5m2|scaled|convrot|mixed|comfyui|pruned)(?=$|[-_ .])/gi

function stemOf(name) {
  return leafName(name).replace(/\.(?:safetensors|sft|gguf|ckpt|pth?|bin)$/i, '').toLowerCase()
}

/** 同名系列里的向量、重排、视觉投影模型，不能拿来编码提示词。 */
function notAnEncoder(name) {
  return /embed|rerank|mmproj|lora/.test(stemOf(name))
}

/**
 * 从文件名读出文本编码器的型号与大小，例如：
 *   Huihui-Qwen3-VL-4B-Instruct-abliterated-int8 → qwen3-vl 4b
 *   qwen3vl_4b_fp8_scaled                        → qwen3-vl 4b
 *   qwen3.5_9b_int8_convrot                      → qwen3.5 9b
 * 编码器与底模的条件维度绑定，型号或大小不同就不能互换，所以读不全就返回空串。
 */
function encoderSignature(name) {
  const stem = stemOf(name)
  if (notAnEncoder(name)) return ''
  const qwen = /(?:^|[^a-z0-9])qwen[-_ .]?(\d)(?:[-_ .](\d)(?![\db]))?[-_ .]?(vl)?(?=$|[^a-z])/.exec(stem)
  if (!qwen) return ''
  const size = /(?:^|[^a-z0-9.])0*(\d+(?:\.\d+)?)b(?=$|[^a-z0-9])/.exec(stem.slice(qwen.index + qwen[0].length))
  if (!size) return ''
  return `qwen${qwen[1]}${qwen[2] ? `.${qwen[2]}` : ''}${qwen[3] ? '-vl' : ''} ${size[1]}b`
}

const KNOWN_VAE = /^(?:qwenimage|flux|wan|hunyuan|minimax|cosmos|ltx|sdxl|sd\d)/

/**
 * VAE 去掉 "vae" 与打包方式后剩下的就是型号：qwen_image_2.1_vae_bf16 → qwenimage21。
 * 认不出是哪一家的名字（如 my_vae）返回空串。
 */
function vaeSignature(name) {
  let stem = stemOf(name)
  for (let previous = ''; previous !== stem;) {
    previous = stem
    stem = stem.replace(PACKAGING_WORDS, '')
  }
  const signature = stem.replace(/vae/g, '').replace(/[^a-z0-9]/g, '')
  return KNOWN_VAE.test(signature) ? signature : ''
}

export function componentSignature(role, name) {
  if (typeof name !== 'string' || !name) return ''
  if (role === 'clip') return encoderSignature(name)
  if (role === 'vae') return vaeSignature(name)
  return ''
}

/** 给人看的型号，例如 "Qwen3-VL 4B"；读不出来时返回空串。 */
function componentLabel(role, name) {
  const signature = componentSignature(role, name)
  if (role === 'clip') {
    return signature.replace('qwen', 'Qwen').replace('-vl', '-VL').replace(/b$/, 'B')
  }
  return signature ? leafName(name).replace(/\.[a-z]+$/i, '') : ''
}

const COMPONENT_LOADERS = Object.freeze({
  clip: Object.freeze(['CLIPLoader', 'clip_name']),
  vae: Object.freeze(['VAELoader', 'vae_name']),
})

/**
 * 从 ComfyUI `/object_info` 读出它真正能加载的文本编码器与 VAE。
 * 拿不到某一类时该类为 null，调用方退回本机模型档案。
 */
export function comfyComponents(objectInfo) {
  const listOf = ([classType, field]) => {
    const spec = isRecord(objectInfo) ? objectInfo[classType]?.input?.required?.[field] : undefined
    if (!Array.isArray(spec)) return null
    // 旧写法 [[...文件名], {...}]；新写法 ["COMBO", {options: [...]}]。
    const options = Array.isArray(spec[0]) ? spec[0] : spec[1]?.options
    if (!Array.isArray(options)) return null
    return options.filter(item => safeFileName(item)).map(normalName)
  }
  return {clip: listOf(COMPONENT_LOADERS.clip), vae: listOf(COMPONENT_LOADERS.vae)}
}

/**
 * 给模板引用的编码器 / VAE 找本机对应文件。
 *
 * 名单优先用 ComfyUI 自己报告的可选项（`components`）：那是提交时的唯一裁决，
 * 用户也就不必再把 text_encoders、vae 登记成模型目录；ComfyUI 没连上时才退回
 * 已扫描的模型档案。匹配顺序是完整路径相同 → 文件名相同 → 型号与大小相同，
 * 都没有时，再看档案里有没有归在同一系列、但文件名看不出型号的（用户自己起的名字）。
 * 除此之外一律算缺失：错的编码器比没有编码器更难排查。
 */
function chooseComponent({role, current, family, models, components}) {
  const listed = Array.isArray(components?.[role]) ? components[role].map(normalName) : null
  const names = (listed ?? models
    .filter(model => model.kind === 'base' && safeFileName(model.name) && modelRoleOfName(model.name) === role)
    .map(model => normalName(model.name))).filter(name => role !== 'clip' || !notAnEncoder(name))
  const wanted = normalName(current)
  if (names.includes(wanted)) return wanted
  const sorted = [...new Set(names)].sort((left, right) => left.localeCompare(right))
  const leaf = leafName(wanted).toLowerCase()
  const sameLeaf = sorted.find(name => leafName(name).toLowerCase() === leaf)
  if (sameLeaf) return sameLeaf
  const signature = componentSignature(role, wanted)
  if (!signature) return candidateNames(models, family, role, 'base', current).find(name => names.includes(name)) ?? null
  const sameModel = sorted.find(name => componentSignature(role, name) === signature)
  if (sameModel) return sameModel
  const own = new Set(models.filter(model => model.kind === 'base' && family && model.family === family)
    .map(model => normalName(model.name)))
  return sorted.find(name => own.has(name) && modelRoleOfName(name) === role && !componentSignature(role, name)) ?? null
}

/** 图里唯一的编码器 / VAE 换成本机文件（就地修改）；没有唯一的加载节点时返回 null。 */
function bindComponent(graph, role, {family, models, components}) {
  const [classType, field] = COMPONENT_LOADERS[role]
  const loaders = Object.entries(graph).filter(([, node]) => isRecord(node) && node.class_type === classType)
  if (loaders.length !== 1) return null
  const [nodeId, node] = loaders[0]
  const from = typeof node.inputs?.[field] === 'string' ? node.inputs[field] : ''
  const to = chooseComponent({role, current: from, family, models, components})
  if (!to) {
    // ComfyUI 没连上、档案里也没有登记过这类文件：无从核对，不等于缺失。
    const unverified = !Array.isArray(components?.[role]) && !models.some(model => model.kind === 'base' && modelRoleOfName(model.name) === role)
    return {missing: {role, name: from, alternatives: [], ...(unverified ? {unverified: true} : {})}}
  }
  if (normalName(from) === to) return {}
  node.inputs[field] = to
  return {change: {role, nodeId, field, from, to}}
}

/**
 * 提交前的最后一次核对：规划时 ComfyUI 可能还没启动，这时才拿得到它的可选列表。
 */
export function bindComponents({workflow, slots = [], family, models = [], components = null} = {}) {
  const graph = structuredClone(workflow)
  const results = Object.keys(COMPONENT_LOADERS)
    .map(role => bindComponent(graph, role, {family, models: publicModelList(models), components})).filter(Boolean)
  return {
    workflow: graph,
    slots: retargetSlots(slots, results.flatMap(item => item.change ?? [])),
    missing: results.flatMap(item => item.missing ?? []),
  }
}

function publicModelList(models) {
  if (!Array.isArray(models)) return []
  return models.filter(model => isRecord(model) && typeof model.name === 'string' && model.name
    && model.available !== false)
}

// CLIP 文本编码器与 VAE 是跨系列的共享组件：Krea2 模板挂的是 Qwen 系文本编码器，
// MOSS / FIBO2 模板挂的是 FLUX 的 VAE。它们的系列标记与模板系列本来就不同，
// 所以不能拿 family 当闸门，文件名才是事实来源。
const SHARED_COMPONENT_ROLES = Object.freeze(new Set(['clip', 'vae']))

/**
 * Candidate file names for one role, in binding priority order.
 *
 * 底模（unet / ckpt）与 LoRA 必须严格同系列：错系列的底模绝不能被静默绑定。
 * 共享组件（clip / vae）按 (a) 精确当前文件名 → (b) 同系列 → (c) 系列未知
 * 排序；只有这三个档位，已知属于其他系列的组件仍然不猜。
 */
function candidateNames(models, family, role, kind, current) {
  const shared = kind === 'base' && SHARED_COMPONENT_ROLES.has(role)
  const wanted = shared ? normalName(current) : ''
  const ordered = []
  const rankOf = new Map()
  for (const model of models) {
    if (model.kind !== kind) continue
    if (kind === 'base' && modelRoleOfName(model.name) !== role) continue
    if (!safeFileName(model.name)) continue
    const name = normalName(model.name)
    const modelFamily = typeof model.family === 'string' ? model.family : ''
    let rank
    if (!family) {
      // 没有指定系列时沿用旧行为：同角色候选全收，只按文件名排序。
      rank = 0
    } else if (!shared) {
      if (modelFamily !== family) continue
      rank = 0
    } else if (wanted && name === wanted) {
      rank = 0
    } else if (modelFamily === family) {
      rank = 1
    } else if (!modelFamily || modelFamily === 'unknown') {
      rank = 2
    } else {
      continue
    }
    const seen = rankOf.get(name)
    if (seen === undefined) {
      rankOf.set(name, rank)
      ordered.push(name)
    } else if (rank < seen) {
      rankOf.set(name, rank)
    }
  }
  return ordered.sort((left, right) => (
    (rankOf.get(left) ?? 0) - (rankOf.get(right) ?? 0) || left.localeCompare(right)
  ))
}

function preferred(candidates, current) {
  if (!candidates.length) return null
  const wanted = normalName(current)
  const exact = candidates.find(name => name === wanted)
  // 同一个文件换了子目录，仍然是同一个文件。
  const sameLeaf = candidates.find(name => leafName(name).toLowerCase() === leafName(wanted).toLowerCase())
  return exact ?? sameLeaf ?? candidates[0]
}

/** 本机有没有装这个系列的加速 LoRA。 */
export function hasInstalledAccelerator(models, family) {
  return publicModelList(models).some(model => model.kind === 'lora' && model.family === family && isAcceleratorModel(model))
}

/**
 * 模板原底模不在本机时该用哪一个。规划、提交与网页档案都按这个顺序选，不会各选各的：
 * 完整路径相同 → 文件名相同 → 改图专用与否和模板一致 → Turbo 与否合适 → 按名字。
 * 装了加速 LoRA 时优先普通底模（加速由 LoRA 负责），没装时优先与模板同类。
 */
export function rankBaseNames(names, templateName, {acceleratorInstalled = false} = {}) {
  const wanted = normalName(templateName)
  const isEdit = name => /(?:^|[^a-z0-9])edit(?=$|[^a-z0-9])/i.test(leafName(name))
  const wantTurbo = !acceleratorInstalled && isTurboBaseName(wanted)
  const penalty = name => (normalName(name) === wanted ? 0
    : leafName(name).toLowerCase() === leafName(wanted).toLowerCase() ? 1
      : 2 + 2 * Number(isEdit(name) !== isEdit(wanted)) + Number(isTurboBaseName(name) !== wantTurbo))
  return [...names].sort((left, right) => penalty(left) - penalty(right) || left.localeCompare(right))
}

/**
 * The `lora_name*` inputs of one node: `LoraLoader` has a single input, the
 * legacy stack has one per slot. Any other node has none.
 */
function loraFileFields(node) {
  if (!isRecord(node) || !isRecord(node.inputs)) return []
  if (node.class_type === NATIVE_LORA_CLASS) return ['lora_name']
  if (node.class_type === LEGACY_LORA_CLASS) {
    return Object.keys(node.inputs).filter(key => /^lora_name_\d+$/.test(key))
  }
  return []
}

/**
 * Bind the workflow's loader files to what the local archive actually has,
 * scoped to one architecture. Only unambiguous same-role candidates are used;
 * anything that cannot be resolved is reported as missing instead of guessed.
 *
 * `components` 是 comfyComponents() 的结果；`baseName` 是已经选定的底模
 * （用户锁定，或自动规划选中），给出时直接使用，不再另挑一个。
 */
export function bindArchitectureModels({workflow, family, models: modelsInput, components = null, baseName = ''} = {}) {
  if (!isRecord(workflow)) throw Error('工作流图无效，无法按架构绑定模型')
  const models = publicModelList(modelsInput)
  const graph = structuredClone(workflow)
  const changes = []
  const missing = []
  const inventorySize = models.length
  // 共享组件的归属说明：跨系列共用的 CLIP / VAE 必须能解释清楚为什么可以绑，
  // 而不是像底模那样"静默同系列"。
  const familyByName = new Map()
  for (const model of models) {
    const name = normalName(model.name)
    if (!familyByName.has(name)) {
      familyByName.set(name, typeof model.family === 'string' ? model.family : '')
    }
  }
  const sharedNote = (role, chosen) => {
    if (!SHARED_COMPONENT_ROLES.has(role) || !family) return {}
    const owner = familyByName.get(chosen) ?? ''
    if (owner === family) return {}
    return {
      shared: true,
      sharedFamily: owner || 'unknown',
      reason: owner && owner !== 'unknown'
        ? `${role === 'clip' ? '文本编码器' : 'VAE'}「${leafName(chosen)}」属于 ${owner} 系列，按共享组件跨系列绑定到 ${family}`
        : `${role === 'clip' ? '文本编码器' : 'VAE'}「${leafName(chosen)}」架构未知，按共享组件跨系列绑定到 ${family}`,
    }
  }
  // Nothing scanned locally means nothing can be verified: name each file the
  // template references so the user is told which one to provide, instead of
  // silently submitting a filename that cannot exist on this machine.
  if (!inventorySize) {
    const base = findBaseNode(graph)
    if (base && base.name) missing.push({role: 'base', name: base.name, alternatives: []})
    for (const [classType, field, role] of [
      ['CLIPLoader', 'clip_name', 'clip'],
      ['VAELoader', 'vae_name', 'vae'],
    ]) {
      const entries = Object.entries(graph)
        .filter(([, node]) => isRecord(node) && node.class_type === classType)
      if (entries.length !== 1) continue
      const name = entries[0][1].inputs?.[field]
      if (typeof name === 'string' && name) missing.push({role, name, alternatives: []})
    }
    let acceleratorReported = false
    for (const node of Object.values(graph)) {
      for (const field of loraFileFields(node)) {
        const name = node.inputs[field]
        if (!isAcceleratorName(name)) continue
        // One accelerator file is enough to unblock the render: the report
        // names the first missing one instead of listing every slot.
        if (acceleratorReported) continue
        acceleratorReported = true
        missing.push({role: 'accelerator', name, alternatives: []})
      }
    }
    return {workflow: graph, changes, missing, applied: false, inventorySize}
  }

  const base = findBaseNode(graph)
  if (base) {
    const candidates = rankBaseNames(candidateNames(models, family, 'base', 'base'), base.name, {
      acceleratorInstalled: hasInstalledAccelerator(models, family),
    })
    const chosen = baseName ? normalName(baseName) : candidates[0]
    if (!chosen) {
      missing.push({role: 'base', name: base.name, alternatives: []})
    } else if (normalName(base.name) !== chosen) {
      graph[base.id].inputs[base.field] = chosen
      changes.push({role: 'base', nodeId: base.id, field: base.field, from: base.name, to: chosen})
    }
  }

  for (const role of Object.keys(COMPONENT_LOADERS)) {
    const bound = bindComponent(graph, role, {family, models, components})
    if (bound?.missing) missing.push(bound.missing)
    if (bound?.change) changes.push({...bound.change, ...sharedNote(role, bound.change.to)})
  }

  const acceleratorCandidates = models
    .filter(model => model.kind === 'lora' && (!family || model.family === family) && isAcceleratorModel(model))
    .map(model => normalName(model.name))
    .filter((name, index, list) => list.indexOf(name) === index)
    .sort((left, right) => left.localeCompare(right))
  for (const [id, node] of Object.entries(graph)) {
    if (!isRecord(node) || !isRecord(node.inputs)) continue
    const fields = loraFileFields(node)
    for (const field of fields) {
      const current = node.inputs[field]
      if (!isAcceleratorName(current)) continue
      const chosen = preferred(acceleratorCandidates, current)
      if (!chosen) {
        if (!missing.some(item => item.role === 'accelerator' && item.name === current)) {
          missing.push({role: 'accelerator', name: current, alternatives: acceleratorCandidates.slice(0, 3)})
        }
        continue
      }
      if (normalName(current) !== chosen) {
        graph[id].inputs[field] = chosen
        changes.push({role: 'accelerator', nodeId: id, field, from: current, to: chosen})
      }
    }
  }
  return {workflow: graph, changes, missing, applied: changes.length > 0}
}

/**
 * Compact "what is missing" text: one file (or role) plus at most three usable
 * alternatives. It never dumps the whole local model inventory.
 */
export function describeMissingFiles(missing, models = [], options = {}) {
  const list = Array.isArray(missing) ? missing.filter(item => isRecord(item)) : []
  if (!list.length) return ''
  const limit = Number.isInteger(options.alternatives) && options.alternatives > 0 ? options.alternatives : 3
  const family = typeof options.family === 'string' && options.family ? options.family : ''
  const available = publicModelList(models)
  const parts = []
  for (const item of list) {
    const role = ROLE_LABELS[item.role] ?? '模型文件'
    const name = typeof item.name === 'string' && item.name ? leafName(item.name) : ''
    if (COMPONENT_LOADERS[item.role]) {
      const need = componentLabel(item.role, item.name)
      const folder = item.role === 'clip' ? 'text_encoders' : 'vae'
      const gap = /^[A-Za-z]/.test(role) ? ' ' : ''
      parts.push(`缺少${gap}${role}${name ? `「${name}」` : ''}，本机暂无同类可用文件${need ? `（需要 ${need}）` : ''}；`
        + `请先启动 ComfyUI，并确认文件在它的 ${folder} 目录里`)
      continue
    }
    let alternatives = Array.isArray(item.alternatives)
      ? item.alternatives.filter(alt => typeof alt === 'string' && alt).map(leafName)
      : []
    if (!alternatives.length && available.length) {
      const roleCandidates = item.role === 'accelerator'
        ? available.filter(model => model.kind === 'lora' && (!family || model.family === family) && isAcceleratorModel(model))
        : available.filter(model => model.kind === 'base' && (!family || model.family === family)
          && modelRoleOfName(model.name) === item.role)
      alternatives = [...new Set(roleCandidates.map(model => leafName(model.name)))]
    }
    const shown = alternatives.slice(0, limit)
    const suffix = shown.length
      ? `可用替代：${shown.join('、')}${alternatives.length > shown.length ? ` 等 ${alternatives.length} 个` : ''}`
      : '本机暂无同类可用文件，请放入模型目录后重新扫描'
    // Latin role labels (VAE) need a separator, CJK labels (底模) do not.
    const gap = /^[A-Za-z]/.test(role) ? ' ' : ''
    parts.push(`缺少${gap}${role}${name ? `「${name}」` : ''}，${suffix}`)
  }
  return parts.join('；')
}

// ---------------------------------------------------------------------------
// Step selection
// ---------------------------------------------------------------------------

/** Current LoRA rows of a graph in a shape `adaptiveSteps` understands. */
export function graphLoraRows(graph) {
  const rows = []
  if (!isRecord(graph)) return rows
  for (const [id, node] of Object.entries(graph)) {
    if (!isRecord(node) || !isRecord(node.inputs)) continue
    if (node.class_type === NATIVE_LORA_CLASS) {
      const name = node.inputs.lora_name
      if (typeof name !== 'string' || !name || /^none$/i.test(name)) continue
      rows.push({node: id, name, enabled: true, strength: Number(node.inputs.strength_model)})
      continue
    }
    if (node.class_type === LEGACY_LORA_CLASS && node.inputs.total_switch === true) {
      const count = Number.isInteger(node.inputs.lora_count) ? Math.min(10, node.inputs.lora_count) : 0
      for (let index = 1; index <= count; index += 1) {
        const name = node.inputs[`lora_name_${index}`]
        if (node.inputs[`lora_switch_${index}`] !== true || typeof name !== 'string' || !name || /^none$/i.test(name)) continue
        rows.push({node: id, name, enabled: true, strength: Number(node.inputs[`strength_model_${index}`])})
      }
    }
  }
  return rows
}

function retargetSlots(slots, changes) {
  if (!Array.isArray(slots) || !changes.length) return slots
  return slots.map(slot => {
    const targets = slot?.bind === undefined ? [] : Array.isArray(slot.bind) ? slot.bind : [slot.bind]
    const hit = changes.find(change => targets.includes(`${change.nodeId}.inputs.${change.field}`))
    if (!hit) return slot
    const next = {...slot, default: hit.to}
    // The bound file must be selectable from the slot's own option list. An
    // empty snapshot (template shipped without local files) is seeded with the
    // bound name instead of staying unusable.
    if (slot.type === 'enum' && Array.isArray(slot.options) && !slot.options.includes(hit.to)) {
      next.options = [...slot.options, hit.to]
    }
    return next
  })
}

const STEP_SLOT_NAME = /^(?:steps|ks_steps|sample_steps)$/i

const SAMPLER_CLASSES = Object.freeze(new Set([
  'KSampler',
  'KSamplerAdvanced',
  'SamplerCustom',
  'KSamplerSelect',
]))

/**
 * Write `steps` into every sampler of the graph. Templates encode the
 * accelerated step count directly in `KSampler.inputs.steps`, so a step
 * fallback that only touched the slot table would still submit 4 steps.
 */
export function applyStepsToGraph(graph, steps) {
  if (!isRecord(graph) || typeof steps !== 'number' || !Number.isFinite(steps)) return []
  const touched = []
  for (const [id, node] of Object.entries(graph)) {
    if (!isRecord(node) || !SAMPLER_CLASSES.has(node.class_type)) continue
    if (!isRecord(node.inputs) || !Object.hasOwn(node.inputs, 'steps')) continue
    if (node.inputs.steps === steps) continue
    node.inputs.steps = steps
    touched.push(id)
  }
  return touched
}

function stepSlotOf(slots) {
  if (!Array.isArray(slots)) return null
  const numeric = slots.filter(slot => slot?.type === 'number' && STEP_SLOT_NAME.test(String(slot.name ?? '')))
  if (numeric.length === 1) return numeric[0]
  const byBind = slots.filter(slot => slot?.type === 'number'
    && (Array.isArray(slot.bind) ? slot.bind : [slot.bind]).some(bind => (
      typeof bind === 'string' && /\.inputs\.(?:steps|ks_steps|sample_steps)$/i.test(bind))))
  return byBind.length === 1 ? byBind[0] : null
}

/**
 * 把 adaptiveSteps 的结论写进图和槽位默认值（就地修改 `workflow`）。
 *
 * The graph itself must carry the chosen count: a fallback that only edits the
 * slot table would still submit the accelerated 4 steps, and the reverse is
 * true for a slot default that overrides the graph at submit time.
 */
export function settleSampling({workflow, slots = [], family, decision}) {
  const stepSlot = stepSlotOf(slots)
  let settled = stepSlot && stepSlot.default !== decision.steps
    ? slots.map(slot => (slot === stepSlot ? {...slot, default: decision.steps} : slot))
    : slots
  const stepsNodes = applyStepsToGraph(workflow, decision.steps)
  const cfg = decision.accelerated ? undefined : FAMILY_STEP_PROFILE[family]?.regularCfg
  if (cfg !== undefined) {
    const binds = new Set()
    for (const [id, node] of Object.entries(workflow)) {
      if (!isRecord(node) || !SAMPLER_CLASSES.has(node.class_type) || node.inputs?.cfg !== 1) continue
      node.inputs.cfg = cfg
      binds.add(`${id}.inputs.cfg`)
    }
    settled = settled.map(slot => ([slot?.bind].flat().some(bind => binds.has(bind)) ? {...slot, default: cfg} : slot))
  }
  return {slots: settled, stepsSlot: stepSlot?.name ?? null, stepsNodes}
}

/**
 * One-stop adaptation used by the planner: bind the template to the local
 * model files of the same architecture, retarget the matching template slots,
 * choose the LoRA-appropriate step count and report what is missing.
 */
export function adaptWorkflow({workflow, slots = [], family, models = [], requestedSteps, components = null, baseName = ''} = {}) {
  if (!isRecord(workflow)) throw Error('工作流图无效，无法按架构适配')
  const templateBase = findBaseNode(workflow)
  const binding = bindArchitectureModels({workflow, family, models, components, baseName})
  const nextSlots = retargetSlots(slots, binding.changes)
  const base = findBaseNode(binding.workflow)
  const allRows = graphLoraRows(binding.workflow)
  // MOSS 模板的原底模是普通版，靠 8 步 LoRA 加速；换成 MOSS Turbo 后再叠就是重复加速，
  // 由调用方去掉。Krea2 模板本来就是"Turbo 底模 + 4 步 LoRA"，换同类底模仍保留。
  const baseReplaced = !!base && normalName(base.name) !== normalName(templateBase?.name)
  const redundantAccelerators = family === 'moss' && baseReplaced && isTurboBaseName(base.name)
    ? allRows.filter(row => row.enabled !== false && isAcceleratorName(row.name)).map(row => row.name)
    : []
  const rows = allRows.filter(row => !redundantAccelerators.includes(row.name))
  const decision = adaptiveSteps({
    family,
    rows,
    baseName: base?.name ?? '',
    requested: requestedSteps,
    models,
    // An accelerator the machine does not have must not keep the accelerated
    // step count: the render falls back to the regular count and the missing
    // file is reported below.
    verifiedOnly: binding.missing.some(item => item.role === 'accelerator'),
  })
  const settled = settleSampling({workflow: binding.workflow, slots: nextSlots, family, decision})
  // 反正要去掉的加速件，缺不缺都不影响出图。
  const missing = binding.missing.filter(item => !(item.role === 'accelerator' && redundantAccelerators.includes(item.name)))
  const missingMessage = describeMissingFiles(missing.filter(item => !item.unverified), models, {family})
  const reasons = []
  if (binding.changes.length) {
    reasons.push(`已按 ${family ?? '当前'} 架构绑定本机模型：${binding.changes
      .map(change => `${ROLE_LABELS[change.role] ?? change.role} → ${leafName(change.to)}`)
      .join('、')}`)
  }
  reasons.push(decision.reason)
  if (redundantAccelerators.length) {
    reasons.push(`底模「${leafName(base.name)}」本身就是 Turbo，已去掉模板里的加速 LoRA，避免重复加速`)
  }
  if (missingMessage) reasons.push(missingMessage)
  if (missing.some(item => item.unverified)) reasons.push('ComfyUI 还没连上，文本编码器与 VAE 会在它启动后、提交前核对')
  return {
    workflow: binding.workflow,
    slots: settled.slots,
    changes: binding.changes,
    missing,
    missingMessage,
    redundantAccelerators,
    steps: decision.steps,
    stepsAccelerated: decision.accelerated,
    stepsExplicit: decision.explicit,
    stepsSlot: settled.stepsSlot,
    stepsNodes: settled.stepsNodes,
    reasons,
  }
}

/**
 * 把作者的模板变成"这台机器能直接提交"的模板：换上本机文件、定好步数，并剪掉
 * 用不上的加速 LoRA（本机没有，或与 Turbo 底模重复）。规划提交与网页档案共用这一份。
 *
 * 剪除必须发生在绑定模型之前：留着它们，绑定器会当成"受保护但无法核对"的节点而
 * 拒绝整个方案。`degraded` 表示少了本该有的加速件，已改用常规步数。
 */
export function localizeTemplate(options) {
  const adaptation = adaptWorkflow(options)
  const absent = adaptation.missing.filter(item => item.role === 'accelerator').map(item => item.name)
  const trimmed = dropMissingAccelerators(adaptation.workflow, [...absent, ...adaptation.redundantAccelerators])
  if (!trimmed.dropped.length) return {workflow: adaptation.workflow, slots: adaptation.slots, adaptation, degraded: false}
  // 被剪掉的节点不再有参数槽位。重建链时节点编号会复用，编号还在但已换成另一个
  // LoRA 的，旧槽位同样要去掉，否则提交时会把缺失的文件名又写回去。
  const loraAt = (graph, id) => (graph[id]?.class_type === NATIVE_LORA_CLASS ? graph[id].inputs?.lora_name : null)
  const slots = adaptation.slots.filter(slot => (slot?.bind === undefined ? [] : [slot.bind].flat()).every(bind => {
    const id = String(bind).split('.')[0]
    return Object.hasOwn(trimmed.workflow, id) && loraAt(trimmed.workflow, id) === loraAt(adaptation.workflow, id)
  })).map(slot => {
    // 旧堆栈模板是关开关而不是删节点：槽位默认值也要一起关，否则提交时又会打开。
    const off = [slot?.bind].flat().some(bind => {
      const [id, , field] = String(bind).split('.')
      return /^lora_switch_\d+$/.test(field ?? '') && trimmed.workflow[id]?.inputs?.[field] === false
        && adaptation.workflow[id]?.inputs?.[field] === true
    })
    return off ? {...slot, default: false} : slot
  })
  return {workflow: trimmed.workflow, slots, adaptation, degraded: absent.length > 0}
}

function resolvedFamilySteps(family) {
  return FAMILY_STEP_PROFILE[family] ?? FAMILY_STEP_PROFILE.krea2
}

/**
 * Pick sampling steps for one architecture. Without an accelerator LoRA (and
 * without a native Turbo base) the template's accelerated step count is too
 * low, so the plain base-model step count is used and the reason is reported.
 *
 * `verifiedOnly` makes the decision trust the scanned archive instead of the
 * graph: an accelerator file that is not on this machine cannot keep the
 * accelerated step count, so the render falls back to the regular count.
 */
export function adaptiveSteps({family, rows = [], baseName = '', requested, models = [], verifiedOnly = false} = {}) {
  const profile = resolvedFamilySteps(family)
  const byName = new Map()
  for (const model of publicModelList(models)) {
    if (model.kind === 'lora') byName.set(normalName(model.name), model)
  }
  const acceleratorRows = normalizeLoraRows(rows.filter(row => isRecord(row) && row.enabled !== false))
    .filter(row => {
      const known = byName.get(normalName(row.name))
      if (!verifiedOnly) return isAcceleratorName(row.name) || isAcceleratorModel(known)
      if (!known) return false
      if (family && known.family && known.family !== family) return false
      return isAcceleratorModel(known)
    })
  const turboBase = isTurboBaseName(baseName)
  const accelerated = acceleratorRows.length > 0 || turboBase
  if (typeof requested === 'number' && Number.isFinite(requested)) {
    return {
      steps: requested,
      accelerated,
      explicit: true,
      reason: `沿用用户显式指定的 ${requested} 步${accelerated ? '（检测到加速件/加速底模，仍按用户值执行）' : ''}`,
    }
  }
  if (accelerated) {
    const source = acceleratorRows.length
      ? `加速 LoRA「${leafName(acceleratorRows[0].name)}」`
      : `原生 Turbo 底模「${leafName(baseName)}」`
    return {
      steps: profile.accelerated,
      accelerated: true,
      explicit: false,
      reason: `检测到${source}，保持 ${profile.accelerated} 步加速采样`,
    }
  }
  return {
    steps: profile.regular,
    accelerated: false,
    explicit: false,
    reason: `未检测到加速 LoRA，已从 ${profile.accelerated} 步回退到该底模常规 ${profile.regular} 步`,
  }
}
