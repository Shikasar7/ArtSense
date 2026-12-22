import fs from 'node:fs'
import path from 'node:path'

const MAX_JSON_BYTES = 32 * 1024 * 1024
const MAX_TRIGGERS = 8
const MAX_TRIGGER_LENGTH = 48
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const TRIGGER_PATTERN = /^[\p{L}\p{N}_ .-]{1,48}$/u
const ROLE_PATTERN = /^[\p{L}\p{N} _，、·+\-()（）]+$/u
const FILE_LIKE = /\.(?:safetensors|ckpt|pt|pth|bin|json|ya?ml|txt|log|db|sqlite|png|jpe?g|webp|gif|mp4|mov)(?:$|[?#\s])/i

const CONTROLLED_LABELS = new Set([
  '人物',
  '胶片',
  '写实',
  '服饰',
  '动漫',
  '风景',
  '静物',
  '建筑',
  '动物',
  '科幻',
  '奇幻',
])

const SOURCE_ORDER = [
  'safetensors 元数据',
  '作者侧车',
  '模型档案',
  '作者资料',
  '旧版索引',
  '历史使用记录',
]

const SOURCE_ALIASES = new Map([
  ['safetensors 元数据', 'safetensors 元数据'],
  ['safetensors metadata', 'safetensors 元数据'],
  ['safetensors', 'safetensors 元数据'],
  ['metadata', 'safetensors 元数据'],
  ['模型元数据', 'safetensors 元数据'],
  ['作者侧车', '作者侧车'],
  ['sidecar', '作者侧车'],
  ['author hints', '作者侧车'],
  ['authorhints', '作者侧车'],
  ['模型档案', '模型档案'],
  ['p7 profile', '模型档案'],
  ['p7', '模型档案'],
  ['profile', '模型档案'],
  ['作者资料', '作者资料'],
  ['author', '作者资料'],
  ['旧版索引', '旧版索引'],
  ['v1 索引', '旧版索引'],
  ['v1 daily', '旧版索引'],
  ['index', '旧版索引'],
  ['历史使用记录', '历史使用记录'],
  ['history', '历史使用记录'],
  ['usage', '历史使用记录'],
  ['uses', '历史使用记录'],
])

const CONFIDENCE_ALIASES = new Map([
  ['高', '高'],
  ['中', '中'],
  ['低', '低'],
  ['high', '高'],
  ['medium', '中'],
  ['low', '低'],
])

const CONFIDENCE_RANK = new Map([
  ['低', 1],
  ['中', 2],
  ['高', 3],
])

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readJsonFile(root, name) {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0')) return null
  try {
    const file = path.join(path.resolve(root.trim()), name)
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_JSON_BYTES) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function cleanRole(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim().normalize('NFC').replace(/\s+/g, ' ')
  if (!text || text.length > 32 || CONTROL.test(text) || text.includes('..')) return ''
  if (!ROLE_PATTERN.test(text)) return ''
  return text
}

function cleanLabels(value) {
  if (!Array.isArray(value)) return []
  const labels = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const label = item.trim().normalize('NFC')
    if (!CONTROLLED_LABELS.has(label) || seen.has(label)) continue
    seen.add(label)
    labels.push(label)
  }
  return labels
}

function cleanTriggers(...groups) {
  const triggers = []
  const seen = new Set()
  for (const group of groups) {
    if (!Array.isArray(group)) continue
    for (const item of group) {
      if (triggers.length >= MAX_TRIGGERS) return triggers
      if (typeof item !== 'string') continue
      const text = item.trim().normalize('NFC').replace(/\s+/g, ' ')
      if (!text || text.length > MAX_TRIGGER_LENGTH || CONTROL.test(text) || text.includes('..')) continue
      if (FILE_LIKE.test(text) || !TRIGGER_PATTERN.test(text) || seen.has(text)) continue
      seen.add(text)
      triggers.push(text)
    }
  }
  return triggers
}

function cleanWeight(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Object.is(value, -0) ? 0 : value
}

function cleanUses(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER)
}

function normalizeSourceKey(value) {
  return value.trim().normalize('NFC').toLowerCase().replace(/[\s_-]+/g, ' ')
}

function canonicalSource(value) {
  if (typeof value !== 'string') return ''
  const key = normalizeSourceKey(value)
  return SOURCE_ALIASES.get(key) || SOURCE_ALIASES.get(key.replace(/\s+/g, '')) || ''
}

function cleanSources(...groups) {
  const found = new Set()
  for (const group of groups) {
    const items = Array.isArray(group) ? group : typeof group === 'string' ? [group] : []
    for (const item of items) {
      const source = canonicalSource(item)
      if (source) found.add(source)
    }
  }
  return SOURCE_ORDER.filter(source => found.has(source))
}

function cleanConfidence(value) {
  if (typeof value !== 'string') return ''
  return CONFIDENCE_ALIASES.get(value.trim().toLowerCase()) || ''
}

function profileMatches(model, profile) {
  if (!isRecord(profile) || profile.conflict === true) return false
  if (typeof profile.id !== 'string' || profile.id !== model.id) return false
  if (model.kind !== undefined && profile.kind !== undefined && profile.kind !== model.kind) return false
  if (model.name !== undefined && profile.name !== undefined && profile.name !== model.name) return false
  return true
}

function profilesById(raw) {
  const map = new Map()
  if (!Array.isArray(raw)) return map
  for (const row of raw) {
    if (!isRecord(row) || typeof row.id !== 'string' || !row.id || row.conflict === true) continue
    const list = map.get(row.id)
    if (list) list.push(row)
    else map.set(row.id, [row])
  }
  return map
}

function dailyIndex(root) {
  const daily = readJsonFile(root, 'v1-daily.json')
  if (!isRecord(daily) || daily.version !== 1 || !isRecord(daily.index)) return null
  return daily.index
}

function buildKnowledge(entry, profile) {
  const labels = cleanLabels(entry?.labels)
  const triggers = cleanTriggers(entry?.triggers, profile?.triggerWords)
  const role = cleanRole(profile?.role) || cleanRole(entry?.role)
  let min = cleanWeight(entry?.min)
  let max = cleanWeight(entry?.max)
  if (min !== null && max !== null && min > max) {
    min = null
    max = null
  }
  const uses = cleanUses(entry?.count)
  if (!role && !labels.length && !triggers.length && min === null && max === null && uses === 0) {
    return null
  }

  const explicitSources = cleanSources(entry?.sources, entry?.source)
  const fallbackSources = []
  if (entry && !explicitSources.length) fallbackSources.push('旧版索引')
  if (entry?.hasAuthor === true && !explicitSources.includes('safetensors 元数据')
    && !explicitSources.includes('作者侧车')) {
    fallbackSources.push('作者资料')
  }
  if (profile) fallbackSources.push('模型档案')
  if (uses > 0) fallbackSources.push('历史使用记录')
  const sources = cleanSources(explicitSources, fallbackSources)
  if (!sources.length) sources.push(entry ? '旧版索引' : '模型档案')

  let rank = CONFIDENCE_RANK.get(cleanConfidence(entry?.confidence)) || 0
  if (profile) {
    if (profile.level === '本地确认') rank = Math.max(rank, 3)
    else if (profile.level === '元数据') rank = Math.max(rank, 2)
    else rank = Math.max(rank, 1)
  }
  for (const source of sources) {
    if (source === 'safetensors 元数据' || source === '作者侧车') rank = Math.max(rank, 2)
    else rank = Math.max(rank, 1)
  }
  const confidence = rank >= 3 ? '高' : rank >= 2 ? '中' : '低'

  return {
    role,
    labels,
    triggers,
    min,
    max,
    source: sources,
    uses,
    confidence,
  }
}

export function enrichModels(root, models) {
  if (!Array.isArray(models)) return []
  const index = dailyIndex(root)
  const profiles = profilesById(readJsonFile(root, 'p7-profiles.json'))
  return models.map(model => {
    if (!isRecord(model) || typeof model.id !== 'string' || !model.id) return model
    const entry = index && Object.hasOwn(index, model.id) && isRecord(index[model.id])
      ? index[model.id]
      : null
    const profile = profiles.get(model.id)?.find(row => profileMatches(model, row)) || null
    const knowledge = buildKnowledge(entry, profile)
    return knowledge ? { ...model, knowledge } : model
  })
}
