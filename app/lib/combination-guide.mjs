const EPSILON = 1e-9
const MIN_STRENGTH = -20
const MAX_STRENGTH = 20

const PROMPT_TOPICS = Object.freeze([
  ['anime', /动漫|二次元|漫画|插画|anime|manga|chibi|cel[\s-]?shad(?:ed|ing)?|illustration/giu],
  ['film', /胶片|电影感|电影氛围|电影|银幕|叙事感|故事感|\bfilm\b|\bcinematic\b|\bmovie\b|35mm|\banalog\b/giu],
  ['fashion', /服饰|服装|时装|穿搭|时尚|造型|走秀|\bfashion\b|\boutfit\b|\bcouture\b|\brunway\b|\beditorial\b|\bgarment\b|\bdress\b|\bcoat\b|\bstyling\b/giu],
  ['realistic', /写实|真实|照片|实拍|photoreal(?:istic)?|\brealistic\b|\brealism\b|\bphoto\b/giu],
  ['portrait', /人像|肖像|写真|人物|成年模特|模特|头像|半身像|\bportrait\b|\bheadshot\b|\bselfie\b|\bmodel\b|\bperson\b|\bface\b/giu],
])

const MODEL_TOPICS = Object.freeze([
  ['anime', /动漫|二次元|漫画|插画|anime|manga|chibi|cel[\s-]?shad(?:ed|ing)?|illustration/iu],
  ['film', /胶片|电影|影视|cinematic|\bfilm\b|\bmovie\b|35mm|\banalog\b/iu],
  ['fashion', /服饰|服装|时装|穿搭|时尚|造型|\bfashion\b|\boutfit\b|\bcouture\b|\brunway\b|\beditorial\b|\bgarment\b|\bdress\b|\bstyling\b/iu],
  ['realistic', /写实|真实|相片|实拍|photoreal(?:istic)?|\brealistic\b|\brealism\b|\bphotoquality\b|\breal\b/iu],
  ['portrait', /人物|人像|肖像|写真|portrait|headshot|\bperson\b|\bmodel\b/iu],
])

const TOPIC_LABELS = Object.freeze({
  anime: '动漫',
  film: '胶片',
  fashion: '服饰',
  realistic: '写实',
  portrait: '人物',
})

const CATEGORY_LABELS = Object.freeze({
  anime: '动漫',
  film: '胶片',
  fashion: '服饰',
  person: '写实人物',
  detail: '细节',
  'color-light': '色彩光线',
  style: '画风',
  generic: '通用',
})

const CATEGORY_WEIGHTS = Object.freeze({
  anime: 105,
  film: 125,
  fashion: 85,
  person: 80,
  detail: 55,
  'color-light': 55,
  style: 55,
  generic: 40,
})

