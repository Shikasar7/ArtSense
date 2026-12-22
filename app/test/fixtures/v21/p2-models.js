const FAMILY_LABELS = Object.freeze({
  sdxl: 'SDXL',
  sd15: 'SD 1.5',
  flux: 'FLUX',
  krea2: 'Krea 2',
  moss: 'MOSS',
  unknown: '未知架构',
})

const KIND_LABELS = Object.freeze({ base: '底模', lora: 'LoRA', unknown: '未分类' })
const SOURCE_LABELS = Object.freeze({ metadata: '元数据登记', manual: '手工登记', unknown: '来源未知' })
const COMPAT_LABELS = Object.freeze({
  compatible: '同架构 · 可搭配',
  mismatch: '架构不同 · 不兼容',
  unknown: '架构未知 · 待核验',
  unavailable: '存在不可用版本 · 不可用',
  protected: '受保护加速件 · 不参与普通锁定或绑定',
  provisional: '待选底模 · 尚未核验',
})
const DEFAULT_FILTERS = Object.freeze({ kind: 'all', family: 'all', baseId: '', loraId: '', query: '' })
const KNOWN_FAMILIES = new Set(['sdxl', 'sd15', 'flux', 'krea2', 'moss'])
const ACCELERATOR_TAG_RE = /^(accelerator|accelerated|acceleration|speed[-_ ]?lora|distill(?:ed)?|4[-_ ]?step|4step|four[-_ ]?step|fourstep|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|加速|加速件|加速lora)$/
const ACCELERATOR_NAME_RE = /(^|[^a-z0-9])(accelerat(?:or|ed|ion)|4step|four[-_ ]?step|4[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora)(?=$|[^a-z0-9])|加速/

function own(source, key) {
  return source != null && Object.prototype.hasOwnProperty.call(source, key)
}

function text(value) {
  return value == null ? '' : String(value).trim()
}

function strings(value) {
  if (!Array.isArray(value)) return []
  return value.filter(entry => typeof entry === 'string' && entry.trim()).map(entry => entry.trim())
}

const KNOWLEDGE_TEXT_LIMIT = 160
const KNOWLEDGE_LIST_LIMIT = 24
const AUTHOR_IMAGE_KEY_RE = /^[0-9a-f]{64}$/
const AUTHOR_IMAGE_PREFIX = 'author-image?key='
const AUTHOR_IMAGE_LIMIT = 8

function compactText(value, limit = KNOWLEDGE_TEXT_LIMIT) {
  return text(value).replace(/\s+/g, ' ').slice(0, limit).trim()
}

function knowledgeStrings(value, limit = KNOWLEDGE_LIST_LIMIT) {
  if (!Array.isArray(value)) return []
  const result = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const clean = compactText(entry)
    if (!clean) continue
    result.push(clean)
    if (result.length >= limit) break
  }
  return result
}

function knowledgeNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Object.is(value, -0) ? 0 : value
}

export function projectModelKnowledge(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const role = compactText(value.role)
  const labels = knowledgeStrings(value.labels)
  const triggers = knowledgeStrings(value.triggers)
  const min = knowledgeNumber(value.min)
  const max = knowledgeNumber(value.max)
  const source = knowledgeStrings(value.source, 12)
  const rawUses = knowledgeNumber(value.uses)
  const uses = rawUses !== null && rawUses >= 0 ? rawUses : null
  const confidence = compactText(value.confidence, 120)
  const hasContent = Boolean(role || labels.length || triggers.length || min !== null || max !== null || source.length || uses !== null || confidence)
  if (!hasContent) return null
  return { role, labels, triggers, min, max, source, uses, confidence }
}

function publicHttpsSource(value) {
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  if (!raw || raw.length > 2048 || /[\u0000-\u001f\u007f-\u009f]/.test(raw)) return ''
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return ''
    return parsed.href
  } catch {
    return ''
  }
}

function authorEvidence(value) {
  if (typeof value === 'string') return compactText(value, 800)
  if (Array.isArray(value)) return knowledgeStrings(value, 8).join('；').slice(0, 800).trim()
  return ''
}

export function projectAuthorCard(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const match = value.match === 'exact' || value.match === 'upstream' ? value.match : ''
  if (!match) return null
  const title = typeof value.title === 'string' ? compactText(value.title, 160) : ''
  const author = typeof value.author === 'string' ? compactText(value.author, 160) : ''
  const version = typeof value.version === 'string' ? compactText(value.version, 120) : ''
  const source = publicHttpsSource(value.source)
  const evidence = authorEvidence(value.evidence)
  const summary = typeof value.summary === 'string' ? compactText(value.summary, 1000) : ''
  const triggers = knowledgeStrings(value.triggers, 16)
  const min = knowledgeNumber(value.min)
  const max = knowledgeNumber(value.max)
  const images = []
  if (Array.isArray(value.images)) {
    for (const item of value.images) {
      if (images.length >= AUTHOR_IMAGE_LIMIT) break
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const key = typeof item.key === 'string' ? item.key.trim() : ''
      if (!AUTHOR_IMAGE_KEY_RE.test(key)) continue
      const caption = typeof item.caption === 'string' ? compactText(item.caption, 160) : ''
      images.push({ key, caption })
    }
  }
  const hasContent = Boolean(title || author || version || source || evidence || summary || triggers.length || min !== null || max !== null || images.length)
  if (!hasContent) return null
  return { match, title, author, version, source, evidence, summary, triggers, min, max, images }
}

function shortNumber(value) {
  const normalized = Object.is(value, -0) ? 0 : value
  const rounded = Math.round((normalized + Number.EPSILON) * 1e6) / 1e6
  return String(Object.is(rounded, -0) ? 0 : rounded)
}

function authorRange(min, max) {
  if (min !== null && max !== null) return `${shortNumber(min)} – ${shortNumber(max)}`
  if (min !== null) return `≥ ${shortNumber(min)}`
  if (max !== null) return `≤ ${shortNumber(max)}`
  return ''
}

function familyKey(value) {
  const key = text(value).toLowerCase()
  return key && key !== 'unknown' ? key : 'unknown'
}

function familyLabel(key) {
  return own(FAMILY_LABELS, key) ? FAMILY_LABELS[key] : key
}

function sourceKey(value) {
  const key = text(value).toLowerCase()
  return own(SOURCE_LABELS, key) && key !== 'unknown' ? key : 'unknown'
}

function kindKey(value) {
  const key = text(value).toLowerCase()
  return key === 'base' || key === 'lora' ? key : 'unknown'
}

/**
 * Turn a model filename into a display-only relative name.
 * Absolute inputs are reduced to their final filename so directory names never leak.
 */
export function displayModelName(name) {
  const value = text(name).replaceAll('\\', '/').replaceAll('\0', '')
  if (!value || /(^|\/)\.\.?\/?$/.test(value) || value.endsWith('/')) return '未命名模型'
  const absolute = value.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)
  const parts = value.split('/').filter(part => part && part !== '.' && part !== '..')
  if (!parts.length) return '未命名模型'
  const safe = absolute || value.split('/').includes('..') ? [parts.at(-1)] : parts
  return safe.join(' / ')
}

