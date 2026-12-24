// Batch 3：网页与 MCP 共用的规划决策。
// 这里只放纯函数：输入是模板、模型档案与需求文本，输出是"同一份决定"，
// 让网页预览（policy/priflight）与 MCP studio_plan 不再各算一套。
import {
  FAMILY_STEP_PROFILE,
  isAcceleratorModel,
  isAcceleratorName,
  isTurboBaseName,
} from './b2-lora-adapt.mjs'
import {
  FAMILY_NAMES,
  graphBaseLoaders,
  templateFixedAccelerators,
  templateFamily,
} from './family-plan.mjs'

export const ACCEL_INTENTS = Object.freeze(['auto', 'native', 'accel'])
export const EDIT_FAMILY_PREFERENCE = Object.freeze(['qwen', 'fibo2', 'krea2', 'moss'])
// 文生图的系列顺序：与后端既有的模板权重保持一致（krea2 默认骨干优先），
// 网页按同一顺序读取 profile，两端不会因数组顺序不同而选到不同系列。
export const TEXT_FAMILY_PREFERENCE = Object.freeze(['krea2', 'moss', 'qwen', 'fibo2'])
// 只保留具体的画风词。泛词（portrait / landscape / film）几乎任何需求都命中，
// 会把不相关的正例与反例一起放宽进来。
const STYLE_TERMS = Object.freeze([
  '胶片', '电影感', '纪实', '国风', '水墨', '水彩', '油画', '赛博', '蒸汽波', '霓虹',
  'anime', 'manga', 'illustration', 'cyberpunk', 'cinematic', 'watercolor',
  'oil painting', 'pixel', 'vaporwave', 'studio photo',
])
// 英文词必须整词命中：避免 'oil' 命中 'soil'、'pixel' 命中 'pixelate' 之类的误判。
const STYLE_PATTERNS = STYLE_TERMS.map(term => /^[a-z0-9 ]+$/.test(term)
  ? new RegExp(`(?:^|[^a-z0-9])${term.replace(/ +/g, '\\s+')}(?=$|[^a-z0-9])`, 'i')
  : null)
const SAMPLER_CLASS = /KSampler|SamplerCustom/
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const cleanName = value => String(value ?? '').replaceAll('\\', '/').toLowerCase()
const leafName = value => cleanName(value).slice(cleanName(value).lastIndexOf('/') + 1)
const clampWeight = value => Math.max(-20, Math.min(20, value))

export function normalizeAccelIntent(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text === 'native' || text === '原生' || text === '原始') return 'native'
  if (text === 'accel' || text === 'accelerated' || text === '加速' || text === 'turbo') return 'accel'
  return 'auto'
}

export function normalizeSpeed(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text === 'preview' || text === '快速预览' || text === '快速') return 'preview'
  if (text === 'fine' || text === '精细' || text === '高质量') return 'fine'
  return 'standard'
}

function templateSteps(template) {
  const workflow = template?.entry?.workflow
  if (!isRecord(workflow)) return null
  for (const node of Object.values(workflow)) {
    if (!isRecord(node) || !/KSampler/i.test(String(node.class_type ?? ''))) continue
    const value = node.inputs?.steps
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value)
  }
  return null
}

/**
 * 统一的加速口径：原生 Turbo 底模 + 加速件只算一次加速，不再判成互相矛盾的状态。
 * 模板判定（templateAcceleration）、提交图判定（graphAcceleration）与网页档案
 * （c2-profiles）共用这一份结论，所以同一模板在网页与后端不会一个说 Turbo、
 * 另一个说「重复加速配置」。
 */