const GLOBAL_EXCLUSION = Object.freeze([
  /(?<!不)仅(?:使用|保留|要|需)?底模|(?<!不)只(?:使用|保留|要|需)?底模|底模即可/iu,
  /(?:保持|维持)(?:当前|原有|默认|原样)(?:模型|选择|设置|搭配)|(?:^|[，,。.!！\s])(?:保持|维持)(?:当前|原有|默认|原样)(?=$|[，,。.!！\s])/iu,
  /不要改(?:模型|执行图)|不要换模型|无需(?:组合)?建议|不要(?:组合)?建议/iu,
  /(?:^|[^a-z])(?:only\s+(?:the\s+)?base(?:\s+model)?|base\s+only|no\s+(?:extra\s+|additional\s+)?(?:lora|adapter)s?|without\s+(?:any\s+|a\s+)?(?:lora|adapter)s?|disable\s+(?:all\s+)?(?:lora|adapter)s?|avoid\s+(?:all\s+)?(?:lora|adapter)s?|exclude\s+(?:all\s+)?(?:lora|adapter)s?|skip\s+(?:all\s+)?(?:lora|adapter)s?|do\s+not\s+(?:use|add|enable|apply)\s+(?:any\s+|extra\s+)?(?:lora|adapter)s?|don't\s+(?:use|add|enable|apply)\s+(?:any\s+|extra\s+)?(?:lora|adapter)s?|no\s+recommendations?|do\s+not\s+change\s+(?:the\s+)?model|keep\s+(?:the\s+)?default(?:\s+model)?)(?=$|[^a-z])/iu,
  /(?:不要|不用|不加|不使用|不启用|禁用|关闭|排除|避免|去掉|拒绝|排斥|不需要|不想(?:要)?|别用|别加|无|没有)\s*(?:任何|所有|额外|普通|新的)?\s*(?:使用|添加|加入|启用|保留|采用|加|用|要)?\s*(?:任何|所有|额外|普通|新的)?\s*(?:的)?\s*(?:lora|适配器|组合建议|模型建议|模型组合|模型搭配)/iu,
])

const NEGATION_PREFIX = /(?:不要|不加|不用|不使用|不启用|禁用|关闭|排除|避免|去掉|拒绝|排斥|不需要|不想(?:要)?|别用|别加|无|没有|非(?!常)|(?:^|\s)(?:no|not|without|avoid|exclude|disable|skip|negative)(?=\s|$))[^,.的;，。；!?！？\n]{0,18}$/iu

const FORBIDDEN_LORA = /(?:加速|accelerat|turbo|lightning|hyper\b|\blcm\b|\bdmd2?\b|\bpcm\b|\btcd\b|4[._ -]?step|four[._ -]?step|speed[._ -]?lora|distill|结构控制|结构|control\s*net|controlnet|\bcontrol\b|深度控制|\bdepth\b|canny|openpose|line[._ -]?art|scribble|segmentation|normal\s*map|\bpose\b|姿态|骨架|轮廓控制|人物身份|身份|角色一致|角色锁定|人物锁定|character\s+(?:identity|lora)|identity|face[._ -]?id|face[._ -]?swap|faceswap|换脸|instantid|ip[._ -]?adapter|ipadapter|一致性|consistency|reference\s+(?:image|sheet|photo)|参考图|multi[._ -]?angle|多视角|编辑|inpaint|outpaint|局部重绘|视频|\bvideo\b|放大|\bupscale\b|seedvr|修复|\bmask\b|遮罩)/iu

const SPECIAL_LORA = /(?:nsfw|r18|18\+|xxx|ecchi|bdsm|bondage|fetish|adult[\s._-]*(?:content|only|exclusive|special|nsfw|scene|clothes|outfit|model|lora)|成人(?:向|内容|专用|模式|写真|私密)?|色情|情色|裸露|裸体|裸照|全裸|半裸|露点|情趣|性爱|性暗示|erotic|porn(?:ography|ographic)?|hentai|lewd|nud(?:e|ity)|naked(?:ness)?|topless|bottomless|lingerie|underwear|undress(?:ing)?|disrob(?:e|ing)|unclothed|no[\s._-]?clothes|without[\s._-]?clothes|remove[\s._-]?(?:clothes|clothing|dress|outfit)|take[\s._-]*off[\s._-]?(?:clothes|clothing|dress|outfit)|(?:clothes|clothing|dress|outfit)[\s._-]?(?:off|removal|remove|free)|off[\s._-]?(?:clothes|clothing|dress|outfit)|(?:transparent|translucent|sheer|see[\s._-]?through|wet|torn|ripped|exposed)[\s._-]?(?:clothes|clothing|dress|outfit|shirt|top|pants|skirt)|透明[\s._-]*(?:clothes|clothing|dress|outfit|shirt|top|pants|skirt)|\bstrip(?:ping)?\b|脱衣|脱掉(?:衣服|服装|衣物)?|去衣|褪衣|剥衣|透明(?:衣服|服饰|服装|衣物|裙|内衣)|(?:衣服|服饰|服装|衣物).{0,6}透明|body[\s._-]*(?:mod|modify|modifier|modification|editor|edit|shape|shaper|sculpt|swap|adjust|adjustment|proportion|proportions|reshape|transform|change|type|slider)|(?:breast|boob|butt|hip|waist|thigh|legs?|muscle|abs|belly|weight|height|age)[\s._-]*(?:size|shape|increase|decrease|reduction|modifier|editor|edit|slider|swap|enhance(?:r)?|boost|longer|shorter|bigger|smaller|thicker|thinner|wider|narrower|higher|lower|taller)|weight[\s._-]*(?:loss|gain)|slim(?:ming)?[\s._-]*(?:body|waist|legs?)|bodybuilder|skin[\s._-]*(?:color|tone|edit|swap)|tattoo|piercing|pregnan(?:t|cy)|身体改动|身体修改|身体改造|体型修改|体型调整|身材修改|身材调整|身材改造|胸部(?:大小|调整|修改)?|胸型|臀(?:部|型)?(?:大小|调整|修改)?|腰围|大腿(?:粗细)?|腿型|肌肉(?:增强)?|增肌|瘦身|减肥|变高|增高|年龄(?:修改|调整)|肤色修改|换肤|纹身|穿孔|怀孕|(?:人物|角色)身份|身份(?:替换|锁定|一致)?|角色一致|角色锁定|人物锁定|换脸|人脸(?:替换|融合|锁定)|identity|face[\s._-]?(?:id|swap|lock|preserve)|faceswap|instant[\s._-]?id|photomaker|pulid|roop|reactor|ip[\s._-]?adapter|ipadapter|character[\s._-]*(?:identity|swap|lock)|person[\s._-]*(?:identity|lock)|likeness|celebrity|deepfake)/iu

const FORBIDDEN_BASE = /(?:视频|\bvideo\b|放大|\bupscale\b|修复|seedvr|图像编辑|image\s*edit|编辑或一致性|身份|identity|controlnet|结构控制)/iu

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const normalizeZero = value => Object.is(value, -0) ? 0 : value
const normalizeText = value => typeof value === 'string' ? value.trim().normalize('NFC') : ''
const normalizeLower = value => normalizeText(value).toLowerCase()

function loraConflicts(role, text) {
  return /角色/u.test(role) || FORBIDDEN_LORA.test(text) || SPECIAL_LORA.test(text)
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? normalizeZero(value) : null
}

function safeTextList(value, limit = 32) {
  if (!Array.isArray(value)) return []
  const output = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string' || /[\x00-\x1f\x7f]/.test(item)) continue
    const text = item.trim().normalize('NFC')
    if (!text || text.length > 160 || seen.has(text)) continue
    seen.add(text)
    output.push(text)
    if (output.length >= limit) break
  }
  return output
}

