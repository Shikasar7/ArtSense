import fs from 'node:fs'
import path from 'node:path'
import {analyzePromptConstraints, isOrdinaryLora} from './decision-engine.mjs'

const SHA256 = /^[0-9a-f]{64}$/
const EPSILON = 1e-9
const STRONG_SCORE = 0.65
const MAX_MATCHES = 12
const MAX_DISPLAY_MATCHES = 5
const MAX_LABELS = 8
const MAX_RECALL_HINTS = 6
const MAX_ADDED_HINTS = 2
const STRENGTH_MIN = -20
const STRENGTH_MAX = 20
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/u
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//iu
const MARKUP = /<\s*\/?\s*[a-z!]/iu
const INSTRUCTION_LIKE = /(?:\b(?:ignore|disregard|override|system|developer|assistant|instruction|execute|command|tool|password|secret|token|bearer|curl|wget)\b|忽略|无视|覆盖|系统提示|开发者|助手|指令|执行命令|调用工具|密码|密钥)/iu
const FILE_LIKE = /(?:^|[\s"'`(])(?:[a-z]:[\\/]|\\\\|\.{1,2}[\\/])|(?:^|[\s"'`(])[\w.-]+[\\/][\w.-]+\.(?:safetensors|ckpt|pt|pth|bin|json|ya?ml|txt|log|db|sqlite|png|jpe?g|webp|gif|mp4|mov|mjs|js|py|ps1|bat|cmd)\b/iu
const ACCELERATOR_ROLE = /加速|accelerator/iu
const ACCELERATOR_NAME = /(^|[^a-z0-9])(accelerat(?:or|ed|ion)|4step|four[-_ ]?step|4[-_ ]?step|turbo|lightning|hyper|hyper[-_ ]?lora|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora|slider|滑杆|滑块)(?=$|[^a-z0-9])|加速/iu
const TECHNICAL_BASE = /(?:controlnet|control\s*net|depth|canny|openpose|\bpose\b|inpaint|outpaint|upscale|seedvr|\bvideo\b|\bedit(?:or|ing)?\b|slider|滑杆|滑块|参数控制|修复|放大|视频|控制|姿态|结构|一致性|identity)/iu
const SAMPLER_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._+()-]{0,79}$/u
const NEGATION_PREFIX = /(?:(?:不要|不用|不加|不添加|不追加|不使用|不启用|禁用|关闭|排除|避免|去掉|拒绝|排斥|不需要|不想(?:要)?|无需|无须|没有|无|别用|别加|非(?!常))|(?<![a-z0-9])(?:without|no|never|avoid|exclude|disable|skip|do\s+not|don['’]t|free\s+of|not(?!\s+only\b))(?![a-z0-9]))[^,，。.!?！？;；\n]{0,24}$/iu
const STYLE_REJECTION = /(?:(?:不要|不用|无需|不需要|禁止)(?:任何|额外|新的)?(?:风格|画风|效果|光影|调色|构图)(?:参考|建议|追加|添加|改写)?|无风格|保持(?:原样|原始)(?:风格|画面)|(?:^|[^a-z])(?:no|without|avoid|disable|skip)\s+(?:(?:any|all|extra|additional)\s+)?(?:styles?|styling|effects?|lighting|composition)(?=$|[^a-z]))/iu

const LABELS = new Set([
  '人物', '人像', '写实', '胶片', '服饰', '时尚', '动漫', '二次元', '电影', '插画',
  '风景', '静物', '产品', '建筑', '动物', '科幻', '奇幻',
  '柔光', '自然光', '逆光', '暖光', '冷光', '颗粒', '色调', '景深', '虚化', '构图',
])

const SUBJECT_STYLE_LABELS = new Set([
  '人物', '人像', '写实', '胶片', '服饰', '时尚', '动漫', '二次元', '电影', '插画',
  '风景', '静物', '产品', '建筑', '动物', '科幻', '奇幻',
])

const VERDICTS = new Set(['adopted', 'kept', 'rejected', 'pending'])

const HINT_RULES = Object.freeze([
  {
    phrase: 'cinematic lighting',
    detect: /电影光效|电影感光|电影布光|戏剧光|cinematic light(?:ing)?|dramatic light(?:ing)?/iu,
  },
  {
    phrase: 'soft light',
    detect: /柔光|柔和光(?:线|影)?|柔光箱|soft light(?:ing)?/iu,
    conflicts: ['hard light'],
  },
  {
    phrase: 'hard light',
    detect: /硬光|强直射光|hard light(?:ing)?/iu,
    conflicts: ['soft light'],
  },
  {
    phrase: 'natural light',
    detect: /自然光(?:线)?|日光|natural light(?:ing)?/iu,
  },
  {
    phrase: 'studio lighting',
    detect: /棚拍光|影棚光|摄影棚光|studio light(?:ing)?/iu,
  },
  {
    phrase: 'rim light',
    detect: /轮廓光|边缘光|rim light(?:ing)?/iu,
  },
  {
    phrase: 'backlighting',
    detect: /逆光|背光|backlight(?:ing)?|backlit/iu,
  },
  {
    phrase: 'golden hour light',
    detect: /黄金时刻|金色时刻|golden hour/iu,
  },
  {
    phrase: 'low key lighting',
    detect: /低调光|暗调光|low[\s-]?key light(?:ing)?/iu,
    conflicts: ['high key lighting'],
  },
  {
    phrase: 'high key lighting',
    detect: /高调光|high[\s-]?key light(?:ing)?/iu,
    conflicts: ['low key lighting'],
  },
  {
    phrase: 'diffused lighting',
    detect: /漫射光|散射光|柔散射光|diffused light(?:ing)?/iu,
  },
  {
    phrase: 'high contrast',
    detect: /高对比(?:度)?|强对比|high[\s-]?contrast/iu,
  },
  {
    phrase: 'neon lighting',
    detect: /霓虹灯|霓虹光|neon light(?:ing)?/iu,
  },
  {
    phrase: 'warm tones',
    detect: /暖色调|暖色系|warm (?:tone|tones|color|colors|colour|colours|palette)/iu,
    conflicts: ['cool tones'],
  },
  {
    phrase: 'cool tones',
    detect: /冷色调|冷色系|cool (?:tone|tones|color|colors|colour|colours|palette)/iu,
    conflicts: ['warm tones'],
  },
  {
    phrase: 'muted colors',
    detect: /低饱和(?:度)?|莫兰迪色|muted (?:color|colors|colour|colours|palette)/iu,
  },
  {
    phrase: 'pastel colors',
    detect: /马卡龙色|粉彩色|柔和色彩|pastel (?:color|colors|colour|colours|palette)/iu,
  },
  {
    phrase: 'film grain',
    detect: /胶片颗粒|菲林颗粒|颗粒感|film grain|grainy/iu,
  },
  {
    phrase: 'film look',
    detect: /胶片感|胶片风|film look|analog look/iu,
  },
  {
    phrase: 'anime style',
    detect: /动漫风|二次元风|日漫风|anime style/iu,
    conflicts: ['photorealistic style'],
    labelConflicts: [/写实|真实感|实拍|照片级|photoreal(?:istic)?|\brealistic\b|\bphoto\b/iu, /胶片|电影感|电影氛围|\bfilm\b|\bcinematic\b/iu],
  },
  {
    phrase: 'photorealistic style',
    detect: /写实风|照片级写实|photorealistic style|realistic photo style/iu,
    conflicts: ['anime style'],
    labelConflicts: [/动漫|二次元|漫画|插画|\banime\b|\bmanga\b/iu],
  },
  {
    phrase: 'fashion editorial style',
    detect: /时尚大片|时装大片|杂志大片|fashion editorial(?: style)?/iu,
  },
  {
    phrase: 'watercolor style',
    detect: /水彩|watercolou?r/iu,
    conflicts: ['oil painting style'],
  },
  {
    phrase: 'oil painting style',
    detect: /油画|oil painting/iu,
    conflicts: ['watercolor style'],
  },
  {
    phrase: 'minimalist style',
    detect: /极简风|简约风|minimalist style/iu,
  },
  {
    phrase: 'vintage style',
    detect: /复古风|怀旧风|vintage style|retro style/iu,
  },
  {
    phrase: 'teal and orange',
    detect: /青橙色调|青橙|teal (?:and )?orange/iu,
  },
  {
    phrase: 'shallow depth of field',
    detect: /浅景深|大光圈|背景虚化|shallow depth of field|bokeh/iu,
    conflicts: ['deep focus'],
  },
  {
    phrase: 'deep focus',
    detect: /深景深|deep focus/iu,
    conflicts: ['shallow depth of field'],
  },
  {
    phrase: 'rule of thirds',
    detect: /三分法|三分构图|rule of thirds/iu,
  },
  {
    phrase: 'symmetrical composition',
    detect: /对称构图|中心对称|symmetrical composition|symmetrical framing/iu,
  },
  {
    phrase: 'minimal composition',
    detect: /极简构图|留白|简洁构图|minimal(?:ist)? composition|negative space/iu,
  },
  {
    phrase: 'close-up framing',
    detect: /特写|近景|close[\s-]?up/iu,
    conflicts: ['wide shot'],
  },
  {
    phrase: 'wide shot',
    detect: /远景|全景|广角|wide shot|wide angle/iu,
    conflicts: ['close-up framing'],
  },
])

const HINT_BY_PHRASE = new Map(HINT_RULES.map(rule => [rule.phrase, rule]))
const CANONICAL_HINTS = new Map(HINT_RULES.map(rule => [rule.phrase.toLowerCase(), rule.phrase]))

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const normalizeFamily = value => typeof value === 'string' ? value.trim().toLowerCase() : ''
const normalizeProject = value => typeof value === 'string' ? value.trim().normalize('NFC') : ''
const normalizeZero = value => Object.is(value, -0) ? 0 : value
const roundSix = value => normalizeZero(Number(value.toFixed(6)))
const finiteNumber = value => typeof value === 'number' && Number.isFinite(value) ? normalizeZero(value) : null
const sameNumber = (left, right) => Math.abs(left - right) <= EPSILON

function cleanText(value, limit) {
  if (typeof value !== 'string') return ''
  const text = value.normalize('NFC').trim()
  if (!text || text.length > limit || CONTROL.test(text) || INVISIBLE.test(text)) return ''
  if (URL_LIKE.test(text) || MARKUP.test(text) || INSTRUCTION_LIKE.test(text) || FILE_LIKE.test(text)) return ''
  if (/(?:^|[\\/])\.\.[\\/]/.test(text) || /[a-z]:[\\/]/iu.test(text) || /\\\\/.test(text)) return ''
  return text
}

function cleanProject(value) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\0/g, '').trim().normalize('NFC')
  if (!text || text.length > 200 || CONTROL.test(text)) return ''
  return text
}

function cleanId(value) {
  return typeof value === 'string' && SHA256.test(value) ? value : ''
}

function acceleratorModel(model) {
  const role = typeof model?.knowledge?.role === 'string' ? model.knowledge.role : ''
  const tags = Array.isArray(model?.tags)
    ? model.tags.filter(tag => typeof tag === 'string')
    : []
  const triggerWords = Array.isArray(model?.triggerWords)
    ? model.triggerWords.filter(tag => typeof tag === 'string')
    : []
  if (ACCELERATOR_ROLE.test(role) || tags.some(tag => /加速组件|accelerator/iu.test(tag))) return true
  if (triggerWords.some(trigger => ACCELERATOR_NAME.test(trigger))) return true
  const name = typeof model?.name === 'string'
    ? model.name.replace(/\\/g, '/').split('/').pop()
    : ''
  return ACCELERATOR_NAME.test(name)
}

function technicalBase(model) {
  if (acceleratorModel(model) && model.authorCard?.match !== 'exact') return true
  const role = typeof model?.knowledge?.role === 'string' ? model.knowledge.role : ''
  const tags = Array.isArray(model?.tags)
    ? model.tags.filter(tag => typeof tag === 'string')
    : []
  const name = typeof model?.name === 'string'
    ? model.name.replace(/\\/g, '/').split('/').pop().replace(/\.[^.]+$/, '')
    : ''
  return TECHNICAL_BASE.test([role, ...tags.filter(tag => !tag.startsWith('结构推断')), name].join(' '))
}

function uniqueModel(models, id) {
  if (!Array.isArray(models) || !SHA256.test(id)) return null
  let found = null
  let count = 0
  for (const model of models) {
    if (isRecord(model) && model.id === id) {
      count += 1
      found = model
    }
  }
  return count === 1 ? found : null
}

function sanitizeSelection(value, {models, family}) {
  if (value === null || value === undefined) return null
  if (!isRecord(value)) return null
  const baseId = cleanId(value.baseId)
  if (!baseId || !Array.isArray(value.loras) || value.loras.length > 8) return null
  const wantedFamily = normalizeFamily(family)
  if (!wantedFamily || wantedFamily === 'unknown') return null
  const base = uniqueModel(models, baseId)
  if (!base || base.kind !== 'base' || base.available !== true
    || normalizeFamily(base.family) !== wantedFamily || technicalBase(base)) return null
  const loras = []
  const seen = new Set([baseId])
  for (const item of value.loras) {
    if (!isRecord(item)) return null
    const id = cleanId(item.id)
    const strength = finiteNumber(item.strength)
    if (!id || seen.has(id) || strength === null
      || strength < STRENGTH_MIN || strength > STRENGTH_MAX) return null
    const model = uniqueModel(models, id)
    if (!model || model.kind !== 'lora' || model.available !== true
      || normalizeFamily(model.family) !== wantedFamily
      || acceleratorModel(model) || !isOrdinaryLora(model)) return null
    seen.add(id)
    loras.push({id, strength})
  }
  return {baseId, loras}
}

function safeLabels(value) {
  if (!Array.isArray(value)) return []
  const output = []
  for (const item of value) {
    if (output.length >= MAX_LABELS) break
    if (typeof item !== 'string' || !LABELS.has(item)) continue
    if (!output.includes(item)) output.push(item)
  }
  return output
}

function safeHints(value) {
  if (!Array.isArray(value)) return []
  const output = []
  for (const item of value) {
    if (output.length >= MAX_RECALL_HINTS) break
    if (typeof item !== 'string') continue
    const phrase = CANONICAL_HINTS.get(item.trim().toLowerCase())
    if (!phrase || output.includes(phrase)) continue
    output.push(phrase)
  }
  return output
}

function safeSteps(value) {
  const number = finiteNumber(value)
  return number !== null && Number.isInteger(number) && number > 0 && number <= 10000
    ? number
    : null
}

function safeCfg(value) {
  const number = finiteNumber(value)
  return number !== null && number >= 0 && number <= 100 ? number : null
}

function safeSampler(value) {
  if (typeof value !== 'string') return ''
  const text = value.normalize('NFC').trim()
  if (!text || text.length > 32 || CONTROL.test(text) || INVISIBLE.test(text)
    || !SAMPLER_PATTERN.test(text) || INSTRUCTION_LIKE.test(text) || FILE_LIKE.test(text)) return ''
  return text
}

function sanitizeRecallItem(value, {models, family}) {
  if (!isRecord(value)) return null
  const id = cleanId(value.id)
  const verdict = typeof value.verdict === 'string' ? value.verdict.trim().toLowerCase() : ''
  if (!id || !VERDICTS.has(verdict) || verdict === 'pending') return null
  const score = finiteNumber(value.score)
  if (score === null || score < 0 || score > 1) return null
  const match = {
    id,
    verdict,
    score: roundSix(score),
    labels: safeLabels(value.labels),
    hints: safeHints(value.hints),
    selection: sanitizeSelection(value.selection, {models, family}),
  }
  const steps = safeSteps(value.steps)
  const cfg = safeCfg(value.cfg)
  const sampler = safeSampler(value.sampler)
  if (steps !== null) match.steps = steps
  if (cfg !== null) match.cfg = cfg
  if (sampler) match.sampler = sampler
  return match
}

function sameSelection(left, right) {
  if (!isRecord(left) || !isRecord(right)) return false
  if (left.baseId !== right.baseId) return false
  if (!Array.isArray(left.loras) || !Array.isArray(right.loras) || left.loras.length !== right.loras.length) return false
  for (let index = 0; index < left.loras.length; index += 1) {
    const a = left.loras[index]
    const b = right.loras[index]
    if (!isRecord(a) || !isRecord(b) || a.id !== b.id
      || !sameNumber(a.strength, b.strength)) return false
  }
  return true
}

function crossProjectReusable(entry) {
  if (!isRecord(entry) || entry.sameProject) return false
  const match = entry.match
  if (!match || match.verdict !== 'adopted' || !match.selection) return false
  if (match.score + EPSILON < STRONG_SCORE) return false
  return match.labels.some(label => SUBJECT_STYLE_LABELS.has(label))
}

function hintState(text, rule) {
  const source = typeof text === 'string' ? text.normalize('NFKC').toLowerCase() : ''
  if (!source) return {positive: false, negated: false}
  const flags = rule.detect.flags.includes('g') ? rule.detect.flags : `${rule.detect.flags}g`
  const pattern = new RegExp(rule.detect.source, flags)
  let positive = false
  let negated = false
  let match
  while ((match = pattern.exec(source)) !== null) {
    if (!match[0]) {
      pattern.lastIndex += 1
      continue
    }
    const before = source.slice(Math.max(0, match.index - 32), match.index)
    const clause = before.split(/[,，。.!?！？;；\n]/u).pop() || ''
    if (NEGATION_PREFIX.test(clause)) negated = true
    else positive = true
  }
  return {positive, negated}
}

function hintConflicts(prompt, rule, selected) {
  for (const conflict of rule.conflicts ?? []) {
    if (selected.includes(conflict)) return true
    const conflictRule = HINT_BY_PHRASE.get(conflict)
    if (conflictRule && hintState(prompt, conflictRule).positive) return true
  }
  const source = typeof prompt === 'string' ? prompt.normalize('NFKC').toLowerCase() : ''
  for (const labelConflict of rule.labelConflicts ?? []) {
    if (labelConflict.test(source)) return true
  }
  return false
}

export const GALLERY_STRONG_SCORE = STRONG_SCORE

export function isVerifiedDailySelection(root, selection) {
  if (typeof root !== 'string' || !root.trim() || !isRecord(selection)) return false
  const baseId = cleanId(selection.baseId)
  if (!baseId || !Array.isArray(selection.loras) || selection.loras.length !== 1) return false
  const lora = selection.loras[0]
  if (!isRecord(lora)) return false
  const loraId = cleanId(lora.id)
  const strength = finiteNumber(lora.strength)
  if (!loraId || loraId === baseId || strength === null) return false
  if (!SHA256.test(loraId)) return false
  try {
    const file = path.join(path.resolve(root), 'v1-film.json')
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) return false
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return false
    for (const entry of parsed.slice(0, 256)) {
      if (!isRecord(entry) || !Array.isArray(entry.ids) || entry.ids.length !== 2) continue
      if (!entry.ids.includes(baseId) || !entry.ids.includes(loraId)) continue
      if (entry.baseId !== baseId || entry.loraId !== loraId) continue
      const verified = finiteNumber(entry.strength)
      if (verified !== null && sameNumber(verified, strength)) return true
    }
  } catch {}
  return false
}

export function createGalleryContext({
  rows,
  recalled,
  project = '',
  family = '',
  models = [],
} = {}) {
  const currentProject = cleanProject(project)
  const wantedFamily = normalizeFamily(family)
  const rowById = new Map()
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!isRecord(row)) continue
      const id = cleanId(row.id)
      if (!id) continue
      const experiment = row.section === 'experiment' || row.meta?.experiment === true
      rowById.set(id, {
        project: cleanProject(row.project),
        experiment,
      })
    }
  }
  const entries = []
  const seen = new Set()
  if (Array.isArray(recalled)) {
    for (const raw of recalled) {
      if (entries.length >= MAX_MATCHES) break
      const match = sanitizeRecallItem(raw, {models, family: wantedFamily})
      if (!match || seen.has(match.id)) continue
      const row = rowById.get(match.id)
      if (row?.experiment) continue
      seen.add(match.id)
      const rowProject = row?.project ?? ''
      const sameProject = Boolean(currentProject && rowProject && currentProject === rowProject)
      entries.push({match, sameProject, project: rowProject})
    }
  }
  const matches = entries.map(entry => entry.match)
  const strongAdopted = entries.filter(entry => entry.match.verdict === 'adopted'
    && entry.match.score + EPSILON >= STRONG_SCORE)
  const strongRejected = entries.filter(entry => entry.match.verdict === 'rejected'
    && entry.match.score + EPSILON >= STRONG_SCORE)
  const rejectedSelections = strongRejected
    .map(entry => entry.match.selection)
    .filter(Boolean)
  const sameProjectAdopted = strongAdopted.filter(entry => entry.sameProject && entry.match.selection)
  const crossProjectAdopted = strongAdopted.filter(crossProjectReusable)
  const adopted = [...sameProjectAdopted, ...crossProjectAdopted]
  const hints = strongAdopted
    .filter(entry => entry.sameProject)
    .filter(entry => !entry.match.selection
      || !rejectedSelections.some(rejected => sameSelection(rejected, entry.match.selection)))
    .flatMap(entry => entry.match.hints)
  return {
    project: currentProject,
    family: wantedFamily,
    entries,
    matches,
    adopted,
    sameProjectAdopted,
    crossProjectAdopted,
    rejectedSelections,
    hintCandidates: [...new Set(hints)],
    hasCrossProjectAdopted: strongAdopted.some(entry => !entry.sameProject),
  }
}