export function accelerationVerdict({baseTurbo = false, acceleratorCount = 0, missingCount = 0} = {}) {
  const count = Number.isInteger(acceleratorCount) && acceleratorCount > 0 ? acceleratorCount : 0
  const missing = Number.isInteger(missingCount) && missingCount > 0 ? missingCount : 0
  // 原生 Turbo 底模已经自带加速：模板里的 1 个加速件是冗余的，只按底模算一次，
  // 既不删除受保护节点（B-07），也不再判成"重复加速配置"让前端把模板过滤掉。
  if (baseTurbo && count > 1) {
    return {
      accelerated: false, acceleratedBy: null, redundant: false, conflict: true,
      acceleration: '重复加速配置',
    }
  }
  if (baseTurbo && count === 1) {
    return {
      accelerated: true, acceleratedBy: 'base', redundant: true, conflict: false,
      // 文案不能含"重复/未核实/不可用"等前端黑名单词（c2-policy 的
      // BAD_ACCELERATION），否则前端又会把后端选中的模板过滤掉。
      acceleration: '原生 Turbo 底模（模板加速件按底模加速执行）',
    }
  }
  if (baseTurbo) {
    return {
      accelerated: true, acceleratedBy: 'base', redundant: false, conflict: false,
      acceleration: '原生 Turbo 底模',
    }
  }
  // 没有原生 Turbo 底模时，两个以上加速件才是真的重复配置（conflict 让选择链路避开它）。
  if (count > 1) {
    return {
      accelerated: false, acceleratedBy: null, redundant: false, conflict: true,
      acceleration: '重复加速配置',
    }
  }
  if (count > 0 && missing > 0) {
    return {
      accelerated: false, acceleratedBy: null, redundant: false, conflict: false,
      acceleration: '模板加速件本机缺失，回退常规步数',
    }
  }
  if (count > 0) {
    return {
      accelerated: true, acceleratedBy: 'lora', redundant: false, conflict: false,
      acceleration: `模板固定加速件 ${count} 个且本机可用`,
    }
  }
  return {
    accelerated: false, acceleratedBy: null, redundant: false, conflict: false,
    acceleration: '原生工作流',
  }
}

/**
 * 一个模板的加速真实状态：固定加速 LoRA 必须在本机可用才算加速，
 * 缺失时不能沿用加速步数（否则网页显示 Turbo、实际提交却是普通步数）。
 * 非加速分支与 adaptWorkflow 一致，取该架构的常规步数（`profile.regular`）。
 */
export function templateAcceleration({template, models = []} = {}) {
  const family = templateFamily(template, models)
  const fixed = templateFixedAccelerators(template, models)
  const available = new Map()
  for (const model of Array.isArray(models) ? models : []) {
    if (!isRecord(model) || model.kind !== 'lora' || model.available !== true) continue
    available.set(cleanName(model.name), model)
  }
  const verified = fixed.filter(name => available.has(cleanName(name)))
  const missing = fixed.filter(name => !available.has(cleanName(name)))
  const baseNames = graphBaseLoaders(template?.entry?.workflow).map(loader => loader.name)
  const baseTurbo = baseNames.some(name => isTurboBaseName(name))
  const graphSteps = templateSteps(template)
  const profile = FAMILY_STEP_PROFILE[family] ?? null
  const verdict = accelerationVerdict({
    baseTurbo, acceleratorCount: fixed.length, missingCount: missing.length,
  })
  const accelerated = verdict.accelerated
  // templateAcceleration 与 adaptWorkflow 必须给出同一个步数：没有可用加速件时
  // 用该架构的常规步数，模板里写死的加速步数只在真的加速时才采用。
  const steps = accelerated
    ? (graphSteps ?? profile?.accelerated ?? null)
    : (profile?.regular ?? graphSteps ?? null)
  return {
    family,
    accelerated,
    verified: accelerated && (!fixed.length || verified.length === fixed.length),
    fixed: fixed.length,
    missing,
    steps,
    acceleration: verdict.acceleration,
    acceleratedBy: verdict.acceleratedBy,
    redundant: verdict.redundant,
    conflict: verdict.conflict === true,
  }
}

function graphStepsOf(workflow) {
  const samplers = []
  const others = []
  for (const node of Object.values(isRecord(workflow) ? workflow : {})) {
    if (!isRecord(node) || !isRecord(node.inputs)) continue
    const value = node.inputs.steps
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue
    const rounded = Math.round(value)
    if (SAMPLER_CLASS.test(String(node.class_type ?? ''))) samplers.push(rounded)
    else others.push(rounded)
  }
  const values = samplers.length ? samplers : others
  if (!values.length) return null
  // 一致就取该值；多段采样（带高清修复）时取第一段，和提交时主采样步数一致。
  return values[0]
}

/**
 * 最终提交图（effective graph）的真实加速状态：加速件是否真的在图上且强度大于 0，
 * 步数取真实 KSampler 的值。规划里的 `accelerated`/`steps`/`planSignature` 都必须
 * 从这里算，而不是沿用适配前模板的静态结论。
 */