function safeSource(value) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return ''
  const text = value.trim().normalize('NFC')
  if (!text || text.length > 96 || /[\\/]|:\/\//.test(text) || /^[a-z]:/i.test(text)) return ''
  return text
}

function safeSources(value) {
  const output = []
  const seen = new Set()
  for (const item of Array.isArray(value) ? value : []) {
    const text = safeSource(item)
    if (!text || seen.has(text)) continue
    seen.add(text)
    output.push(text)
    if (output.length >= 8) break
  }
  return output
}

function confidenceOf(value) {
  const text = normalizeLower(value)
  if (!text) return null
  if (/(?:^|[^a-z])(?:low|very[- ]?low|weak|unknown|uncertain|unverified|inferred|inference|guess|speculative|provisional|tentative)(?:$|[^a-z])|低|较弱|未知|未识别|待测|推断|猜测|不确定|候选/iu.test(text)) {
    return null
  }
  if (/(?:^|[^a-z])(?:high|strong|verified|confirmed)(?:$|[^a-z])|高|已核验|本地确认|确认/iu.test(text)) {
    return { rank: 2, label: '高' }
  }
  if (/(?:^|[^a-z])(?:medium|mid|moderate|metadata)(?:$|[^a-z])|中|元数据/iu.test(text)) {
    return { rank: 1, label: '中' }
  }
  return null
}

