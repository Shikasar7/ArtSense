import {authorStyleLabels} from './author-style.mjs'
const EPSILON = 1e-9
const MIN_STRENGTH = -20
const MAX_STRENGTH = 20
const MAX_TRIGGERS = 1
const MAX_PROMPT_LENGTH = 16000
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/u
const TRIGGER_PATTERN = /^[\p{L}\p{N}](?:[\p{L}\p{N} ._-]{0,46}[\p{L}\p{N}])?$/u
const FILE_LIKE = /\.(?:safetensors|ckpt|pt|pth|bin|json|ya?ml|txt|log|db|sqlite|png|jpe?g|webp|gif|mp4|mov)(?:$|[?#\s])/iu
const MULTI_TAG = /[,\uFF0C\u3001/|;&+]/u
const INSTRUCTION_LIKE = /(?:\b(?:ignore|disregard|override|system|developer|assistant|prompt|instruction|execute|command|tool|password|secret|token|bearer|curl|wget)\b|忽略|无视|覆盖|系统提示|开发者|助手|提示词|指令|执行命令|调用工具|密码|密钥)/iu
const EDIT_COMMAND = /(?:去掉|去除|删除|移除|替换|改成|变成|编辑|修改|调整|重绘|修复|放大|生成|添加|增加|减少|提高|降低|消除|擦除|换上|脱掉|(?:^|[^a-z0-9])(?:remove|erase|delete|replace|change|edit|modify|adjust|transform|turn|make|add|apply|inpaint|outpaint|repair|fix|upscale|enhance|generate|create)(?=$|[^a-z0-9]))/iu
const SENSITIVE_TRIGGER = /(?:nsfw|r-?18|18\+|xxx|ecchi|bdsm|bondage|fetish|erotic|porn(?:ography|ographic)?|hentai|lewd|nud(?:e|ity)|naked(?:ness)?|topless|bottomless|lingerie|underwear|bikini|transparent[_ -]?clothes?|see[_ -]?through|xray|private[_ -]?body|sensitive[_ -]?body|私密|私房|成人(?:向|内容|专用|模式|写真)?|色情|情色|裸露|裸体|裸照|全裸|半裸|露点|情趣|性爱|性暗示|内衣|透明衣|透明服|脱衣|去衣|换脸|deepfake|celebrity)/iu
const SUBJECT_FEATURE = /(?:人像|人物|肖像|写真|女性|男性|少女|少年|女孩|男孩|女人|男人|模特|脸|面部|五官|眼睛|眼瞳|头发|发型|皮肤|肤色|身材|体型|胸部|腰部|臀部|腿部|手臂|手部|年龄|成年|年轻|老年|身份|角色|服装|服饰|衣服|裙|上衣|外套|鞋|帽|配饰|(?:^|[^a-z0-9])(?:portrait|person|people|woman|women|man|men|girl|boy|female|male|model|face|facial|eyes?|hair|hairstyle|skin|body|figure|subject|age|young|old|adult|child|teen|dress|outfit|clothes|clothing|shirt|skirt|hat|shoes?|jewelry|accessory)(?=$|[^a-z0-9]))/iu
const NEGATION_PREFIX = /(?:(?:不要|不用|不加|不添加|不追加|不使用|不启用|禁用|关闭|排除|避免|去掉|拒绝|排斥|无|没有|别用|别加)|(?<![a-z0-9])(?:without|no|not|avoid|exclude|disable|skip|do\s+not|don['’]t)(?![a-z0-9]))[^,，。;；!?！？\n]{0,18}$/iu
const NEGATED_TRIGGER = /(?:(?<![a-z0-9])(?:no|not|without|avoid|exclude|disable|skip|do\s+not|don['’]t)(?![a-z0-9])|(?:不要|不用|不加|不添加|不追加|不使用|不启用|禁用|关闭|排除|避免|去掉|拒绝|排斥|没有|别用|别加))/iu
const SPECIAL_ROLE = /加速|控制|编辑|一致|滑块|滑杆|专用|待测|视频|放大|修复|身份|人体|身体|换脸|技术|结构|姿态|参考|重绘/i
const SPECIAL_LORA = /(?:transparent[_ -]?clothes?|see[_ -]?through|xray|nsfw|nude|nudity|naked|porn|hentai|lingerie|underwear|bikini|内衣|透明衣|透明服|裸露|色情|body[_ -]?(?:edit|mod|morph|shape|slider|swap|change|fix|adjust|control|type)|(?:edit|mod|morph|shape|slider|swap|change)[_ -]?body|sensitive[_ -]?body|(?:breasts?|busts?|boobs?|hips?|waists?|thighs?|butts?|muscles?|weights?|slim|fat)(?=$|[^a-z])|身体|身材|体型|胸部|腰部|臀部|大腿|瘦身|增重|身份|角色一致|角色锁定|人脸|换脸|identity|face[_ -]?id|face[_ -]?swap|character[_ -]?(?:lock|consistency|reference)|person[_ -]?id|controlnet|depth[_ -]?control|canny|openpose|pose[_ -]?control|multi[_ -]?angle|inpaint|outpaint|mask|segment|结构控制|深度控制|姿态|参考图|多视角|局部重绘|(?:^|[_\s.-])edit(?:[_\s.-]|$))/i
const TECHNICAL_LORA = /(?:加速|accelerat|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|4[._ -]?step|four[._ -]?step|speed[._ -]?lora|distill|滑杆|滑块|slider|参数控制|结构控制|controlnet|control|depth|canny|openpose|line[._ -]?art|scribble|segmentation|normal[._ -]?map|pose|姿态|骨架|参考图|multi[._ -]?angle|多视角|局部重绘|inpaint|outpaint|mask|遮罩|upscale|放大|高清|超分|seedvr|视频|video|修复|技术组件|技术卡|降噪|采样控制)/iu
const ACCELERATOR_ROLE = /加速|accelerator/i
const ACCELERATOR_NAME = /(^|[^a-z0-9])(accelerat(?:or|ed|ion)|4step|four[-_ ]?step|4[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora)(?=$|[^a-z0-9])|加速/i
const LABEL_HINTS = Object.freeze([
  ['胶片', /胶片|电影感|电影氛围|电影|银幕|叙事感|故事感|\bfilm\b|\bcinematic\b|\bmovie\b|35mm|\banalog\b/iu],
  ['写实', /写实|真实|照片|实拍|photoreal(?:istic)?|\brealistic\b|\brealism\b|\bphoto\b/iu],
  ['人物', /人像|肖像|写真|人物|成年模特|模特|头像|半身像|\bportrait\b|\bheadshot\b|\bselfie\b|\bmodel\b|\bperson\b|\bface\b/iu],
  ['服饰', /服饰|服装|时装|穿搭|时尚|造型|走秀|\bfashion\b|\boutfit\b|\bcouture\b|\brunway\b|\beditorial\b|\bgarment\b|\bdress\b|\bstyling\b/iu],
  ['动漫', /动漫|二次元|漫画|插画|\banime\b|\bmanga\b|\bchibi\b|illustration/iu],
  ['风景', /风景|风光|山水|自然景观|海景|森林|雪山|草原|沙漠|日出|日落|\blandscape\b|\bscenery\b|\bmountain\b|\bforest\b|\bbeach\b|\bsunset\b/iu],
  ['静物', /静物|产品摄影|商品图|美食|食物|still[\s-]?life|\bproduct\b|\bfood\b/iu],
])
const STYLE_CATEGORIES = Object.freeze([
  ['anime', /动漫|二次元|漫画|插画|anime|manga|chibi|illustration/iu],
  ['film', /胶片|电影|银幕|film|cinematic|movie|35mm|analog/iu],
  ['realistic', /写实|真实|照片|实拍|photoreal|realistic|photo/iu],
  ['fashion', /时尚|服饰|服装|穿搭|fashion|outfit|couture|runway|editorial/iu],
  ['painting', /油画|水彩|手绘|素描|painting|watercolor|sketch|drawing/iu],
  ['light', /柔光|自然光|暖光|冷光|逆光|光线|soft[\s._-]?light|lighting|light/iu],
  ['texture', /颗粒|纹理|质感|grain|texture/iu],
  ['color', /色调|色彩|color|tone|palette/iu],
  ['camera', /镜头|景深|虚化|散景|lens|bokeh|depth[\s._-]?of[\s._-]?field/iu],
])
const NO_LORA_PATTERNS = Object.freeze([
  /(?<!不)(?:仅|只)(?:使用|保留|要|需|选|用)?(?:底模|基础模型)|(?<!不)(?:仅|只)?底模即可/iu,
  /(?:保持|维持)(?:当前|原有|默认|原样)(?:模型|选择|设置|搭配)|不要(?:改|更改|改变|修改|换)(?:模型|选择|执行图)|不要换模型/iu,
  /(?:不要|不用|不加|不使用|不启用|禁用|关闭|排除|避免|去掉|拒绝|排斥|不需要|不想(?:要)?|别用|别加|无需|不添加|不采用)\s*(?:(?:任何|所有|额外|普通|新的|其他|多余|无关|专用|一般|基础|的)\s*)*(?:使用|添加|加入|启用|保留|采用|加|用|要|选|套用)?\s*(?:(?:任何|所有|额外|普通|新的|其他|多余|无关|专用|一般|基础|的)\s*)*(?:lora|适配器|adapter)/iu,
  /(?:^|[^a-z])(?:only\s+(?:the\s+)?base(?:\s+model)?|base\s+only|(?:no|without|avoid|exclude|disable|skip|do\s+not|don['’]t)\s+(?:(?:any|all|extra|additional|ordinary|regular|unrelated|special(?:ized)?|dedicated|other|use|add|enable|apply|include|choose)\s+)*(?:lora|adapter)s?|(?:do\s+not|don['’]t)\s+change\s+(?:the\s+)?model|keep\s+(?:the\s+)?default(?:\s+model)?)(?=$|[^a-z])/iu,
])
const NO_TRIGGER_PATTERNS = Object.freeze([
  /(?:不要|不用|不加|不添加|不追加|不使用|不启用|禁用|关闭|排除|避免|去掉|无需|不需要)\s*(?:任何|所有|额外|新的|其他)?\s*(?:的)?\s*(?:触发词|触发字|激活词)/iu,
  /(?:无|没有)\s*(?:任何|额外)?\s*(?:触发词|触发字|激活词)/iu,
  /(?:^|[^a-z])(?:no|without|avoid|exclude|disable|skip|do\s+not|don['’]t)\s+(?:(?:any|all|extra|additional|new|other|use|add|append|enable|apply|include)\s+)*trigger\s*words?(?=$|[^a-z])/iu,
])
const PRESERVE_PROMPT_PATTERNS = Object.freeze([
  /原词直出|按原话|保持(?:我的|用户|原始|原有)?(?:提示词|描述|原文)|(?:不要|不用|禁止)(?:改|改写|修改|扩写|润色)(?:提示词|我的描述|原文)/iu,
  /(?:^|[^a-z])(?:keep|preserve|use)\s+(?:the\s+)?(?:original\s+)?prompt|verbatim|(?:do\s+not|don['’]t|never)\s+(?:rewrite|change|modify|expand|append|polish)\s+(?:the\s+)?prompt(?=$|[^a-z])/iu,
])
const WEIGHT_PATTERN = /(?:权重|强度)|(?:^|[^a-z])(?:strength|weight)(?=$|[^a-z])/iu

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const normalizeText = value => typeof value === 'string' ? value.trim().normalize('NFC') : ''
const normalizeLower = value => normalizeText(value).toLowerCase()
const normalizeZero = value => Object.is(value, -0) ? 0 : value

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? normalizeZero(value) : null
}

function roundSix(value) {
  return normalizeZero(Number(value.toFixed(6)))
}

function formatNumber(value) {
  return String(roundSix(value))
}

function sameNumber(left, right) {
  return Math.abs(left - right) <= EPSILON
}

function normalizePrompt(value) {
  return typeof value === 'string'
    ? value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
    : ''
}

function hasCjk(value) {
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(value)
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function termOccurrences(prompt, term) {
  const source = normalizePrompt(prompt)
  const wanted = normalizePrompt(term)
  if (!source || !wanted) return []
  if (hasCjk(wanted)) {
    const matches = []
    let from = 0
    for (;;) {
      const index = source.indexOf(wanted, from)
      if (index < 0) break
      matches.push({ index, text: wanted })
      from = index + Math.max(1, wanted.length)
    }
    return matches
  }
  const pattern = new RegExp(`(?:^|[^a-z0-9])(${escapeRegExp(wanted)})(?=$|[^a-z0-9])`, 'giu')
  const matches = []
  let match
  while ((match = pattern.exec(source)) !== null) {
    matches.push({ index: match.index + match[0].length - match[1].length, text: match[1] })
    if (pattern.lastIndex === match.index) pattern.lastIndex += 1
  }
  return matches
}

function negatedAt(source, index) {
  const prefix = source.slice(Math.max(0, index - 36), index).trimEnd()
  return NEGATION_PREFIX.test(prefix)
}

function termState(prompt, term) {
  const source = normalizePrompt(prompt)
  const matches = termOccurrences(source, term)
  let positive = false
  let negated = false
  for (const match of matches) {
    if (negatedAt(source, match.index)) negated = true
    else positive = true
  }
  return { positive, negated, matched: positive && !negated }
}

function promptHasTerm(prompt, term) {
  return termState(prompt, term).matched
}

function promptLabelState(prompt) {
  const positive = new Set()
  const negated = new Set()
  const source = normalizePrompt(prompt)
  for (const [label, basePattern] of LABEL_HINTS) {
    const flags = basePattern.flags.includes('g') ? basePattern.flags : `${basePattern.flags}g`
    const pattern = new RegExp(basePattern.source, flags)
    let match
    let sawPositive = false
    let sawNegated = false
    while ((match = pattern.exec(source)) !== null) {
      const state = termState(source, match[0])
      if (state.positive) sawPositive = true
      if (state.negated) sawNegated = true
      if (pattern.lastIndex === match.index) pattern.lastIndex += 1
    }
    if (sawPositive && !sawNegated) positive.add(label)
    else if (sawNegated) negated.add(label)
  }
  return { positive, negated }
}

function cleanTrigger(value) {
  if (typeof value !== 'string') return ''
  const text = value.normalize('NFC').replace(/\s+/gu, ' ').trim()
  if (!text || text.length > 48 || CONTROL.test(text) || INVISIBLE.test(text)) return ''
  if (!TRIGGER_PATTERN.test(text) || FILE_LIKE.test(text)) return ''
  if (INSTRUCTION_LIKE.test(text) || /(?:https?:|www\.|[\\/<>"'`=,;:()[\]{}])/iu.test(text)) return ''
  if (/(?:^|[._ -])(?:none|null|undefined|n\/a)(?:$|[._ -])/iu.test(text)) return ''
  const compact = text.replace(/[._ -]/g, '')
  if (hasCjk(text) ? [...compact].length < 2 : compact.length < 3) return ''
  if (/\.\./.test(text) || /(?:^|[._ -])\.(?:$|[._ -])/.test(text)) return ''
  return text
}

function styleCategory(value) {
  const text = typeof value === 'string' ? value : ''
  if (!text) return ''
  for (const [category, pattern] of STYLE_CATEGORIES) {
    if (pattern.test(text)) return category
  }
  return 'marker'
}

function cleanStyleTrigger(value) {
  const text = cleanTrigger(value)
  if (!text || text.length > 40) return ''
  if (MULTI_TAG.test(text) || SENSITIVE_TRIGGER.test(text) || EDIT_COMMAND.test(text)
    || SUBJECT_FEATURE.test(text) || NEGATED_TRIGGER.test(text)) return ''
  if (text.split(/\s+/u).length > 3) return ''
  return text
}

export function safeTriggerWords(value, limit = 8) {
  if (!Array.isArray(value)) return []
  const output = []
  const seen = new Set()
  for (const item of value) {
    if (output.length >= limit) break
    const trigger = cleanTrigger(item)
    const key = trigger.toLowerCase()
    if (!trigger || seen.has(key)) continue
    seen.add(key)
    output.push(trigger)
  }
  return output
}

export function safeStyleTriggerWords(value, limit = 8) {
  if (!Array.isArray(value)) return []
  const output = []
  const seen = new Set()
  for (const item of value) {
    if (output.length >= limit) break
    const trigger = cleanStyleTrigger(item)
    const key = trigger.toLowerCase()
    if (!trigger || seen.has(key)) continue
    seen.add(key)
    output.push(trigger)
  }
  return output
}

export function analyzePromptConstraints(prompt) {
  const text = typeof prompt === 'string' ? prompt.normalize('NFKC') : ''
  const noLora = NO_LORA_PATTERNS.some(pattern => pattern.test(text))
  const noTriggers = NO_TRIGGER_PATTERNS.some(pattern => pattern.test(text))
  const preservePrompt = PRESERVE_PROMPT_PATTERNS.some(pattern => pattern.test(text))
  const weightLocked = preservePrompt || WEIGHT_PATTERN.test(text)
  return {
    noLora,
    noTriggers: noTriggers || preservePrompt,
    preservePrompt,
    weightLocked,
    blockAutoModel: noLora,
  }
}

function acceleratorModel(model) {
  const role = typeof model?.knowledge?.role === 'string' ? model.knowledge.role : ''
  const tags = Array.isArray(model?.tags) ? model.tags : []
  const triggerWords = Array.isArray(model?.triggerWords) ? model.triggerWords : []
  if (ACCELERATOR_ROLE.test(role)
    || tags.some(tag => typeof tag === 'string' && /加速组件|accelerator/i.test(tag))
    || triggerWords.some(trigger => typeof trigger === 'string' && ACCELERATOR_NAME.test(trigger))) {
    return true
  }
  const name = typeof model?.name === 'string'
    ? model.name.replace(/\\/g, '/').split('/').pop().toLowerCase()
    : ''
  return ACCELERATOR_NAME.test(name)
}

function specialLora(model) {
  if (model?.kind !== 'lora') return false
  const role = typeof model.knowledge?.role === 'string' ? model.knowledge.role : ''
  const tags = Array.isArray(model.tags) ? model.tags.filter(tag => typeof tag === 'string') : []
  const triggers = Array.isArray(model.knowledge?.triggers)
    ? model.knowledge.triggers.filter(tag => typeof tag === 'string')
    : []
  const declaredTriggers = Array.isArray(model.triggerWords)
    ? model.triggerWords.filter(tag => typeof tag === 'string')
    : []
  const name = typeof model.name === 'string'
    ? model.name.replace(/\\/g, '/').split('/').pop()
    : ''
  const text = [name, role, ...declaredTriggers, ...triggers, ...tags].join(' ')
  return SPECIAL_ROLE.test(role) || SPECIAL_LORA.test(text) || TECHNICAL_LORA.test(text)
}

export function isOrdinaryLora(model) {
  return isRecord(model) && model.kind === 'lora' && !acceleratorModel(model) && !specialLora(model)
}

function exactAuthorCard(model) {
  if (!isRecord(model) || model.available !== true || !isRecord(model.authorCard)) return null
  const card = model.authorCard
  if (card.match !== 'exact') return null
  if (typeof card.evidence !== 'string' || !card.evidence.trim()) return null
  const source = typeof card.source === 'string' ? card.source.trim() : ''
  if (!/^https:\/\/[^\s]+$/iu.test(source) || CONTROL.test(source)) return null
  return card
}

function knowledgeSources(knowledge) {
  return Array.isArray(knowledge?.source)
    ? knowledge.source.filter(item => typeof item === 'string' && item.trim())
    : []
}

function confirmedKnowledge(model) {
  const knowledge = isRecord(model?.knowledge) ? model.knowledge : null
  if (!knowledge) return null
  const confidence = normalizeLower(knowledge.confidence)
  if (!confidence) return null
  if (/(?:低|low|未知|unknown|未确认|unverified|推断|猜测|inferred|guess|speculative|provisional|tentative|待测)/iu.test(confidence)) {
    return null
  }
  if (!/(?:高|中|high|medium|moderate|verified|confirmed|已核验|本地确认|元数据|metadata)/iu.test(confidence)) {
    return null
  }
  if (!knowledgeSources(knowledge).length) return null
  return knowledge
}

function highConfidenceKnowledge(model) {
  const knowledge = confirmedKnowledge(model)
  if (!knowledge) return null
  const confidence = normalizeLower(knowledge.confidence)
  return /(?:高|high|verified|confirmed|已核验|本地确认)/iu.test(confidence) ? knowledge : null
}

function localKnowledgeBounds(knowledge) {
  if (!isRecord(knowledge)) return { min: null, max: null }
  const min = finiteNumber(knowledge.min)
  const max = finiteNumber(knowledge.max)
  if (min !== null && max !== null && min > max) return null
  if (min !== null && min < MIN_STRENGTH) return null
  if (max !== null && max > MAX_STRENGTH) return null
  return { min, max }
}

export function exactAuthorWeight(model) {
  const card = exactAuthorCard(model)
  if (!card || model.kind !== 'lora' || !isOrdinaryLora(model)) return null
  const min = finiteNumber(card.min)
  const max = finiteNumber(card.max)
  if (min === null || max === null || !sameNumber(min, max)) return null
  if (min < MIN_STRENGTH || min > MAX_STRENGTH) return null
  const bounds = localKnowledgeBounds(model.knowledge)
  if (!bounds) return null
  if (bounds.min !== null && min < bounds.min - EPSILON) return null
  if (bounds.max !== null && min > bounds.max + EPSILON) return null
  return normalizeZero(min)
}

function authorWeightRange(model) {
  const card = exactAuthorCard(model)
  if (!card || model.kind !== 'lora' || !isOrdinaryLora(model)) return null
  const rawMin = finiteNumber(card.min)
  const rawMax = finiteNumber(card.max)
  if (rawMin === null || rawMax === null || rawMin > rawMax) return null
  if (rawMin < MIN_STRENGTH || rawMax > MAX_STRENGTH) return null
  const bounds = localKnowledgeBounds(model.knowledge)
  if (!bounds) return null
  const min = bounds.min === null ? rawMin : Math.max(rawMin, bounds.min)
  const max = bounds.max === null ? rawMax : Math.min(rawMax, bounds.max)
  if (min > max + EPSILON) return null
  const normalizedMin = roundSix(min)
  const normalizedMax = roundSix(max)
  const scalar = sameNumber(normalizedMin, normalizedMax)
  return {
    min: normalizedMin,
    max: normalizedMax,
    scalar,
    inferred: !scalar,
    midpoint: scalar ? normalizedMin : roundSix((normalizedMin + normalizedMax) / 2),
    source: 'exact-author',
  }
}

export function adjustAuthorStrength(model, currentStrength) {
  const current = finiteNumber(currentStrength)
  if (current === null || current < MIN_STRENGTH || current > MAX_STRENGTH) return null
  const range = authorWeightRange(model)
  if (!range) return null
  if (!range.scalar && (range.min < 0 || range.max <= 0)) return null
  const target = range.scalar
    ? range.min
    : roundSix(Math.min(range.max, Math.max(range.min, current)))
  if (target < MIN_STRENGTH || target > MAX_STRENGTH) return null
  if (!range.scalar && target <= 0) return null
  if (range.scalar && target === 0) return null
  const changed = !sameNumber(current, target)
  const rangeText = range.scalar
    ? `明确标量权重 ${formatNumber(range.min)}`
    : `明确正数建议区间 ${formatNumber(range.min)}–${formatNumber(range.max)}`
  const reason = range.scalar
    ? `精确作者条目给出${rangeText}，${changed ? `将默认权重 ${formatNumber(current)} 调整为 ${formatNumber(target)}` : `默认权重 ${formatNumber(current)} 与作者值一致，已保留`}。`
    : changed
      ? `精确作者条目给出${rangeText}，未发现本项目或共享经验，将默认权重 ${formatNumber(current)} 夹入区间为 ${formatNumber(target)}。`
      : `默认权重 ${formatNumber(current)} 位于精确作者条目${rangeText}内，已保留该值。`
  return {
    strength: target,
    changed,
    inferred: range.inferred,
    range: { min: range.min, max: range.max },
    source: range.source,
    reason,
  }
}

function authorCandidateScore(model, prompt, labelInfo) {
  const card = exactAuthorCard(model)
  if (!card) return { score: 0, triggerHits: [], labelHits: [], negatedHit: false }
  const knowledge = confirmedKnowledge(model)
  let score = 0
  let negatedHit = false
  const triggerHits = []
  const labelHits = []

  for (const trigger of safeTriggerWords(card.triggers, 8)) {
    const state = termState(prompt, trigger)
    if (state.negated) negatedHit = true
    if (state.matched) {
      score += 40
      triggerHits.push(trigger)
    }
  }
  if (knowledge) {
    for (const trigger of safeTriggerWords(knowledge.triggers, 8)) {
      const state = termState(prompt, trigger)
      if (state.negated) negatedHit = true
      if (state.matched) {
        score += 20
        triggerHits.push(trigger)
      }
    }
    for (const label of safeTriggerWords(knowledge.labels, 16)) {
      let positive = false
      let negated = false
      if (LABEL_HINTS.some(([name]) => name === label)) {
        positive = labelInfo.positive.has(label)
        negated = labelInfo.negated.has(label)
      } else {
        const state = termState(prompt, label)
        positive = state.matched
        negated = state.negated
      }
      if (positive) {
        score += 25
        labelHits.push(label)
      } else if (negated) {
        negatedHit = true
      }
    }
  }
  if (model.kind === 'lora') {
    for (const label of authorStyleLabels(card)) {
      if (labelInfo.negated.has(label)) negatedHit = true
      else if (labelInfo.positive.has(label) && !labelHits.includes(label)) {
        score += 25
        labelHits.push(label)
      }
    }
  }
  const matched = !negatedHit && (triggerHits.length > 0 || labelHits.length > 0)
  return {
    score: matched ? score : 0,
    triggerHits: [...new Set(triggerHits)],
    labelHits: [...new Set(labelHits)],
    negatedHit,
  }
}

function uniqueTop(rows) {
  if (!rows.length) return null
  rows.sort((left, right) => right.score - left.score || (left.model.id < right.model.id ? -1 : left.model.id > right.model.id ? 1 : 0))
  if (rows.length > 1 && rows[0].score === rows[1].score) return null
  return rows[0]
}

function uniqueModelList(models) {
  const counts = new Map()
  for (const model of models) {
    if (!isRecord(model) || typeof model.id !== 'string' || !model.id) continue
    counts.set(model.id, (counts.get(model.id) ?? 0) + 1)
  }
  return models.filter(model => isRecord(model) && typeof model.id === 'string' && counts.get(model.id) === 1)
}

export function chooseExactAuthorSelection({
  prompt,
  models,
  family,
  fallbackBaseId,
  forbidLora = false,
} = {}) {
  if (typeof prompt !== 'string' || !prompt.trim() || !Array.isArray(models)) return null
  const uniqueModels = uniqueModelList(models)
  const candidateFamily = typeof family === 'string' ? family.trim() : ''
  let fallbackBase = null
  if (typeof fallbackBaseId === 'string' && fallbackBaseId) {
    fallbackBase = uniqueModels.find(model => model.id === fallbackBaseId
      && model.kind === 'base' && model.available === true) ?? null
  }
  const resolvedFamily = candidateFamily || (fallbackBase?.family ?? '')
  if (!resolvedFamily) return null
  if (fallbackBase && fallbackBase.family !== resolvedFamily) fallbackBase = null

  const labelInfo = promptLabelState(prompt)
  const bases = uniqueModels
    .filter(model => model.available === true && model.kind === 'base'
      && model.family === resolvedFamily && exactAuthorCard(model))
    .map(model => ({ model, match: authorCandidateScore(model, prompt, labelInfo) }))
    .map(item => ({ ...item, score: item.match.score }))
    .filter(item => item.score > 0)
  const authorBase = uniqueTop(bases)
  const baseModel = authorBase?.model ?? fallbackBase
  if (!baseModel) return null
  const baseSource = authorBase ? 'exact-author' : 'workflow'

  if (forbidLora) {
    if (!authorBase) return null
    return {
      selection: { baseId: baseModel.id, loras: [] },
      reason: '精确作者条目匹配当前架构与题材，提示词限制 LoRA，仅采用同架构可用底模。',
      baseSource,
    }
  }

  const loras = uniqueModels
    .filter(model => model.available === true && model.kind === 'lora'
      && model.family === resolvedFamily && isOrdinaryLora(model) && exactAuthorCard(model))
    .map(model => {
      const range = authorWeightRange(model)
      if (!range) return null
      const strength = range.scalar ? range.min : range.midpoint
      if (!(strength > 0)) return null
      const match = authorCandidateScore(model, prompt, labelInfo)
      if (!match.score) return null
      return {
        model,
        strength,
        inferred: range.inferred,
        range: { min: range.min, max: range.max },
        match,
        score: match.score + (range.scalar ? 2 : 0),
      }
    })
    .filter(Boolean)
  const lora = uniqueTop(loras)

  if (!lora) {
    if (!authorBase) return null
    return {
      selection: { baseId: baseModel.id, loras: [] },
      reason: '精确作者条目匹配当前架构，但未找到唯一且具有确认区间的普通 LoRA，保留同架构底模。',
      baseSource,
    }
  }

  const baseText = authorBase
    ? '精确作者条目匹配当前底模'
    : '底模没有唯一精确作者匹配，沿用当前工作流已知可用底模'
  const signalText = lora.match.triggerHits.length
    ? `精确触发词「${lora.match.triggerHits[0]}」正向命中`
    : `受控风格标签与当前题材高相关（${lora.match.labelHits.slice(0, 3).join('、')}）`
  const weightText = lora.inferred
    ? `在明确可用区间 ${formatNumber(lora.range.min)}–${formatNumber(lora.range.max)} 内取中点 ${formatNumber(lora.strength)}（中点依据区间推算，非作者明示固定值）`
    : `采用作者明确标量权重 ${formatNumber(lora.strength)}`
  return {
    selection: {
      baseId: baseModel.id,
      loras: [{ id: lora.model.id, strength: lora.strength }],
    },
    reason: `${baseText}；${signalText}；${weightText}；仅使用同架构可用且来源已确认的普通 LoRA。`,
    baseSource,
  }
}

function selectedModels(models, selection) {
  if (!isRecord(selection) || typeof selection.baseId !== 'string' || !Array.isArray(selection.loras)) return []
  const unique = uniqueModelList(models)
  const byId = new Map(unique.map(model => [model.id, model]))
  const ids = [selection.baseId, ...selection.loras.map(item => isRecord(item) ? item.id : null)]
  if (ids.some(id => typeof id !== 'string' || !id)) return []
  const rows = ids.map(id => byId.get(id)).filter(Boolean)
  if (rows.length !== ids.length) return []
  const base = rows[0]
  if (!base || base.kind !== 'base' || base.available !== true) return []
  if (rows.slice(1).some(model => model.kind !== 'lora' || model.available !== true || model.family !== base.family)) return []
  return rows
}

export function planTriggerWords({
  prompt,
  models,
  selection,
  allowLocalKnowledge = false,
  allowExactAuthor = true,
} = {}) {
  const empty = {
    source: 'none',
    added: [],
    present: [],
    effectivePrompt: null,
    reason: '没有可安全追加的触发词，保留原提示词。',
  }
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_LENGTH
    || CONTROL.test(prompt) || !Array.isArray(models)) return empty
  const selected = selectedModels(models, selection)
  if (!selected.length) return empty
  const ordered = [
    ...selected.filter(model => model.kind === 'lora'),
    ...selected.filter(model => model.kind === 'base'),
  ]

  const localCandidates = []
  if (allowLocalKnowledge) {
    for (const model of ordered) {
      const knowledge = highConfidenceKnowledge(model)
      if (!knowledge) continue
      for (const trigger of safeStyleTriggerWords(knowledge.triggers, 8)) localCandidates.push(trigger)
    }
  }
  const authorCandidates = []
  if (allowExactAuthor) {
    for (const model of ordered) {
      const card = exactAuthorCard(model)
      if (!card) continue
      for (const trigger of safeStyleTriggerWords(card.triggers, 8)) authorCandidates.push(trigger)
    }
  }

  let source = 'none'
  let candidates = []
  if (localCandidates.length) {
    source = 'local-experience'
    candidates = localCandidates
  } else if (authorCandidates.length) {
    source = 'exact-author'
    candidates = authorCandidates
  }
  candidates = [...new Map(candidates.map(item => [item.toLowerCase(), item])).values()]
  if (!candidates.length) return empty

  const categories = new Set(candidates.map(styleCategory).filter(Boolean))
  if (categories.size > 1) {
    return {
      ...empty,
      source,
      reason: '候选触发词包含多个风格类别，存在歧义，未自动追加。',
    }
  }

  const present = []
  const addable = []
  for (const trigger of candidates) {
    const state = termState(prompt, trigger)
    if (state.matched) {
      if (!present.includes(trigger)) present.push(trigger)
      continue
    }
    if (state.negated) continue
    if (!addable.includes(trigger)) addable.push(trigger)
  }
  if (!addable.length) {
    return {
      source,
      added: [],
      present,
      effectivePrompt: null,
      reason: present.length
        ? '候选触发词已出现在原提示词中，未重复追加。'
        : '候选触发词被原提示词否定或不属于无歧义的单一风格标记词，未追加。',
    }
  }
  if (present.length) {
    return {
      source,
      added: [],
      present,
      effectivePrompt: null,
      reason: '候选触发词已出现在原提示词中，未重复追加其他触发词。',
    }
  }
  const added = [addable[0]]
  const separator = /[\s,，;；]$/u.test(prompt) ? '' : ' '
  const effectivePrompt = `${prompt}${separator}${added.join(', ')}`
  if (effectivePrompt.length > MAX_PROMPT_LENGTH) return empty
  return {
    source,
    added,
    present,
    effectivePrompt,
    reason: source === 'local-experience'
      ? '高置信度本地模型知识提供了单一且无歧义的风格触发词，已追加到原提示词末尾。'
      : '精确作者条目提供了单一且无歧义的风格触发词，已追加到原提示词末尾。',
  }
}

export function decisionTrace({
  workflow,
  workflowSource,
  workflowReason,
  selection,
  selectionSource,
  selectionReason,
  strength,
  strengthSource,
  strengthReason,
  triggers,
  constraints,
} = {}) {
  return {
    version: 1,
    precedence: ['explicit', 'local-experience', 'shared-technical', 'exact-author', 'default'],
    hardConstraints: {
      familyExact: true,
      availableOnly: true,
      protectedAccelerators: true,
      userLocked: constraints?.userLocked === true,
      ignoreMemory: constraints?.ignoreMemory === true,
      manualSelection: constraints?.manualSelection === true,
    },
    decisions: [
      {
        aspect: 'workflow',
        source: workflowSource || 'default',
        applied: typeof workflow === 'string' && !!workflow,
        reason: workflowReason || '沿用当前可用工作流。',
        value: typeof workflow === 'string' ? workflow : null,
      },
      {
        aspect: 'selection',
        source: selectionSource || 'default',
        applied: selection !== null && selection !== undefined,
        reason: selectionReason || '沿用工作流与模型服务的默认结果。',
        value: selection === null || selection === undefined ? null : structuredClone(selection),
      },
      {
        aspect: 'strength',
        source: strength === null || strength === undefined ? 'none' : strengthSource || 'default',
        applied: typeof strength === 'number' && Number.isFinite(strength),
        reason: strengthReason || '没有可应用的单 LoRA 强度，保留当前参数。',
        value: finiteNumber(strength),
      },
      {
        aspect: 'triggers',
        source: triggers?.source || 'none',
        applied: Array.isArray(triggers?.added) && triggers.added.length > 0,
        reason: triggers?.reason || '未追加触发词，保留原提示词。',
        value: {
          added: Array.isArray(triggers?.added) ? [...triggers.added].slice(0, MAX_TRIGGERS) : [],
          present: Array.isArray(triggers?.present) ? [...triggers.present].slice(0, 8) : [],
        },
      },
    ],
  }
}