function baseName(name) {
  return displayModelName(name).split(' / ').at(-1)
}

/** Observed catalog metadata and basename only; manual annotation is not evidence. */
function isProtectedAccelerator(profile) {
  if (!profile || profile.kind !== 'lora') return false
  if (profile.tags.some(tag => ACCELERATOR_TAG_RE.test(tag.trim().toLowerCase()))) return true
  return ACCELERATOR_NAME_RE.test(baseName(profile.name).toLowerCase())
}

function shortId(id) {
  if (!id) return '无标识'
  return id.length > 12 ? `${id.slice(0, 12)}…` : id
}

/** Enrich one catalog record without mutating it or copying its path list to the view. */
export function modelProfile(model, index = 0) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) throw new TypeError('模型档案必须是对象')
  const id = text(model.id)
  const kind = kindKey(model.kind)
  const family = familyKey(model.family)
  const source = sourceKey(model.source)
  const tags = strings(model.tags)
  const triggerWords = strings(model.triggerWords)
  const shownName = displayModelName(model.name)
  const available = model.available === true
  const knowledge = projectModelKnowledge(model.knowledge)
  const authorCard = projectAuthorCard(model.authorCard)
  const profile = {
    index,
    id,
    sha256: id,
    kind,
    kindLabel: KIND_LABELS[kind],
    family,
    familyLabel: familyLabel(family),
    name: shownName,
    available,
    source,
    sourceLabel: SOURCE_LABELS[source],
    tags,
    triggerWords,
    version: shortId(id),
  }
  if (knowledge) profile.knowledge = knowledge
  if (authorCard) profile.authorCard = authorCard
  const knowledgeSearch = knowledge
    ? [
        knowledge.role,
        ...knowledge.labels,
        ...knowledge.triggers,
        ...knowledge.source,
        knowledge.confidence,
      ]
    : []
  const authorSearch = authorCard
    ? [
        authorCard.title,
        authorCard.author,
        authorCard.version,
        authorCard.evidence,
        authorCard.summary,
        ...authorCard.triggers,
      ]
    : []
  profile.search = [
    shownName,
    baseName(shownName),
    id,
    profile.kindLabel,
    kind === 'lora' ? 'lora' : '',
    family,
    profile.familyLabel,
    profile.sourceLabel,
    profile.version,
    ...tags,
    ...triggerWords,
    ...knowledgeSearch,
    ...authorSearch,
  ].join(' ').toLowerCase()
  return profile
}

/** Read only the display-safe candidate identity. Unknown architectures are not candidates. */
export function candidateOf(model) {
  const profile = model && typeof model === 'object' ? modelProfile(model) : null
  if (!profile || !profile.available || !/^[0-9a-f]{64}$/.test(profile.id) || !KNOWN_FAMILIES.has(profile.family) || (profile.kind !== 'base' && profile.kind !== 'lora') || isProtectedAccelerator(profile)) return null
  return { kind: profile.kind, id: profile.id }
}

/** Explicit architecture agreement only. Unknown families and missing files never become compatible. */
export function compatibility(lora, base) {
  if (!lora || typeof lora !== 'object') throw new TypeError('兼容性判断需要一份 LoRA 档案')
  const profile = modelProfile(lora)
  if (profile.kind !== 'lora') throw new TypeError('兼容性判断需要一份 LoRA 档案')
  if (!profile.available) return { status: 'unavailable', label: COMPAT_LABELS.unavailable, blocking: true }
  if (isProtectedAccelerator(profile)) return { status: 'unavailable', label: COMPAT_LABELS.protected, blocking: true }
  if (!KNOWN_FAMILIES.has(profile.family)) return { status: 'unknown', label: COMPAT_LABELS.unknown, blocking: true }
  if (!base) return { status: 'provisional', label: COMPAT_LABELS.provisional, blocking: false }
  if (typeof base !== 'object') throw new TypeError('兼容性判断需要以底模为基准')
  const anchor = modelProfile(base)
  if (anchor.kind !== 'base') throw new TypeError('兼容性判断需要以底模为基准')
  if (!profile.available || !anchor.available) {
    return { status: 'unavailable', label: COMPAT_LABELS.unavailable, blocking: true }
  }
  if (!KNOWN_FAMILIES.has(anchor.family)) {
    return { status: 'unknown', label: COMPAT_LABELS.unknown, blocking: true }
  }
  if (profile.family !== anchor.family) {
    return { status: 'mismatch', label: COMPAT_LABELS.mismatch, blocking: true }
  }
  return { status: 'compatible', label: COMPAT_LABELS.compatible, blocking: false }
}

export function normalizeFilter(filters = {}) {
  const source = filters && typeof filters === 'object' ? filters : {}
  const kind = ['all', 'base', 'lora'].includes(source.kind) ? source.kind : 'all'
  const family = text(source.family).toLowerCase()
  const query = text(source.query).toLowerCase()
  const tokens = query.split(/\s+/).filter(Boolean)
  return {
    kind,
    family: family || 'all',
    baseId: text(source.baseId),
    loraId: text(source.loraId),
    query: tokens.join(' '),
    tokens,
  }
}

function compareProfiles(left, right) {
  if (left.available !== right.available) return left.available ? -1 : 1
  const priority = { base: 0, lora: 1, unknown: 2 }
  if (priority[left.kind] !== priority[right.kind]) return priority[left.kind] - priority[right.kind]
  const sourceRank = { metadata: 0, manual: 1, unknown: 2 }
  if (sourceRank[left.source] !== sourceRank[right.source]) return sourceRank[left.source] - sourceRank[right.source]
  return left.index - right.index
}

function isExplicitPair(lora, base) {
  return Boolean(lora && base && lora.available && base.available && lora.family === base.family && KNOWN_FAMILIES.has(lora.family) && !isProtectedAccelerator(lora))
}

/**
 * Pure filtering and explicit compatibility lookup.
 * Each specified anchor is shown even when unavailable or mismatched, so its status can be inspected.
 * A side without an anchor only lists available peers with the same known architecture.
 * Selecting both pins the pair. Results contain display profiles, never path lists.
 */