function inferFamilyFromWorkflow(workflowId) {
  const text = normalizeLower(workflowId)
  if (!text) return null
  if (/^(?:k2|krea2?)(?:$|[^a-z0-9])|(?:^|[^a-z0-9])(?:k2|krea2?)(?:$|[^a-z0-9])/i.test(text)) return 'krea2'
  if (/^moss(?:$|[^a-z0-9])|(?:^|[^a-z0-9])moss(?:$|[^a-z0-9])/i.test(text)) return 'moss'
  if (/(?:^|[^a-z0-9])sdxl(?:$|[^a-z0-9])/i.test(text)) return 'sdxl'
  if (/(?:^|[^a-z0-9])sd15(?:$|[^a-z0-9])|(?:^|[^a-z0-9])sd1[._ -]?5(?:$|[^a-z0-9])/i.test(text)) return 'sd15'
  if (/(?:^|[^a-z0-9])flux(?:$|[^a-z0-9])/i.test(text)) return 'flux'
  return null
}

function familyOf(value) {
  const family = normalizeLower(value)
  if (!family || family === 'unknown' || !/^[a-z][a-z0-9._-]{0,63}$/.test(family)) return ''
  return family
}

function modelStem(name) {
  if (typeof name !== 'string') return ''
  const normalized = name.replace(/\\/g, '/')
  const last = normalized.slice(normalized.lastIndexOf('/') + 1)
  return last.replace(/\.[^.]+$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._-]+/g, ' ')
    .trim()
}

function topicSignals(record) {
  const texts = [record.role, ...record.labels, ...record.triggers, modelStem(record.name)]
    .filter(Boolean)
  const signals = new Set()
  for (const [topic, pattern] of MODEL_TOPICS) {
    if (texts.some(text => pattern.test(text))) signals.add(topic)
  }
  return signals
}

function primaryCategory(signals, role) {
  if (signals.has('anime')) return 'anime'
  if (signals.has('film')) return 'film'
  if (signals.has('fashion')) return 'fashion'
  if (signals.has('realistic') || signals.has('portrait')) return 'person'
  if (/色彩|光线|color|light/iu.test(role)) return 'color-light'
  if (/细节|detail/iu.test(role)) return 'detail'
  if (/画风|风格|style/iu.test(role)) return 'style'
  return 'generic'
}

function desiredCategories(desired) {
  const categories = new Set()
  for (const topic of desired) {
    if (topic === 'realistic' || topic === 'portrait') categories.add('person')
    else categories.add(topic)
  }
  return categories
}

function categoryMatches(signals, desired, categories) {
  const matched = new Set()
  for (const category of categories) {
    if (category === 'person') {
      if (signals.has('realistic') || signals.has('portrait')) matched.add('person')
    } else if (signals.has(category)) {
      matched.add(category)
    }
  }
  if (!matched.size) {
    for (const topic of desired) {
      if (topic === 'realistic' || topic === 'portrait') {
        if (signals.has('realistic') || signals.has('portrait')) matched.add('person')
      } else if (signals.has(topic)) {
        matched.add(topic)
      }
    }
  }
  return matched
}

function isNegatedBefore(text, index) {
  const before = text.slice(Math.max(0, index - 36), index)
  const clause = before.split(/[,.!?;，。！？；\n]/u).pop() || ''
  return NEGATION_PREFIX.test(clause)
}

function analyzePrompt(prompt) {
  const text = prompt.normalize('NFKC').toLowerCase()
  if (GLOBAL_EXCLUSION.some(pattern => pattern.test(text))) {
    return { blocked: true, desired: [], excluded: new Set(), maxLoras: 2 }
  }
  const stated = new Set()
  const excluded = new Set()
  for (const [topic, pattern] of PROMPT_TOPICS) {
    pattern.lastIndex = 0
    let found = false
    let positive = false
    let negated = false
    let match
    while ((match = pattern.exec(text)) !== null) {
      found = true
      if (isNegatedBefore(text, match.index)) negated = true
      else positive = true
      if (pattern.lastIndex === match.index) pattern.lastIndex += 1
    }
    if (found && positive) stated.add(topic)
    if (found && negated) excluded.add(topic)
  }
  const desired = [...stated].filter(topic => !excluded.has(topic))
  const maxLoras = /(?:只(?:用|加|要|保留|使用)|最多|仅(?:用|加|要|保留|使用))\s*(?:一|1)\s*个?\s*(?:普通)?\s*(?:lora|适配器)|(?:^|[^a-z])(?:single|one|only\s+(?:one|1)|max(?:imum)?\s*(?:of\s*)?1)\s+(?:ordinary\s+)?lora(?=$|[^a-z])/iu.test(text)
    ? 1
    : 2
  return { blocked: false, desired, excluded, maxLoras }
}