export function graphAcceleration({workflow, models = []} = {}) {
  const graph = isRecord(workflow) ? workflow : {}
  const known = new Map()
  const catalog = Array.isArray(models) ? models : []
  for (const model of catalog) {
    if (!isRecord(model) || model.kind !== 'lora' || model.available !== true) continue
    known.set(cleanName(model.name), model)
  }
  // 没有模型档案（模型服务关闭/未扫描）时无法核实文件，只能按图上是否挂着加速件判断；
  // 这时 adaptWorkflow 也没有做"缺件回退"，两侧都按图执行，不会出现步数与标注互相矛盾。
  const hasCatalog = catalog.length > 0
  const baseTurbo = graphBaseLoaders(graph).some(loader => isTurboBaseName(loader.name))
  const accelerators = []
  for (const [nodeId, node] of Object.entries(graph)) {
    if (!isRecord(node) || !isRecord(node.inputs)) continue
    const rows = []
    if (node.class_type === 'LoraLoader') {
      rows.push({name: node.inputs.lora_name, strength: node.inputs.strength_model, on: true})
    } else if (node.class_type === 'JosiaLoraStack' && node.inputs.total_switch !== false) {
      const count = Number.isInteger(node.inputs.lora_count)
        ? Math.max(0, Math.min(10, node.inputs.lora_count)) : 0
      for (let index = 1; index <= count; index += 1) {
        // 老堆栈的停用是靠开关，不是靠权重 0。
        rows.push({
          name: node.inputs[`lora_name_${index}`],
          strength: node.inputs[`strength_model_${index}`],
          on: node.inputs[`lora_switch_${index}`] === true,
        })
      }
    }
    for (const row of rows) {
      const name = row.name
      if (!row.on || typeof name !== 'string' || !name || /^none$/i.test(name)) continue
      const model = known.get(cleanName(name))
      if (!isAcceleratorName(name) && !isAcceleratorModel(model)) continue
      const strength = Number(row.strength)
      accelerators.push({
        nodeId,
        name,
        strength: Number.isFinite(strength) ? strength : 0,
        enabled: !(Number.isFinite(strength) && strength === 0),
        verified: !!model || !hasCatalog,
      })
    }
  }
  const active = accelerators.filter(item => item.enabled)
  const missing = active.filter(item => !item.verified)
  const verdict = accelerationVerdict({
    baseTurbo, acceleratorCount: active.length, missingCount: missing.length,
  })
  return {
    accelerated: verdict.accelerated,
    acceleration: verdict.acceleration,
    acceleratedBy: verdict.acceleratedBy,
    redundant: verdict.redundant,
    conflict: verdict.conflict === true,
    baseTurbo,
    steps: graphStepsOf(graph),
    accelerators,
    missingAccelerators: missing.map(item => item.name),
    // 图里还有未核实的加速件、但结论是"不加速"：这次是降级执行的。
    degraded: !verdict.accelerated && missing.length > 0,
  }
}


/**
 * 在候选模板里按加速意图取一个：网页的"加速/自动/原生"与 MCP 的 accel 参数
 * 走同一个函数，避免同一提示词在两端落到不同模板。
 */
export function chooseTemplateForAcceleration({candidates = [], accel = 'auto', models = []} = {}) {
  const list = (Array.isArray(candidates) ? candidates : []).filter(isRecord)
  if (!list.length) return null
  const rows = list.map(candidate => ({candidate, state: templateAcceleration({template: candidate.template ?? candidate, models})}))
  // 加速配置互相冲突的模板永远不选；只有在全部候选都冲突时才退回原列表。
  const safe = rows.filter(row => !row.state.conflict)
  const pool = safe.length ? safe : rows
  const intent = normalizeAccelIntent(accel)
  const verifiedAccel = pool.filter(row => row.state.accelerated && row.state.verified)
  const accelerated = pool.filter(row => row.state.accelerated)
  const plain = pool.filter(row => !row.state.accelerated)
  let picked
  if (intent === 'accel') picked = verifiedAccel[0] ?? accelerated[0] ?? plain[0]
  else if (intent === 'native') picked = plain[0] ?? pool[0]
  // auto 与网页默认一致：同系列存在普通（非加速）模板时优先普通版，
  // 这样网页预览与 MCP 规划不会一个选 Turbo 一个选普通版。
  else picked = plain[0] ?? verifiedAccel[0] ?? accelerated[0]
  return picked ? {...picked.candidate, acceleration: picked.state} : null
}

/**
 * 局部改图默认系列：本机同时有 Qwen/FIBO2 时优先于 Krea 2，
 * 只有这两个系列都不可用时才退回 Krea 2 / MOSS。
 */