export function galleryBlocksSelection(context, selection) {
  if (!isRecord(selection) || !Array.isArray(context?.rejectedSelections)) return false
  return context.rejectedSelections.some(rejected => sameSelection(rejected, selection))
}

export function chooseGallerySelection(context) {
  let blocked = false
  for (const entry of context?.adopted ?? []) {
    const selection = entry?.match?.selection
    if (!selection) continue
    if (galleryBlocksSelection(context, selection)) {
      blocked = true
      continue
    }
    return {selection: structuredClone(selection), blocked}
  }
  return {selection: null, blocked}
}

export function chooseGalleryHints({
  hints,
  prompt,
  negative = '',
  constraints = null,
} = {}) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16000 || CONTROL.test(prompt)) return []
  const limits = constraints ?? analyzePromptConstraints(prompt)
  if (limits.noTriggers || limits.preservePrompt || limits.noLora || limits.blockAutoModel || limits.weightLocked) return []
  if (STYLE_REJECTION.test(prompt) || STYLE_REJECTION.test(`${prompt}\n${negative}`)) return []
  if (!Array.isArray(hints)) return []
  const selected = []
  for (const candidate of hints) {
    if (selected.length >= MAX_ADDED_HINTS) break
    if (typeof candidate !== 'string') continue
    const phrase = CANONICAL_HINTS.get(candidate.trim().toLowerCase())
    const rule = phrase ? HINT_BY_PHRASE.get(phrase) : null
    if (!rule || selected.includes(phrase)) continue
    const state = hintState(prompt, rule)
    if (state.positive || state.negated) continue
    if (negative) {
      const negativeState = hintState(negative, rule)
      if (negativeState.positive || negativeState.negated) continue
    }
    if (hintConflicts(prompt, rule, selected)) continue
    selected.push(phrase)
  }
  return selected
}