function readSelection(selection, models) {
  const empty = {
    base: null,
    loras: [],
    family: null,
    ids: new Set(),
    categories: new Set(),
  }
  if (selection === undefined || selection === null) return empty
  if (!isRecord(selection)) return null
  if (selection.baseId !== undefined && selection.baseId !== null && typeof selection.baseId !== 'string') return null
  if (selection.loras !== undefined && selection.loras !== null && !Array.isArray(selection.loras)) return null

  const idCounts = new Map()
  for (const model of models) {
    if (!isRecord(model) || typeof model.id !== 'string' || !model.id.trim()) continue
    const id = model.id.trim()
    idCounts.set(id, (idCounts.get(id) ?? 0) + 1)
  }
  const byId = new Map()
  for (const model of models) {
    if (!isRecord(model) || typeof model.id !== 'string' || !model.id.trim()) continue
    const id = model.id.trim()
    if (idCounts.get(id) !== 1 || model.available !== true) continue
    if (model.kind !== 'base' && model.kind !== 'lora') continue
    const family = familyOf(model.family)
    if (!family) continue
    byId.set(id, {
      id,
      kind: model.kind,
      family,
      name: typeof model.name === 'string' ? model.name : '',
      tags: Array.isArray(model.tags) ? model.tags.filter(tag => typeof tag === 'string') : [],
      knowledge: isRecord(model.knowledge) ? model.knowledge : null,
    })
  }

  const baseId = typeof selection.baseId === 'string' ? selection.baseId.trim() : ''
  let base = null
  if (baseId) {
    base = byId.get(baseId) || null
    if (!base || base.kind !== 'base') return null
  }

  const loras = []
  for (const item of Array.isArray(selection.loras) ? selection.loras : []) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) return null
    const record = byId.get(item.id.trim())
    if (!record || record.kind !== 'lora') return null
    loras.push(record)
  }

  const families = new Set([
    ...(base ? [base.family] : []),
    ...loras.map(record => record.family),
  ])
  if (families.size > 1) return null
  const family = families.size === 1 ? [...families][0] : null
  const categories = new Set()
  for (const record of loras) {
    const role = normalizeText(record.knowledge?.role)
    const labels = safeTextList(record.knowledge?.labels)
    const triggers = safeTextList(record.knowledge?.triggers)
    const fullSignals = topicSignals({ role, labels, triggers, name: record.name })
    const controlled = topicSignals({ role, labels, triggers, name: '' })
    const signals = controlled.size ? controlled : fullSignals
    const safetyText = [role, ...labels, ...triggers, modelStem(record.name), ...record.tags].join(' ')
    if (loraConflicts(role, safetyText)) continue
    categories.add(primaryCategory(signals, role))
  }
  return {
    base,
    loras,
    family,
    ids: new Set(loras.map(record => record.id)),
    categories,
  }
}