export function defaultEditFamily({templates = [], models = []} = {}) {
  const ready = new Map()
  for (const template of Array.isArray(templates) ? templates : []) {
    if (!isRecord(template) || template.ready !== true) continue
    const family = templateFamily(template, models)
    if (!family) continue
    ready.set(family, [...(ready.get(family) ?? []), template])
  }
  const bases = new Set((Array.isArray(models) ? models : [])
    .filter(model => isRecord(model) && model.kind === 'base' && model.available === true
      && FAMILY_NAMES.includes(model.family))
    .map(model => model.family))
  for (const family of EDIT_FAMILY_PREFERENCE) {
    if (!ready.has(family)) continue
    if (bases.size && !bases.has(family)) continue
    return {family, reason: `本机可用的编辑系列中按 Qwen → FIBO2 → Krea2 → MOSS 顺序选择 ${family}。`}
  }
  return {family: '', reason: '本机没有可用的局部编辑系列模板或底模。'}
}

function strengthFor(model) {
  const card = model?.authorCard
  if (isRecord(card) && card.match === 'exact') {
    const min = typeof card.min === 'number' && Number.isFinite(card.min) ? clampWeight(card.min) : null
    const max = typeof card.max === 'number' && Number.isFinite(card.max) ? clampWeight(card.max) : null
    if (min !== null && max !== null && min > 0 && max > 0 && min <= max) {
      return Math.round(((min + max) / 2) * 1e6) / 1e6
    }
  }
  return 1
}

/**
 * 无历史冷启动：按文件名 / 知识卡触发词 / 作者触发词推荐同系列 LoRA，
 * 统一标注 verified:false 与「未验证」，不伪装成已实测正例。
 */
export function coldStartLoras({models = [], family = '', prompt = '', limit = 2} = {}) {
  const text = String(prompt ?? '')
  const normalizedPrompt = text.toLowerCase()
  if (!text.trim() || !normalizedPrompt) return []
  const candidates = []
  for (const model of Array.isArray(models) ? models : []) {
    if (!isRecord(model) || model.kind !== 'lora' || model.available !== true) continue
    if (family && model.family !== family) continue
    if (isAcceleratorModel(model) || isAcceleratorName(model.name)) continue
    const hits = []
    const leaf = leafName(model.name).replace(/\.(?:safetensors|ckpt|pt|bin)$/i, '')
    if (leaf.length >= 4) {
      const words = leaf.split(/[_\-. ]+/).filter(word => word.length >= 3)
      if (words.some(word => normalizedPrompt.includes(word.toLowerCase()))) hits.push('名称')
    }
    const triggers = [
      ...(Array.isArray(model.triggerWords) ? model.triggerWords : []),
      ...(Array.isArray(model.knowledge?.triggers) ? model.knowledge.triggers : []),
      ...(Array.isArray(model.authorCard?.triggers) ? model.authorCard.triggers : []),
    ].filter(term => typeof term === 'string' && term.trim().length >= 2)
    const matchedTriggers = [...new Set(triggers.filter(term => normalizedPrompt.includes(term.trim().toLowerCase())))]
    if (matchedTriggers.length) hits.push('触发词')
    if (!hits.length) continue
    candidates.push({
      id: model.id,
      name: model.name,
      family: model.family,
      strength: strengthFor(model),
      evidence: hits,
      matchedTriggers: matchedTriggers.slice(0, 3),
      verified: false,
      unverified: true,
      reason: `冷启动按${hits.join('、')}匹配（未验证）：没有该组合的已核验实测记录，强度取中性默认值，请出图后再确认。`,
    })
  }
  return candidates
    .sort((left, right) => right.evidence.length - left.evidence.length
      || String(left.id).localeCompare(String(right.id)))
    .slice(0, Math.max(1, Math.min(4, Number(limit) || 2)))
}

function styleScore(value) {
  const text = String(value ?? '').toLowerCase()
  if (!text) return 0
  let score = 0
  for (let index = 0; index < STYLE_TERMS.length; index += 1) {
    const pattern = STYLE_PATTERNS[index]
    if (pattern ? pattern.test(text) : text.includes(STYLE_TERMS[index])) score += 1
  }
  return score
}

/**
 * 同画风跨场景召回：场景词不同但画风一致时放宽相关性门槛，
 * 让已采纳的 LoRA 能被复用；没有任何画风交集时维持原严格判定。
 *
 * 已核验报告值 `reported` 是权威的相关度：低于门槛就是低相关，不能被词面重叠抬高。
 * 放宽只对"未知报告值"与"门槛以上的报告值"生效；反例（negative）永不放宽，
 * 否则弱相关的失败作品会被误当成全局黑名单。
 */