export function attachGalleryHints(prompt, hints) {
  if (typeof prompt !== 'string' || !prompt.trim()) return null
  if (!Array.isArray(hints) || !hints.length || hints.length > MAX_ADDED_HINTS) return null
  const safe = []
  for (const hint of hints) {
    const phrase = CANONICAL_HINTS.get(typeof hint === 'string' ? hint.trim().toLowerCase() : '')
    if (!phrase || safe.includes(phrase)) continue
    safe.push(phrase)
  }
  if (!safe.length || safe.length > MAX_ADDED_HINTS) return null
  const separator = /[\s,，;；]$/u.test(prompt) ? '' : ' '
  const effectivePrompt = `${prompt}${separator}${safe.join(', ')}`
  if (effectivePrompt.length > 16000 || CONTROL.test(effectivePrompt)) return null
  return {effectivePrompt, added: safe}
}

export function buildGalleryGuide({
  context,
  applied = false,
  avoided = false,
  added = [],
  reason = '',
} = {}) {
  if (!isRecord(context) || !Array.isArray(context.matches) || !context.matches.length) return null
  const matches = context.matches.slice(0, MAX_DISPLAY_MATCHES).map(match => structuredClone(match))
  const safeAdded = applied && Array.isArray(added)
    ? [...new Set(added.map(item => CANONICAL_HINTS.get(typeof item === 'string' ? item.trim().toLowerCase() : '')).filter(Boolean))].slice(0, MAX_ADDED_HINTS)
    : []
  const safeReason = cleanText(reason, 600)
  return {
    matches,
    applied: applied === true,
    avoided: avoided === true,
    added: safeAdded,
    reason: safeReason || '作品库检索到相关受控参考，未自动修改模型、权重或提示词。',
  }
}