export function filterModels(models, filters = {}) {
  const profiles = (Array.isArray(models) ? models : [])
    .map((model, index) => {
      try {
        return modelProfile(model, index)
      } catch {
        return null
      }
    })
    .filter(Boolean)
  const view = normalizeFilter(filters)
  const bases = new Map(profiles.filter(model => model.kind === 'base').map(model => [model.id, model]))
  const loras = new Map(profiles.filter(model => model.kind === 'lora').map(model => [model.id, model]))
  const base = bases.get(view.baseId) || null
  const lora = loras.get(view.loraId) || null
  const wantsBase = Boolean(view.baseId)
  const wantsLora = Boolean(view.loraId)

  const matchesBasics = model => {
    if (view.kind !== 'all' && model.kind !== view.kind) return false
    if (view.family !== 'all' && model.family !== view.family) return false
    return view.tokens.every(token => model.search.includes(token))
  }

  const matchesAnchors = model => {
    if (wantsBase && !base) return false
    if (wantsLora && !lora) return false
    if (!base && !lora) return true
    if (model.kind === 'base') return base ? model.id === base.id : isExplicitPair(lora, model)
    if (model.kind === 'lora') return lora ? model.id === lora.id : isExplicitPair(model, base)
    return false
  }

  return profiles
    .filter(model => matchesBasics(model) && matchesAnchors(model))
    .sort(compareProfiles)
    .map(model => {
      if (model.kind !== 'lora') return model
      return { ...model, compatibility: compatibility(model, base) }
    })
}

function node(doc, tag, className, value) {
  const item = doc.createElement(tag)
  if (className) item.className = className
  if (value != null) item.textContent = value
  return item
}

function append(parent, ...children) {
  for (const child of children) if (child != null && child !== '') parent.append(child)
  return parent
}

function listener(target, type, handler, once = false) {
  if (typeof target.addEventListener === 'function') {
    const guarded = event => {
      if (once && event?.target?.disabled) return
      handler(event)
    }
    target.addEventListener(type, guarded, once ? { once: true } : undefined)
  } else target[`on${type}`] = handler
}

function option(doc, select, value, label) {
  const item = node(doc, 'option', '', label)
  item.value = value
  select.append(item)
  return item
}

function isDefaultFilters(view) {
  return view.kind === 'all' && view.family === 'all' && !view.baseId && !view.loraId && !view.query
}

function buildShell(doc) {
  const root = node(doc, 'section', 'p2m')
  root.setAttribute('aria-label', '模型档案库')
  const hero = node(doc, 'header', 'p2m-hero')
  const copy = node(doc, 'div', 'p2m-heroCopy')
  const mark = node(doc, 'span', 'p2m-mark')
  mark.setAttribute('aria-hidden', 'true')
  for (let index = 0; index < 3; index += 1) mark.append(node(doc, 'span', 'p2m-bar'))
  append(copy, mark, append(node(doc, 'div'),
    node(doc, 'p', 'p2m-eyebrow', '模型档案 · 本地资料视图'),
    node(doc, 'h2', 'p2m-title', '模型库'),
    node(doc, 'p', 'p2m-lead', '按架构、底模与 LoRA 查找版本，只锁定可用候选。'),
  ))
  const stats = node(doc, 'div', 'p2m-stats')
  stats.setAttribute('aria-label', '档案概况')
  for (const [label, role] of [['全部档案', 'total'], ['可锁定', 'lockable']]) {
    const stat = node(doc, 'div', 'p2m-stat')
    const value = node(doc, 'strong', 'p2m-statValue', '0')
    value.dataset.role = role
    append(stat, node(doc, 'span', 'p2m-statLabel', label), value)
    stats.append(stat)
  }
  append(hero, copy, stats)

  const tools = node(doc, 'div', 'p2m-tools')
  const searchRow = node(doc, 'div', 'p2m-searchRow')
  const search = node(doc, 'label', 'p2m-search')
  search.append(node(doc, 'span', 'p2m-sr', '搜索模型档案'))
  const icon = node(doc, 'span', 'p2m-searchIcon')
  icon.setAttribute('aria-hidden', 'true')
  const input = node(doc, 'input', 'p2m-input')
  input.setAttribute('name', 'query')
  input.autocomplete = 'off'
  input.spellcheck = false
  input.placeholder = '搜索名称、标签、作者、用途或版本指纹…'
  input.setAttribute('aria-label', '搜索模型档案')
  input.setAttribute('enterkeyhint', 'search')
  append(search, icon, input)
  const reset = node(doc, 'button', 'p2m-button p2m-reset', '清除筛选')
  reset.setAttribute('type', 'button')
  reset.dataset.action = 'reset'
  append(searchRow, search, reset)

  const filterRow = node(doc, 'div', 'p2m-filterRow')
  const tabs = node(doc, 'div', 'p2m-tabs')
  tabs.setAttribute('role', 'group')
  tabs.setAttribute('aria-label', '模型类型')
  for (const [kind, label] of [['all', '全部'], ['base', '底模'], ['lora', 'LoRA']]) {
    const tab = node(doc, 'button', 'p2m-tab', label)
    tab.setAttribute('type', 'button')
    tab.dataset.kind = kind
    tab.setAttribute('aria-pressed', String(kind === 'all'))
    const count = node(doc, 'span', 'p2m-count', '0')
    count.dataset.count = kind
    tab.append(count)
    tabs.append(tab)
  }
  filterRow.append(tabs)
  for (const [name, label, placeholder, id] of [
    ['family', '架构', '全部架构', 'family'],
    ['base', '搭配底模', '不限定底模', 'base'],
    ['lora', '指定 LoRA', '不限定 LoRA', 'lora'],
  ]) {
    const field = node(doc, 'label', 'p2m-field')
    const wrap = node(doc, 'span', 'p2m-selectWrap')
    const select = node(doc, 'select', 'p2m-select')
    select.setAttribute('name', name)
    select.dataset.role = id
    select.setAttribute('aria-label', name === 'family' ? '按架构筛选' : name === 'base' ? '选择底模核验 LoRA 兼容性' : '选择 LoRA 查看可用底模')
    wrap.append(select)
    append(field, node(doc, 'span', 'p2m-fieldLabel', label), wrap)
    filterRow.append(field)
    option(doc, select, '', placeholder)
  }
  append(tools, searchRow, filterRow)

  const lockbar = node(doc, 'div', 'p2m-lockbar')
  lockbar.setAttribute('aria-label', '已锁定候选')
  const lockHead = node(doc, 'div', 'p2m-lockHead')
  const lockSymbol = node(doc, 'span', 'p2m-lockSymbol')
  lockSymbol.setAttribute('aria-hidden', 'true')
  append(lockHead, lockSymbol, append(node(doc, 'div'),
    node(doc, 'h3', '', '候选锁定'),
    node(doc, 'p', '', '仅回传类型与指纹标识，不读取文件，也不启动生成。'),
  ))
  const lockSlots = node(doc, 'div', 'p2m-lockSlots')
  lockSlots.dataset.role = 'locks'
  append(lockbar, lockHead, lockSlots)

  const notice = node(doc, 'p', 'p2m-notice')
  notice.setAttribute('role', 'status')
  notice.setAttribute('aria-live', 'polite')
  notice.dataset.role = 'notice'
  const resultHead = node(doc, 'div', 'p2m-resultHead')
  const summary = node(doc, 'p', 'p2m-summary')
  summary.setAttribute('role', 'status')
  summary.setAttribute('aria-live', 'polite')
  summary.dataset.role = 'summary'
  const viewNote = node(doc, 'p', 'p2m-viewNote')
  viewNote.dataset.role = 'viewNote'
  append(resultHead, summary, viewNote)
  const grid = node(doc, 'div', 'p2m-grid')
  grid.dataset.role = 'grid'
  append(root, hero, tools, lockbar, notice, resultHead, grid)
  return root
}