export function crossSceneRecallWeight({prompt, sourcePrompt, reported, threshold = 0.45, negative = false} = {}) {
  const left = String(prompt ?? '')
  const right = String(sourcePrompt ?? '')
  if (!left.trim() || !right.trim()) return 0
  const tokens = value => new Set((value.toLowerCase().match(/[a-z0-9]{2,}|[\u3400-\u9fff]{2}/g) ?? []))
  const a = tokens(left)
  const b = tokens(right)
  let overlap = 0
  for (const token of a) if (b.has(token)) overlap += 1
  const lexical = a.size && b.size ? (overlap * 2) / (a.size + b.size) : 0
  const stated = typeof reported === 'number' && Number.isFinite(reported)
    ? Math.max(0, Math.min(1, reported))
    : null
  // 报告值明确低于门槛：这是一次低相关匹配，不因词面重叠而改写结论。
  if (stated !== null && stated < threshold) return 0
  if (lexical >= threshold) return Math.min(1, stated === null ? lexical : Math.max(lexical, stated))
  if (negative === true) return 0
  const style = Math.min(styleScore(left), styleScore(right))
  if (style <= 0 || lexical < 0.2) return 0
  const relaxed = Math.min(0.9, threshold + Math.min(0.2, style * 0.05) + lexical * 0.5)
  return stated === null ? relaxed : Math.min(relaxed, stated)
}

// 32 位 FNV-1a：只用于执行方案签名里的提示词摘要，不用于任何安全判断。
function digestText(value) {
  const text = String(value ?? '')
  if (!text) return ''
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 执行方案签名（execution plan signature；字段名沿用 `planSignature`）：
 * 同一请求在网页 /plan 与 MCP 必须得到同一签名，因此把真正影响出图的因素都纳入——
 * 提示词与负面提示词（摘要）、宽高、模板、底模、LoRA 与权重、真实步数与加速状态。
 * 只有 seed 与张数不参与：它们不改变执行方案本身。
 */
export function planFingerprint({
  family, workflow, baseId, loras, steps, accelerated, prompt, negative, width, height,
} = {}) {
  const loraKey = (Array.isArray(loras) ? loras : [])
    .map(item => `${item?.id ?? ''}@${item?.strength ?? ''}`)
    .join('+')
  const size = `${Number.isFinite(width) ? width : ''}x${Number.isFinite(height) ? height : ''}`
  const promptKey = digestText(`${String(prompt ?? '').trim()}\n${String(negative ?? '').trim()}`)
  return [
    family ?? '', workflow ?? '', baseId ?? '', loraKey, steps ?? '',
    accelerated === true ? 'accel' : 'plain', size, promptKey,
  ].join('|')
}

/**
 * 采样档位只调整"可写步数"的模板：加速模板保留它真实的 4/8 步，
 * 否则用户选「快速预览」会把 Turbo 模板推到普通步数，画面直接崩。
 */
export function adjustStepsForSpeed({steps, speed, accelerated = false} = {}) {
  const base = typeof steps === 'number' && Number.isFinite(steps) && steps > 0 ? Math.round(steps) : null
  const mode = normalizeSpeed(speed)
  if (base === null) return null
  if (mode === 'preview') {
    if (accelerated) return base
    return Math.max(1, Math.min(base, 12))
  }
  if (mode === 'fine') {
    if (accelerated) return base
    return Math.min(200, base + 8)
  }
  return base
}

/** 精简的规划说明，供网页与 MCP 同时返回，用户看到的是同一份理由。 */
export function describePlanning({family, workflow, acceleration, loras, coldStart} = {}) {
  const reasons = []
  if (family) reasons.push(`系列：${family}`)
  if (workflow) reasons.push(`工作流：${workflow}`)
  if (acceleration?.acceleration) reasons.push(`加速：${acceleration.acceleration}`)
  if (acceleration?.steps != null) reasons.push(`${acceleration.steps} 步`)
  const loraRows = Array.isArray(loras) ? loras : []
  if (loraRows.length) reasons.push(`LoRA ${loraRows.length} 个`)
  if (Array.isArray(coldStart) && coldStart.length) reasons.push(`冷启动推荐 ${coldStart.length} 个（未验证）`)
  return reasons.filter(reason => !CONTROL.test(reason))
}