function normalizeModels(models) {
  const idCounts = new Map()
  for (const model of models) {
    if (!isRecord(model) || typeof model.id !== 'string' || !model.id.trim()) continue
    const id = model.id.trim()
    idCounts.set(id, (idCounts.get(id) ?? 0) + 1)
  }
  const output = []
  for (const model of models) {
    if (!isRecord(model) || typeof model.id !== 'string' || !model.id.trim()) continue
    const id = model.id.trim()
    if (idCounts.get(id) !== 1) continue
    if (model.kind !== 'base' && model.kind !== 'lora') continue
    if (model.available !== true) continue
    const family = familyOf(model.family)
    if (!family) continue
    if (!isRecord(model.knowledge)) continue
    const knowledge = model.knowledge
    const confidence = confidenceOf(knowledge.confidence)
    if (!confidence) continue
    const role = normalizeText(knowledge.role)
    const labels = safeTextList(knowledge.labels)
    const triggers = safeTextList(knowledge.triggers)
    const sources = safeSources(knowledge.source)
    const min = finiteNumber(knowledge.min)
    const max = finiteNumber(knowledge.max)
    const usesRaw = finiteNumber(knowledge.uses)
    const uses = usesRaw !== null && usesRaw >= 0 ? usesRaw : 0
    const name = typeof model.name === 'string' ? model.name : ''
    const tags = Array.isArray(model.tags) ? model.tags.filter(tag => typeof tag === 'string') : []
    const record = {
      id,
      kind: model.kind,
      family,
      name,
      tags,
      role,
      labels,
      triggers,
      sources,
      min,
      max,
      uses,
      confidence,
    }
    record.signals = topicSignals(record)
    const controlledSignals = topicSignals({ role: record.role, labels: record.labels, triggers: record.triggers, name: '' })
    record.categorySignals = controlledSignals.size ? controlledSignals : record.signals
    if (record.kind === 'lora') {
      const safetyText = [record.role, ...record.labels, ...record.triggers, modelStem(record.name), ...record.tags].join(' ')
      if (loraConflicts(record.role, safetyText)) continue
    } else {
      const baseSafety = [record.role, modelStem(record.name), ...record.tags].join(' ')
      if (FORBIDDEN_BASE.test(baseSafety)) continue
    }
    output.push(record)
  }
  return output
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function promptHasTerm(promptText, term) {
  const normalized = normalizeLower(term).replace(/\s+/g, ' ')
  if (!normalized || normalized.length > 96) return false
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(normalized)
  if (cjk) return promptText.includes(normalized)
  return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(normalized)}(?=$|[^a-z0-9])`, 'i').test(promptText)
}

function candidateFits(record, desired, excluded, promptText, animeWanted, realisticWanted) {
  if ([...excluded].some(topic => record.signals.has(topic))) return null
  if (!animeWanted && record.signals.has('anime')) return null
  const categories = desiredCategories(desired)
  const matched = categoryMatches(record.signals, desired, categories)
  const directMatches = desired.filter(topic => record.signals.has(topic))
  const triggerHits = record.triggers.filter(trigger => promptHasTerm(promptText, trigger))
  if (animeWanted && !realisticWanted) {
    if (record.signals.has('realistic') && !record.signals.has('anime')) return null
    if (record.kind === 'lora' && !record.signals.has('anime')
      && ![...matched].some(category => category !== 'person')) return null
  }
  if (record.kind === 'lora' && !matched.size && !directMatches.length) return null
  return { matched, directMatches, triggerHits }
}

function scoreCandidate(record, fit, kind, promptText) {
  let score = record.confidence.rank * 20 + Math.min(record.sources.length, 3) * 5
  score += kind === 'base' ? 0 : Math.log1p(record.uses) * 1.5
  if (kind === 'base') score += Math.log1p(record.uses)
  for (const category of fit.matched) {
    score += CATEGORY_WEIGHTS[category] ?? 50
  }
  score += fit.directMatches.length * 25
  if (fit.directMatches.includes('realistic')) score += 85
  if (fit.directMatches.includes('film')) score += 45
  if (fit.directMatches.includes('anime')) score += 35
  score += Math.min(fit.triggerHits.length, 3) * 20
  for (const label of record.labels) {
    if (label && promptHasTerm(promptText, label)) score += 10
  }
  return score
}

function compareCandidate(left, right) {
  if (Math.abs(right.score - left.score) > EPSILON) return right.score - left.score
  if (right.record.confidence.rank !== left.record.confidence.rank) {
    return right.record.confidence.rank - left.record.confidence.rank
  }
  if (right.record.sources.length !== left.record.sources.length) {
    return right.record.sources.length - left.record.sources.length
  }
  if (right.record.uses !== left.record.uses) return right.record.uses - left.record.uses
  return left.record.id < right.record.id ? -1 : left.record.id > right.record.id ? 1 : 0
}

function formatNumber(value) {
  const rounded = normalizeZero(Math.round((value + Number.EPSILON) * 1e6) / 1e6)
  return String(rounded)
}

function strengthAndRange(record) {
  const min = record.min
  const max = record.max
  if (min !== null && max !== null && min <= max
    && min >= MIN_STRENGTH && max <= MAX_STRENGTH
    && Math.abs(min - max) <= EPSILON) {
    return {
      strength: normalizeZero(min),
      note: `来源明确权重 ${formatNumber(min)}`,
    }
  }
  if (min !== null && max !== null && min <= max
    && min >= MIN_STRENGTH && max <= MAX_STRENGTH) {
    return {
      strength: null,
      note: `来源仅给出范围 ${formatNumber(min)}–${formatNumber(max)}，未自动猜数值`,
    }
  }
  if (min !== null && max === null && min >= MIN_STRENGTH && min <= MAX_STRENGTH) {
    return {
      strength: null,
      note: `来源仅给出下限 ${formatNumber(min)}，未自动猜数值`,
    }
  }
  if (max !== null && min === null && max >= MIN_STRENGTH && max <= MAX_STRENGTH) {
    return {
      strength: null,
      note: `来源仅给出上限 ${formatNumber(max)}，未自动猜数值`,
    }
  }
  return {
    strength: null,
    note: '来源未给出明确权重，未自动猜数值',
  }
}

function sourceSummary(sources, limit = 6) {
  const selected = []
  let length = 0
  for (const source of sources) {
    if (selected.length >= limit) break
    const nextLength = length + source.length + (selected.length ? 1 : 0)
    if (nextLength > 300) break
    selected.push(source)
    length = nextLength
  }
  return selected.length ? selected.join('、') : '模型知识（未注明来源）'
}

export function combinationGuide(input = {}) {
  if (!isRecord(input)) return null
  const {
    prompt,
    models,
    workflowId,
    selection,
    ignoreMemory,
  } = input
  if (ignoreMemory === true) return null
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0')) return null
  if (!Array.isArray(models) || !models.length) return null

  const analysis = analyzePrompt(prompt)
  if (analysis.blocked || !analysis.desired.length) return null
  const promptText = prompt.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
  const selectionState = readSelection(selection, models)
  if (!selectionState) return null
  const normalized = normalizeModels(models)
  if (!normalized.length) return null

  let family = selectionState.family || inferFamilyFromWorkflow(workflowId)
  if (!family) {
    const families = new Set(normalized.map(model => model.family))
    if (families.size !== 1) return null
    family = [...families][0]
  }

  const familyModels = normalized.filter(model => model.family === family)
  if (!familyModels.length) return null
  const animeWanted = analysis.desired.includes('anime')
  const realisticWanted = analysis.desired.includes('realistic')

  let base
  if (selectionState.base) {
    const selectedBase = familyModels.find(record => record.kind === 'base' && record.id === selectionState.base.id)
    if (selectedBase) {
      const fit = candidateFits(selectedBase, analysis.desired, analysis.excluded, promptText, animeWanted, realisticWanted)
      if (!fit) return null
      base = selectedBase
    } else {
      const role = normalizeText(selectionState.base.knowledge?.role)
      const labels = safeTextList(selectionState.base.knowledge?.labels)
      const triggers = safeTextList(selectionState.base.knowledge?.triggers)
      const signals = topicSignals({ role, labels, triggers, name: selectionState.base.name })
      const fit = candidateFits(
        { kind: 'base', signals, triggers, labels },
        analysis.desired,
        analysis.excluded,
        promptText,
        animeWanted,
        realisticWanted,
      )
      if (!fit) return null
      base = {
        id: selectionState.base.id,
        sources: safeSources(selectionState.base.knowledge?.source),
      }
    }
  } else {
    const bases = []
    for (const record of familyModels) {
      if (record.kind !== 'base') continue
      const fit = candidateFits(record, analysis.desired, analysis.excluded, promptText, animeWanted, realisticWanted)
      if (!fit) continue
      bases.push({ record, score: scoreCandidate(record, fit, 'base', promptText) })
    }
    bases.sort(compareCandidate)
    if (!bases.length) return null
    base = bases[0].record
  }

  const loras = []
  for (const record of familyModels) {
    if (record.kind !== 'lora') continue
    if (selectionState.ids.has(record.id)) continue
    const fit = candidateFits(record, analysis.desired, analysis.excluded, promptText, animeWanted, realisticWanted)
    if (!fit) continue
    loras.push({
      record,
      score: scoreCandidate(record, fit, 'lora', promptText),
      fit,
      category: primaryCategory(record.categorySignals, record.role),
    })
  }
  loras.sort(compareCandidate)
  if (!loras.length) return null

  const usedCategories = new Set(selectionState.categories)
  const available = loras.filter(candidate => !usedCategories.has(candidate.category))
  if (!available.length) return null
  const selectedLoras = [available[0]]
  usedCategories.add(available[0].category)
  if (analysis.maxLoras > 1) {
    const desired = desiredCategories(analysis.desired)
    const second = available.slice(1).find(candidate => (
      !usedCategories.has(candidate.category) && desired.has(candidate.category)
    ))
    if (second) {
      selectedLoras.push(second)
      usedCategories.add(second.category)
    }
  }
  if (!selectedLoras.length) return null

  const loraOutput = selectedLoras.map((candidate, index) => {
    const { record, category } = candidate
    const { strength, note } = strengthAndRange(record)
    const labels = [...new Set([
      ...analysis.desired.filter(topic => record.signals.has(topic)).map(topic => TOPIC_LABELS[topic]),
    ].filter(Boolean))]
    if (!labels.length && category === 'person') labels.push(CATEGORY_LABELS.person)
    const topicText = labels.length ? `匹配${labels.join('、')}题材` : '匹配当前题材'
    const complement = index === 0
      ? `作为首个${CATEGORY_LABELS[category] || '普通'}类普通 LoRA`
      : `作为${CATEGORY_LABELS[category] || '普通'}类互补项，与已选类别不重复的普通 LoRA`
    const reason = `${topicText}；${complement}；置信度${record.confidence.label}；来源：${sourceSummary(record.sources, 4)}；${note}。`
    return { id: record.id, strength, reason }
  })

  const allSources = []
  const seenSources = new Set()
  for (const source of [...base.sources, ...selectedLoras.flatMap(candidate => candidate.record.sources)]) {
    if (seenSources.has(source)) continue
    seenSources.add(source)
    allSources.push(source)
  }
  const limitNote = selectedLoras.length === 1
    ? '仅选择 1 个达到置信度条件的互补普通 LoRA，未用低置信候选硬凑'
    : '选出 2 个不同类别的互补普通 LoRA'
  const selectionNote = selectionState.base
    ? selectionState.loras.length
      ? '沿用当前已选底模，并排除已选 LoRA 与其同类重复项'
      : '沿用当前已选底模'
    : selectionState.loras.length
      ? '排除当前已选 LoRA 与其同类重复项'
      : ''
  const basisParts = [
    `基于已增强模型知识和当前提示词的通用题材，在同架构 ${family} 内选择可用底模与普通 LoRA`,
    selectionNote,
    '已排除加速、结构控制、人物身份等冲突候选与低置信候选',
    limitNote,
    '仅作离线建议，不改变执行图，不自动猜数值，也不替代项目经验',
  ].filter(Boolean)
  const basis = `${basisParts.join('；')}。来源：${sourceSummary(allSources, 6)}。`

  return {
    baseId: base.id,
    loras: loraOutput,
    basis,
    advisory: true,
  }
}