/**
 * Mount the independent Chinese model catalog into a container.
 * onSelect receives {kind: 'base'|'lora', id} on lock and null when a lock is released.
 */
export function mountModels(container, { models = [], onSelect } = {}) {
  const { multiLora = false } = arguments[1] || {}
  if (!container || typeof container.replaceChildren !== 'function') throw new TypeError('需要可挂载的容器元素')
  if (onSelect != null && typeof onSelect !== 'function') throw new TypeError('onSelect 必须是函数')
  const doc = container.ownerDocument || globalThis.document
  if (!doc || typeof doc.createElement !== 'function') throw new TypeError('模型档案组件需要浏览器 DOM')

  const root = buildShell(doc)
  const find = name => root.querySelector(`[name="${name}"]`)
  const role = name => root.querySelector(`[data-role="${name}"]`)
  const tabs = [...root.querySelectorAll('[data-kind]')].filter(item => item.tagName === 'BUTTON')
  const search = find('query')
  const familySelect = find('family')
  const baseSelect = find('base')
  const loraSelect = find('lora')
  const reset = root.querySelector('.p2m-reset')
  const total = role('total')
  const lockable = role('lockable')
  const locks = role('locks')
  const notice = role('notice')
  const summary = role('summary')
  const viewNote = role('viewNote')
  const grid = role('grid')
  root.dataset.p2mTheme = 'auto'
  const state = {
    models: [],
    filters: { ...DEFAULT_FILTERS },
    locked: { base: null, lora: null, loras: [] },
  }
  let active = true

  function loraLocks() {
    if (multiLora) return state.locked.loras
    return state.locked.lora ? [state.locked.lora] : []
  }

  function setLoraLocks(list) {
    const next = Array.isArray(list) ? list.filter(item => item?.id).map(item => ({ id: item.id })) : []
    state.locked.loras = next
    state.locked.lora = next[0] || null
  }

  function hasLoraLock(id) {
    return loraLocks().some(item => item.id === id)
  }

  function findProfile(kind, id) {
    if (!id) return null
    return state.models.find(model => model.kind === kind && model.id === id) || null
  }

  function say(message, tone = '') {
    notice.textContent = message
    notice.className = `p2m-notice${tone ? ` p2m-notice--${tone}` : ''}`
  }

  function setOptions(select, entries, placeholder, current) {
    select.replaceChildren()
    option(doc, select, '', placeholder)
    for (const entry of entries) option(doc, select, entry.value, entry.label)
    select.value = entries.some(entry => entry.value === current) ? current : ''
    return select.value
  }

  function renderControls() {
    const profiles = state.models
    const view = normalizeFilter(state.filters)
    total.textContent = String(profiles.length)
    lockable.textContent = String(profiles.filter(model => candidateOf(model)).length)
    for (const tab of tabs) {
      const kind = tab.dataset.kind
      const count = root.querySelector(`[data-count="${kind}"]`)
      count.textContent = String(kind === 'all' ? profiles.length : profiles.filter(model => model.kind === kind).length)
      tab.setAttribute('aria-pressed', String(view.kind === kind))
      tab.className = `p2m-tab${view.kind === kind ? ' is-selected' : ''}`
    }
    if (search.value !== state.filters.query) search.value = state.filters.query

    const familyEntries = [...new Set(profiles.map(model => model.family))]
      .sort((left, right) => Number(left === 'unknown') - Number(right === 'unknown') || familyLabel(left).localeCompare(familyLabel(right), 'zh-CN'))
      .map(value => ({ value, label: familyLabel(value) }))
    state.filters.family = setOptions(familySelect, familyEntries, '全部架构', view.family === 'all' ? '' : view.family) || 'all'

    const baseEntries = profiles.filter(model => model.kind === 'base').map(model => ({
      value: model.id,
      label: `${model.name} · ${model.version}${model.available ? '' : ' · 不可用'}`,
    }))
    state.filters.baseId = setOptions(baseSelect, baseEntries, '不限定底模', view.baseId)
    baseSelect.disabled = !baseEntries.length

    const loraEntries = profiles.filter(model => model.kind === 'lora').map(model => ({
      value: model.id,
      label: `${model.name} · ${model.version}${model.available ? '' : ' · 不可用'}`,
    }))
    state.filters.loraId = setOptions(loraSelect, loraEntries, '不限定 LoRA', view.loraId)
    loraSelect.disabled = !loraEntries.length
    reset.disabled = isDefaultFilters(normalizeFilter(state.filters))
  }

  function renderLockSlot(kind, profile) {
    const label = kind === 'base' ? '底模' : 'LoRA'
    const slot = node(doc, 'div', 'p2m-lockSlot')
    slot.dataset.slot = kind
    slot.dataset.modelId = profile.id
    const release = node(doc, 'button', 'p2m-release')
    release.setAttribute('type', 'button')
    release.dataset.action = 'release'
    release.dataset.kind = kind
    release.dataset.modelId = profile.id
    release.setAttribute('aria-label', `解除${label}锁定：${profile.name}`)
    release.append(node(doc, 'span', 'p2m-releaseGlyph', '×'))
    append(slot,
      node(doc, 'span', 'p2m-lockKind', label),
      node(doc, 'span', 'p2m-lockName', profile.name),
      node(doc, 'code', 'p2m-lockId', profile.version),
      release,
    )
    return slot
  }

  function renderLocks() {
    const base = findProfile('base', state.locked.base?.id)
    const selectedLoras = loraLocks().map(lock => findProfile('lora', lock.id)).filter(Boolean)
    locks.replaceChildren()
    if (!base && !selectedLoras.length) {
      locks.append(node(doc, 'span', 'p2m-lockEmpty', '尚未锁定。可从下方底模或 LoRA 档案中挑选。'))
      return
    }
    if (base) locks.append(renderLockSlot('base', base))
    for (const lora of selectedLoras) locks.append(renderLockSlot('lora', lora))
    if (base && !selectedLoras.length) {
      const preview = filterModels(state.models, { baseId: base.id, kind: 'lora' }).filter(model => model.available)
      const count = preview.length
      const hint = count
        ? `已锁底模 · ${base.familyLabel} · ${count} 个 LoRA 待选`
        : `已锁底模 · ${base.familyLabel} · 暂无可用 LoRA`
      locks.append(node(doc, 'span', 'p2m-lockHint', hint))
    }
    if (base) for (const lora of selectedLoras) {
      const status = compatibility(lora, base)
      const pair = node(doc, 'div', `p2m-pair p2m-tone--${status.status}`)
      pair.dataset.role = 'pair'
      append(pair,
        node(doc, 'span', 'p2m-pairLabel', multiLora ? `锁定组合 · ${lora.name}` : '锁定组合'),
        node(doc, 'strong', 'p2m-pairValue', status.label),
      )
      locks.append(pair)
    }
  }

  function badge(label, modifier = '') {
    return node(doc, 'span', `p2m-badge${modifier ? ` p2m-badge--${modifier}` : ''}`, label)
  }

  function fact(label, valueNode) {
    const row = node(doc, 'div', 'p2m-fact')
    const value = node(doc, 'dd', 'p2m-factValue')
    value.append(valueNode)
    append(row, node(doc, 'dt', 'p2m-factLabel', label), value)
    return row
  }

  function chips(values, emptyLabel, tone) {
    if (!values.length) return node(doc, 'span', 'p2m-none', emptyLabel)
    const list = node(doc, 'span', `p2m-chips${tone ? ` p2m-chips--${tone}` : ''}`)
    for (const value of values) list.append(node(doc, 'span', 'p2m-chip', value))
    return list
  }

  function knowledgeBlock(profile) {
    const knowledge = profile.knowledge
    if (!knowledge) return null
    const block = node(doc, 'section', 'p2m-knowledge')
    block.dataset.role = 'knowledge'
    block.setAttribute('aria-label', '档案知识详情')
    const head = node(doc, 'div', 'p2m-knowledgeHead')
    append(head,
      node(doc, 'span', 'p2m-knowledgeTitle', '档案知识'),
      node(doc, 'span', 'p2m-knowledgeScope', '仅作资料'),
    )
    const facts = node(doc, 'dl', 'p2m-knowledgeFacts')
    const add = (label, valueNode) => {
      const row = node(doc, 'div', 'p2m-knowledgeFact')
      const cell = node(doc, 'dd', 'p2m-knowledgeValue')
      cell.append(valueNode)
      append(row, node(doc, 'dt', 'p2m-knowledgeLabel', label), cell)
      facts.append(row)
    }
    if (knowledge.source.length) add('知识来源', chips(knowledge.source, '', 'source'))
    if (knowledge.role) add('用途', node(doc, 'span', 'p2m-knowledgeText', knowledge.role))
    if (knowledge.labels.length) add('知识标签', chips(knowledge.labels, '', 'knowledge'))
    if (knowledge.triggers.length) add('知识触发词', chips(knowledge.triggers, '', 'trigger'))
    if (knowledge.uses !== null) add('使用次数', node(doc, 'span', 'p2m-uses', `${shortNumber(knowledge.uses)} 次`))
    const range = authorRange(knowledge.min, knowledge.max)
    if (range) add('作者范围', node(doc, 'span', 'p2m-range', range))
    if (knowledge.confidence) add('可信度', node(doc, 'span', 'p2m-knowledgeText', knowledge.confidence))
    append(block, head, facts,
      node(doc, 'p', 'p2m-knowledgeBoundary', '档案元数据仅用于检索与展示，不改变锁定、绑定或执行参数。'),
    )
    return block
  }

  function authorBlock(profile) {
    const cardData = profile.authorCard
    if (!cardData) return null
    const block = node(doc, 'section', 'p2m-author')
    block.dataset.role = 'authorCard'
    block.setAttribute('aria-label', '作者资料')
    const head = node(doc, 'div', 'p2m-authorHead')
    append(head,
      node(doc, 'span', 'p2m-authorTitle', '作者资料'),
      node(doc, 'span', `p2m-authorBadge p2m-authorBadge--${cardData.match}`, cardData.match === 'exact' ? '版本匹配' : '上游参考'),
    )
    block.append(head)

    const meta = node(doc, 'div', 'p2m-authorMeta')
    if (cardData.title) meta.append(node(doc, 'strong', 'p2m-authorName', cardData.title))
    if (cardData.author) meta.append(node(doc, 'span', 'p2m-authorBy', `作者或发布方 ${cardData.author}`))
    if (cardData.version) meta.append(node(doc, 'span', 'p2m-authorVersion', `版本 ${cardData.version}`))
    if (meta.children.length) block.append(meta)

    const facts = node(doc, 'dl', 'p2m-authorFacts')
    const addFact = (label, valueNode) => {
      const row = node(doc, 'div', 'p2m-authorFact')
      const cell = node(doc, 'dd', 'p2m-authorFactValue')
      cell.append(valueNode)
      append(row, node(doc, 'dt', 'p2m-authorFactLabel', label), cell)
      facts.append(row)
    }
    if (cardData.summary) addFact('摘要', node(doc, 'span', 'p2m-authorText', cardData.summary))
    if (cardData.evidence) addFact('证据', node(doc, 'span', 'p2m-authorText', cardData.evidence))
    if (cardData.triggers.length) addFact('触发词', chips(cardData.triggers, '', 'author'))
    const range = authorRange(cardData.min, cardData.max)
    if (range) addFact('参考权重', node(doc, 'span', 'p2m-authorRange', `${range}（仅供参考，不覆盖本地参数）`))
    if (facts.children.length) block.append(facts)

    if (cardData.images.length) {
      const gallery = node(doc, 'div', 'p2m-authorGallery')
      gallery.append(node(doc, 'small', 'p2m-authorGalleryLabel', '公开展示图'))
      const strip = node(doc, 'div', 'p2m-authorImages')
      strip.dataset.role = 'authorImages'
      for (const image of cardData.images) {
        const figure = node(doc, 'figure', 'p2m-authorFigure')
        const preview = node(doc, 'img', 'p2m-authorImage')
        const localSource = `${AUTHOR_IMAGE_PREFIX}${image.key}`
        preview.src = localSource
        preview.setAttribute('src', localSource)
        preview.setAttribute('loading', 'lazy')
        preview.setAttribute('decoding', 'async')
        preview.alt = image.caption || '公开展示图'
        figure.append(preview)
        if (image.caption) figure.append(node(doc, 'figcaption', 'p2m-authorCaption', image.caption))
        strip.append(figure)
      }
      gallery.append(strip)
      block.append(gallery)
    }

    const foot = node(doc, 'div', 'p2m-authorFoot')
    if (cardData.source) {
      const link = node(doc, 'a', 'p2m-authorLink', '打开公开来源 ↗')
      link.href = cardData.source
      link.setAttribute('href', cardData.source)
      link.target = '_blank'
      link.setAttribute('target', '_blank')
      link.rel = 'noopener noreferrer'
      link.setAttribute('rel', 'noopener noreferrer')
      foot.append(link)
    }
    foot.append(node(doc, 'small', 'p2m-authorBoundary', cardData.match === 'upstream'
      ? '上游参考仅用于核对来源；不改变模型身份、本地参数或自动执行。'
      : '作者资料仅供核对；不改变模型身份、本地参数或自动执行。'))
    block.append(foot)
    return block
  }

  function compatBlock(note, status) {
    const block = node(doc, 'div', `p2m-compat p2m-tone--${status.status}`)
    const icon = node(doc, 'span', 'p2m-compatIcon')
    icon.setAttribute('aria-hidden', 'true')
    const copy = append(node(doc, 'div', 'p2m-compatCopy'),
      node(doc, 'span', 'p2m-compatLabel', note),
      node(doc, 'strong', 'p2m-compatValue', status.label),
    )
    append(block, icon, copy)
    return block
  }

  function lockButton(profile) {
    const locked = profile.kind === 'base'
      ? state.locked.base?.id === profile.id
      : hasLoraLock(profile.id)
    const blocker = lockBlocker(profile)
    const label = profile.kind === 'base'
      ? (locked ? '已锁定底模' : '锁定为底模')
      : (locked ? '已锁定此 LoRA' : '锁定此 LoRA')
    const button = node(doc, 'button', `p2m-lockButton${locked ? ' is-locked' : ''}`, profile.available ? label : '暂不可用')
    button.setAttribute('type', 'button')
    button.dataset.action = 'lock'
    button.dataset.kind = profile.kind
    button.dataset.modelId = profile.id
    button.disabled = Boolean(blocker) || locked
    button.setAttribute('aria-disabled', String(Boolean(blocker) || locked))
    if (!profile.available) button.textContent = '暂不可用'
    if (blocker && !locked) button.title = blocker
    if (locked) button.setAttribute('aria-pressed', 'true')
    return button
  }

  function lockBlocker(profile) {
    if (!onSelect) return '未提供候选回调，当前仅浏览档案'
    if (isProtectedAccelerator(profile)) return COMPAT_LABELS.protected
    const candidate = candidateOf(profile)
    if (!candidate) return '类型或架构未确认，不能作为锁定候选'
    if (profile.kind === 'base') {
      for (const lock of loraLocks()) {
        const lora = findProfile('lora', lock.id)
        if (!lora) continue
        const pair = compatibility(lora, profile)
        if (pair.blocking) return pair.label
      }
      return ''
    }
    if (state.locked.base) {
      const pair = compatibility(profile, findProfile('base', state.locked.base.id))
      if (pair.blocking) return pair.label
    } else {
      for (const lock of loraLocks()) {
        if (lock.id === profile.id) continue
        const existing = findProfile('lora', lock.id)
        if (!existing) continue
        if (!KNOWN_FAMILIES.has(existing.family) || !KNOWN_FAMILIES.has(profile.family)) return COMPAT_LABELS.unknown
        if (existing.family !== profile.family) return COMPAT_LABELS.mismatch
      }
    }
    return ''
  }

  function modelCard(profile, view) {
    const baseAnchor = findProfile('base', view.baseId)
    const loraAnchor = findProfile('lora', view.loraId)
    const lockedBase = findProfile('base', state.locked.base?.id)
    const locked = profile.kind === 'base'
      ? state.locked.base?.id === profile.id
      : hasLoraLock(profile.id)
    const card = node(doc, 'article', 'p2m-card')
    card.dataset.kind = profile.kind
    card.dataset.modelId = profile.id
    card.dataset.available = String(profile.available)
    card.dataset.locked = String(locked)
    card.setAttribute('aria-label', `${profile.kindLabel} ${profile.name}，${profile.familyLabel}${profile.available ? '' : '，不可用'}${locked ? '，已锁定' : ''}`)

    const top = node(doc, 'header', 'p2m-cardTop')
    const badges = node(doc, 'div', 'p2m-badges')
    append(badges, badge(profile.kindLabel, profile.kind), badge(profile.familyLabel, 'family'))
    if (!profile.available) badges.append(badge('不可用', 'unavailable'))
    if (locked) {
      const lockedBadge = badge('已锁定', 'locked')
      lockedBadge.dataset.role = 'lockedBadge'
      badges.append(lockedBadge)
    }
    top.append(badges, node(doc, 'span', `p2m-kindMark p2m-kindMark--${profile.kind}`, profile.kind === 'base' ? '基座' : profile.kind === 'lora' ? '适配' : '档案'))

    const name = node(doc, 'h3', 'p2m-name', profile.name)
    name.title = profile.name

    const version = node(doc, 'div', 'p2m-version')
    append(version,
      node(doc, 'span', 'p2m-versionLabel', '内容版本'),
      append(node(doc, 'span', 'p2m-fingerprintWrapper'),
        node(doc, 'code', 'p2m-fingerprint', profile.version),
        node(doc, 'span', 'p2m-sha', 'SHA-256'),
      ),
    )
    version.title = profile.id ? `完整内容指纹 ${profile.id}` : '缺少内容指纹'
    version.setAttribute('aria-label', `内容版本，SHA-256 ${profile.id || '无标识'}`)

    const facts = node(doc, 'dl', 'p2m-facts')
    append(facts,
      fact('来源', node(doc, 'span', `p2m-source p2m-source--${profile.source}`, profile.sourceLabel)),
      fact(`标签${profile.tags.length ? ` · ${profile.tags.length}` : ''}`, chips(profile.tags, '暂无标签')),
      fact(`触发词${profile.triggerWords.length ? ` · ${profile.triggerWords.length}` : ''}`, chips(profile.triggerWords, '未登记', 'trigger')),
    )

    const footer = node(doc, 'footer', 'p2m-cardFoot')
    if (profile.kind === 'lora') {
      footer.append(compatBlock(baseAnchor ? `对照底模 ${baseAnchor.name}` : 'LoRA 兼容性', profile.compatibility))
      if (locked && lockedBase && baseAnchor && lockedBase.id !== baseAnchor.id) {
        footer.append(node(doc, 'p', 'p2m-subtle', `已另锁底模：${lockedBase.name}。调整上方底模可核验组合。`))
      }
    } else if (profile.kind === 'base') {
      if (loraAnchor) footer.append(compatBlock(`对照 LoRA ${loraAnchor.name}`, compatibility(loraAnchor, profile)))
      else {
        const status = profile.available
          ? { status: 'provisional', label: '待选 LoRA · 尚未核验' }
          : { status: 'unavailable', label: '当前版本不可用' }
        footer.append(compatBlock('搭配核验', status))
      }
    } else {
      footer.append(compatBlock('档案类型', { status: 'unknown', label: '类型未识别 · 不可锁定' }))
    }
    if (profile.kind !== 'unknown') footer.append(lockButton(profile))
    const body = node(doc, 'div', 'p2m-cardBody')
    append(body, top, name, version, facts, knowledgeBlock(profile), authorBlock(profile))
    card.append(body, footer)
    return card
  }

  function emptyState(isEmptyLibrary) {
    const box = node(doc, 'div', 'p2m-empty')
    const art = node(doc, 'span', 'p2m-emptyArt')
    art.setAttribute('aria-hidden', 'true')
    append(art, node(doc, 'span', 'p2m-emptyLens'), node(doc, 'span', 'p2m-emptyHandle'))
    append(box, art,
      node(doc, 'h3', '', isEmptyLibrary ? '还没有模型档案' : '没有符合条件的档案'),
      node(doc, 'p', '', isEmptyLibrary
        ? '传入档案数据后，这里会显示版本、来源与架构兼容性。'
        : '试试调整名称关键词、架构，或清除已指定的底模与 LoRA。'),
    )
    if (!isEmptyLibrary) {
      const clear = node(doc, 'button', 'p2m-button p2m-button--quiet', '查看全部档案')
      clear.setAttribute('type', 'button')
      listener(clear, 'click', resetFilters, true)
      listener(clear, 'click', () => search.focus?.())
      box.append(clear)
    }
    return box
  }

  function renderResults() {
    const view = normalizeFilter(state.filters)
    const results = filterModels(state.models, view)
    const profiles = state.models
    grid.replaceChildren()
    summary.replaceChildren(
      node(doc, 'span', 'p2m-summaryMain', '显示 '),
      node(doc, 'strong', 'p2m-summaryCount', String(results.length)),
      node(doc, 'span', 'p2m-summaryMain', ` / 共 ${profiles.length} 份档案`),
    )
    const notes = []
    if (view.family !== 'all') notes.push(`架构 ${familyLabel(view.family)}`)
    if (view.baseId || view.loraId) notes.push('搭配视图只列出同架构且档案可用的候选')
    viewNote.textContent = notes.join(' · ')
    if (!results.length) {
      grid.append(emptyState(!profiles.length))
      return
    }
    for (const profile of results) grid.append(modelCard(profile, view))
  }

  function render() {
    if (!active) return
    renderControls()
    renderLocks()
    renderResults()
  }

  function revealFamily(family) {
    if (state.filters.family !== 'all' && state.filters.family !== family) state.filters.family = 'all'
  }

  function changeKind(kind) {
    state.filters.kind = kind
    say('')
    render()
  }

  function changeFamily() {
    state.filters.family = familySelect.value || 'all'
    for (const kind of ['base', 'lora']) {
      const key = kind === 'base' ? 'baseId' : 'loraId'
      const anchor = findProfile(kind, state.filters[key])
      if (state.filters.family !== 'all' && anchor && anchor.family !== state.filters.family) state.filters[key] = ''
    }
    say('')
    render()
  }

  function changeBase() {
    state.filters.baseId = baseSelect.value
    const anchor = findProfile('base', state.filters.baseId)
    if (anchor) revealFamily(anchor.family)
    say('')
    render()
  }

  function changeLora() {
    state.filters.loraId = loraSelect.value
    const anchor = findProfile('lora', state.filters.loraId)
    if (anchor) revealFamily(anchor.family)
    say('')
    render()
  }

  function resetFilters() {
    state.filters = { ...DEFAULT_FILTERS }
    say('')
    render()
  }

  function lock(kind, id) {
    if (!active) return
    const profile = findProfile(kind, id)
    if (!profile || (kind === 'base' ? state.locked.base?.id === profile.id : hasLoraLock(profile.id))) return
    const blocker = lockBlocker(profile)
    if (blocker) {
      say(blocker, 'error')
      return
    }
    const candidate = { kind: profile.kind, id: profile.id }
    try {
      onSelect?.({ ...candidate })
    } catch {
      say('未能锁定该候选，请稍后重试。', 'error')
      return
    }
    if (kind === 'base') state.locked.base = { id }
    else if (multiLora) setLoraLocks([...loraLocks(), { id }])
    else setLoraLocks([{ id }])
    if (multiLora) {
      // Keep the architecture filter while releasing base/LoRA anchor filters.
      // The locked slots above remain the source of truth, and compatible
      // candidates stay directly selectable without clearing filters.
      state.filters.family = profile.family
      state.filters.baseId = ''
      state.filters.loraId = ''
    } else if (kind === 'base') state.filters.baseId = id
    else state.filters.loraId = id
    revealFamily(profile.family)
    say(`已锁定${profile.kindLabel}：${profile.name}`, 'ok')
    render()
  }

  function release(kind, modelId) {
    if (!active) return
    if (multiLora) {
      const targetId = modelId || (kind === 'base' ? state.locked.base?.id : state.locked.lora?.id)
      const target = kind === 'base'
        ? (state.locked.base?.id === targetId ? state.locked.base : null)
        : loraLocks().find(item => item.id === targetId)
      const profile = target ? findProfile(kind, target.id) : null
      if (!profile) return
      const nextBase = kind === 'base' ? null : state.locked.base
      const nextLoras = kind === 'lora' ? loraLocks().filter(item => item.id !== target.id) : loraLocks()
      try {
        onSelect?.({kind, id: target.id, action: 'release'})
      } catch {
        say('未能解除锁定，请稍后重试。', 'error')
        return
      }
      state.locked.base = nextBase
      setLoraLocks(nextLoras)
      if (kind === 'base' && state.filters.baseId === profile.id) state.filters.baseId = ''
      if (kind === 'lora' && state.filters.loraId === profile.id) state.filters.loraId = ''
      say(state.locked.base || nextLoras.length ? `已解除${profile.kindLabel}锁定` : '已解除全部候选锁定', 'ok')
      render()
      return
    }
    const profile = findProfile(kind, state.locked[kind]?.id)
    if (!profile) return
    const otherKind = kind === 'base' ? 'lora' : 'base'
    const remaining = state.locked[otherKind]
    try {
      onSelect?.(remaining ? { kind: otherKind, id: remaining.id } : null)
    } catch {
      say('未能解除锁定，请稍后重试。', 'error')
      return
    }
    state.locked[kind] = null
    if (kind === 'lora') setLoraLocks([])
    if (kind === 'base' && state.filters.baseId === profile.id) state.filters.baseId = ''
    if (kind === 'lora' && state.filters.loraId === profile.id) state.filters.loraId = ''
    say(state.locked.base || state.locked.lora ? `已解除${profile.kindLabel}锁定` : '已解除全部候选锁定', 'ok')
    render()
  }

  for (const tab of tabs) listener(tab, 'click', () => changeKind(tab.dataset.kind))
  listener(search, 'input', () => {
    state.filters.query = search.value
    say('')
    render()
  })
  listener(familySelect, 'change', changeFamily)
  listener(baseSelect, 'change', changeBase)
  listener(loraSelect, 'change', changeLora)
  listener(reset, 'click', resetFilters)
  listener(locks, 'click', event => {
    const target = event?.target
    const button = target?.closest ? target.closest('[data-action="release"]') : null
    if (button) release(button.dataset.kind, button.dataset.modelId)
  })
  listener(grid, 'click', event => {
    const target = event?.target
    const button = target?.closest ? target.closest('[data-action="lock"]') : null
    if (button && !button.disabled) lock(button.dataset.kind, button.dataset.modelId)
  })

  function load(nextModels) {
    const seen = new Set()
    const previousLocks = {
      base: state.locked.base ? { ...state.locked.base } : null,
      lora: state.locked.lora ? { ...state.locked.lora } : null,
      loras: loraLocks().map(item => ({ ...item })),
    }
    state.models = (Array.isArray(nextModels) ? nextModels : [])
      .map((model, index) => {
        try {
          return modelProfile(model, index)
        } catch {
          return null
        }
      })
      .filter(profile => {
        if (!profile) return false
        const key = `${profile.kind}\u0000${profile.id}\u0000${profile.name}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
    if (multiLora) {
      const base = findProfile('base', state.locked.base?.id)
      state.locked.base = base && candidateOf(base) && onSelect ? { id: base.id } : null
      let family = state.locked.base ? base.family : ''
      const valid = loraLocks().filter(lock => {
        const lora = findProfile('lora', lock.id)
        if (!lora || !candidateOf(lora) || !onSelect) return false
        if (state.locked.base && compatibility(lora, base).blocking) return false
        if (!family) family = lora.family
        else if (lora.family !== family) return false
        return true
      })
      setLoraLocks(valid)
    } else {
      for (const kind of ['base', 'lora']) {
        const profile = findProfile(kind, state.locked[kind]?.id)
        if (!profile || !candidateOf(profile) || !onSelect) state.locked[kind] = null
      }
      const base = findProfile('base', state.locked.base?.id)
      const lora = findProfile('lora', state.locked.lora?.id)
      if (base && lora && compatibility(lora, base).blocking) state.locked.lora = null
      setLoraLocks(state.locked.lora ? [state.locked.lora] : [])
    }
    if (state.filters.baseId && !findProfile('base', state.filters.baseId)) state.filters.baseId = ''
    if (state.filters.loraId && !findProfile('lora', state.filters.loraId)) state.filters.loraId = ''
    if (state.filters.family !== 'all' && !state.models.some(model => model.family === state.filters.family)) state.filters.family = 'all'
    if (multiLora) {
      const currentIds = new Set(loraLocks().map(item => item.id))
      const droppedBase = Boolean(previousLocks.base && state.locked.base?.id !== previousLocks.base.id)
      const droppedLoras = previousLocks.loras.filter(item => !currentIds.has(item.id))
      if ((droppedBase || droppedLoras.length) && onSelect) {
        try {
          onSelect({kind: 'refresh'})
        } catch {
          say('已刷新档案，但未能通知候选锁定已失效。', 'error')
        }
      }
      return
    }
    const dropped = {
      base: Boolean(previousLocks.base && state.locked.base?.id !== previousLocks.base.id),
      lora: Boolean(previousLocks.lora && state.locked.lora?.id !== previousLocks.lora.id),
    }
    const invalidated = dropped.base || dropped.lora
    if (dropped.base && state.filters.baseId === previousLocks.base.id) state.filters.baseId = ''
    if (dropped.lora && state.filters.loraId === previousLocks.lora.id) state.filters.loraId = ''
    if (invalidated && onSelect) {
      const remaining = state.locked.base ? { kind: 'base', id: state.locked.base.id }
        : state.locked.lora ? { kind: 'lora', id: state.locked.lora.id } : null
      try {
        onSelect(remaining)
      } catch {
        say('已刷新档案，但未能通知候选锁定已失效。', 'error')
      }
    }
  }

  const controller = {
    setModels(nextModels) {
      if (!active) return
      load(nextModels)
      render()
    },
    setSelection(selection = {}) {
      if (!active) return false
      const baseId = typeof selection?.baseId === 'string' ? selection.baseId : ''
      const ids = Array.isArray(selection?.loras)
        ? selection.loras.map(item => typeof item === 'string' ? item : item?.id).filter(Boolean)
        : selection?.loraId ? [selection.loraId] : []
      const uniqueIds = [...new Set(ids)]
      if (!multiLora && uniqueIds.length > 1) return false
      const base = baseId ? findProfile('base', baseId) : null
      if (baseId && (!base || !candidateOf(base))) return false
      const loras = []
      for (const id of uniqueIds) {
        const lora = findProfile('lora', id)
        if (!lora || !candidateOf(lora)) return false
        if (base && compatibility(lora, base).blocking) return false
        loras.push(lora)
      }
      if (loras.some(lora => loras.some(other => other !== lora && other.family !== lora.family))) return false
      state.locked.base = base ? {id: base.id} : null
      setLoraLocks(loras.map(lora => ({id: lora.id})))
      if (multiLora) {
        state.filters.baseId = ''
        state.filters.loraId = ''
        if (base) state.filters.family = base.family
        else if (loras.length) state.filters.family = loras[0].family
      } else {
        if (base) {
          state.filters.baseId = base.id
          state.filters.family = base.family
        } else if (state.filters.baseId) {
          state.filters.baseId = ''
        }
        if (loras.length) state.filters.loraId = loras[0].id
        else if (state.filters.loraId) state.filters.loraId = ''
      }
      render()
      return true
    },
    setFilters(nextFilters = {}) {
      if (!active) return
      const patch = nextFilters && typeof nextFilters === 'object' && !Array.isArray(nextFilters) ? nextFilters : {}
      const next = normalizeFilter(state.filters)
      if (own(patch, 'kind')) next.kind = ['all', 'base', 'lora'].includes(patch.kind) ? patch.kind : 'all'
      if (own(patch, 'family')) next.family = text(patch.family).toLowerCase() || 'all'
      if (own(patch, 'baseId')) next.baseId = text(patch.baseId)
      if (own(patch, 'loraId')) next.loraId = text(patch.loraId)
      if (own(patch, 'query')) {
        next.query = text(patch.query).toLowerCase().split(/\s+/).filter(Boolean).join(' ')
      }
      state.filters = {
        kind: next.kind, family: next.family,
        baseId: findProfile('base', next.baseId) ? next.baseId : '',
        loraId: findProfile('lora', next.loraId) ? next.loraId : '',
        query: next.query,
      }
      render()
    },
    getState() {
      const view = normalizeFilter(state.filters)
      return {
        filters: { kind: view.kind, family: view.family, baseId: view.baseId, loraId: view.loraId, query: view.query },
        locked: multiLora
          ? {
              base: state.locked.base ? { ...state.locked.base } : null,
              lora: state.locked.lora ? { ...state.locked.lora } : null,
              loras: loraLocks().map(item => ({ ...item })),
            }
          : { base: state.locked.base ? { ...state.locked.base } : null, lora: state.locked.lora ? { ...state.locked.lora } : null },
        visibleIds: filterModels(state.models, state.filters).map(model => model.id),
      }
    },
    unmount() {
      if (!active) return
      active = false
      onSelect = undefined
      container.replaceChildren()
    },
  }
  Object.defineProperties(controller, {
    element: { enumerable: true, value: root },
    onSelect: {
      enumerable: false,
      get: () => onSelect,
      set: value => {
        if (value != null && typeof value !== 'function') throw new TypeError('onSelect 必须是函数')
        if (!active) return
        onSelect = value
        if (!value) {
          state.locked.base = null
          state.locked.lora = null
          state.locked.loras = []
        }
        render()
      },
    },
  })

  load(models)
  renderControls()
  renderLocks()
  renderResults()
  container.replaceChildren(root)
  return controller
}
