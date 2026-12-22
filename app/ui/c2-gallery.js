(function (global) {
  'use strict'

  const FAVORITES_KEY = 'studio.c2.favorites.v1'
  const VERDICTS_KEY = 'c2:gallery-verdicts-v1'
  const PAGE_SIZE = 24
  const FETCH_LIMIT = 60
  const MAX_INDEX_PAGES = 50
  const SHA256 = /^[0-9a-f]{64}$/
  const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
  const remoteFavoriteOverrides = new Map()
  let favoriteGuardInstalled = false
  const TRUSTED_IMAGE_ROUTES = new Set(['gallery-image', 'upscale-image', 'image', 'reference', 'author-image'])
  const FILTERS = [
    { id: 'all', label: '全部', icon: 'layout-grid' },
    { id: 'daily', label: '日常', icon: 'sun' },
    { id: 'experiment', label: '实验', icon: 'flask-conical' },
    { id: 'pending', label: '待选', icon: 'scan-search' },
    { id: 'favorites', label: '收藏', icon: 'star' },
  ]
  const SOURCE_LABELS = Object.freeze({
    comfy: 'Comfy',
    studio: 'Studio',
    experiment: '实验',
    legacy: '历史资料',
    task: '任务历史',
  })
  const SECTION_LABELS = Object.freeze({ daily: '日常', experiment: '实验' })
  const VERDICTS = Object.freeze([
    { id: 'rejected', label: '淘汰', key: '1' },
    { id: 'kept', label: '保留' },
    { id: 'adopted', label: '采用', key: '3' },
  ])
  const VERDICT_LABELS = Object.freeze({
    adopted: '采用',
    kept: '保留',
    rejected: '淘汰',
    pending: '待选',
  })
  VERDICTS[1].key = '2'
  const VIEW_COPY = Object.freeze({
    gallery: {
      kicker: '本机作品索引',
      title: '作品库',
      description: '集中查看日常、实验、待选和收藏作品，图片均来自本机受信接口。',
    },
    pending: {
      kicker: '待处理作品',
      title: '待选作品',
      description: '处理任务历史与作品库中的待选条目，可保留、评价或设为当前预览。',
    },
    reference: {
      kicker: '创作参考',
      title: '选择参考图',
      description: '从真实历史作品中选择参考图，确认后自动返回创作区。',
    },
  })

  function apiBridge() {
    return global.B && typeof global.B === 'object' ? global.B : {}
  }

  function stateObject() {
    if (!global.S || typeof global.S !== 'object' || Array.isArray(global.S)) global.S = {}
    return global.S
  }

  function actionsObject() {
    return global.U && typeof global.U === 'object' ? global.U : {}
  }

  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  function cleanText(value, limit = 4000) {
    if (typeof value !== 'string' && typeof value !== 'number') return ''
    const raw = String(value).normalize('NFC').replace(/\0/g, '')
    const cleaned = raw
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ' ')
      .trim()
    return cleaned.length > limit ? cleaned.slice(0, limit).trimEnd() : cleaned
  }

  function shortText(value, limit = 72) {
    const text = cleanText(value, Math.max(limit * 2, 160)).replace(/\s+/g, ' ')
    return text.length > limit ? text.slice(0, limit).trimEnd() + '…' : text
  }

  function safeId(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return ''
    const text = String(value).trim()
    if (!text || text.length > 512 || CONTROL.test(text)) return ''
    return text
  }

  function finiteNumber(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim() && value.length <= 32) {
      const number = Number(value)
      if (Number.isFinite(number)) return number
    }
    return null
  }

  function positiveNumber(value) {
    const number = finiteNumber(value)
    return number !== null && number > 0 ? number : null
  }

  function safeError(value) {
    const raw = typeof value === 'string' ? value : value && value.message
    const text = cleanText(raw, 240)
    if (!text || /[\\/]/.test(text) || /^[a-z]:/i.test(text) || /[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
      return '作品库请求失败'
    }
    return text
  }

  function uniqueStrings(values) {
    const output = []
    const seen = new Set()
    for (const value of values) {
      const id = safeId(value)
      if (!id || seen.has(id)) continue
      seen.add(id)
      output.push(id)
    }
    return output
  }

  function node(tag, className, text) {
    const element = document.createElement(tag)
    if (className) element.className = className
    if (text !== undefined && text !== null) element.textContent = String(text)
    return element
  }

  function button(text, className, handler) {
    const element = node('button', className, text)
    element.type = 'button'
    if (typeof handler === 'function') element.addEventListener('click', handler)
    return element
  }

  function icon(name) {
    const wrap = node('span', 'c2g-icon')
    wrap.setAttribute('aria-hidden', 'true')
    const lucide = global.lucide
    const pascal = String(name || '')
      .split('-')
      .filter(Boolean)
      .map(part => part.charAt(0).toUpperCase() + part.slice(1))
      .join('')
    const definition = lucide && lucide.icons ? lucide.icons[pascal] : null
    if (definition && typeof lucide.createElement === 'function') {
      try {
        wrap.append(lucide.createElement(definition))
        return wrap
      } catch {}
    }
    const fallback = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    fallback.setAttribute('viewBox', '0 0 24 24')
    fallback.setAttribute('fill', 'none')
    fallback.setAttribute('stroke', 'currentColor')
    fallback.setAttribute('stroke-width', '1.8')
    const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
    circle.setAttribute('cx', '12')
    circle.setAttribute('cy', '12')
    circle.setAttribute('r', '7')
    fallback.append(circle)
    wrap.append(fallback)
    return wrap
  }

  function iconButton(label, iconName, className, handler) {
    const element = button('', className || 'c2g-btn', handler)
    element.setAttribute('aria-label', label)
    element.title = label
    element.append(icon(iconName), node('span', '', label))
    return element
  }

  function badge(text, variant) {
    return node('span', 'c2g-badge' + (variant ? ' c2g-badge--' + variant : ''), text)
  }

  function compactRatio(width, height) {
    const w = positiveNumber(width)
    const h = positiveNumber(height)
    if (w === null || h === null) return 0
    return Math.max(0.55, Math.min(2.4, w / h))
  }

  function imageRatio(item) {
    const meta = item && item.meta ? item.meta : {}
    return compactRatio(meta.width, meta.height) || 4 / 3
  }

  function cardTitle(item) {
    return shortText(item && item.title ? item.title : '', 22) || '未命名作品'
  }

  function shortcutLegend() {
    const legend = node('div', 'c2g-shortcut-legend')
    legend.setAttribute('aria-hidden', 'true')
    for (const verdict of VERDICTS) {
      const entry = node('span', '')
      entry.append(node('kbd', '', verdict.key), node('span', '', verdict.label))
      legend.append(entry)
    }
    return legend
  }

  function trustedImageSrc(raw) {
    if (typeof raw !== 'string') return ''
    const value = raw.trim()
    if (!value || value.length > 2048 || CONTROL.test(value)) return ''
    try {
      const baseHref = global.location && global.location.href
        ? global.location.href
        : 'http://localhost/plugins/dsh-studio/index.html'
      const base = new URL(baseHref)
      const parsed = new URL(value, base)
      if (parsed.origin !== base.origin) return ''
      const route = parsed.pathname.split('/').filter(Boolean).pop() || ''
      if (!TRUSTED_IMAGE_ROUTES.has(route)) return ''
      if (route === 'gallery-image' || route === 'upscale-image' || route === 'author-image') {
        if (!SHA256.test(parsed.searchParams.get('id') || parsed.searchParams.get('key') || '')) return ''
      } else if (!parsed.searchParams.get('id')) {
        return ''
      }
      return value
    } catch {
      return ''
    }
  }

  function imageSrc(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return ''
    const bridge = apiBridge()
    if (typeof bridge.image === 'function') {
      try {
        const value = bridge.image(raw)
        return typeof value === 'string' ? value : ''
      } catch {
        return ''
      }
    }
    return trustedImageSrc(raw)
  }

  function srcId(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return ''
    try {
      const baseHref = global.location && global.location.href
        ? global.location.href
        : 'http://localhost/plugins/dsh-studio/index.html'
      const parsed = new URL(raw.trim(), baseHref)
      return safeId(parsed.searchParams.get('id') || '')
    } catch {
      return ''
    }
  }

  function galleryImageUrl(id) {
    return typeof id === 'string' && SHA256.test(id) ? 'gallery-image?id=' + encodeURIComponent(id) : ''
  }

  function normalizeLoras(value, weightKey) {
    if (!Array.isArray(value)) return []
    const output = []
    for (const raw of value) {
      if (!isRecord(raw) || output.length >= 32) continue
      const name = cleanText(raw.name || raw.lora || raw.id || '', 200)
      if (!name) continue
      const strength = finiteNumber(
        raw[weightKey] ?? raw.strength ?? raw.weight ?? raw.strength_model ?? raw.strengthModel,
      )
      output.push({ name, weight: strength })
    }
    return output
  }

  function normalizeSeedValue(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim().length <= 64) {
      const seed = cleanText(value, 64)
      return seed || null
    }
    return null
  }

  function flexibleText(value, limit = 240) {
    if (typeof value === 'string' || typeof value === 'number') return cleanText(value, limit)
    if (!isRecord(value)) return ''
    for (const key of ['id', 'name', 'label', 'title', 'template', 'workflowId', 'type', 'source', 'value']) {
      const candidate = value[key]
      if (typeof candidate === 'string' || typeof candidate === 'number') {
        const text = cleanText(candidate, limit)
        if (text) return text
      }
    }
    return ''
  }

  function mergeMeta(...values) {
    const output = {}
    for (const value of values) {
      if (!isRecord(value)) continue
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined || item === null || item === '') continue
        if (key === 'loras') {
          if (Array.isArray(item) && item.length) output.loras = item.map(lora => ({ ...lora }))
          continue
        }
        output[key] = item
      }
    }
    return output
  }

  function normalizeMeta(raw) {
    if (!isRecord(raw)) return {}
    const meta = {}
    const workflowObject = isRecord(raw.workflow) ? raw.workflow : null
    const prompt = cleanText(raw.prompt ?? raw.finalPrompt ?? raw.effectivePrompt ?? '', 16000)
    const negative = cleanText(raw.negative ?? raw.negativePrompt ?? raw.negative_prompt ?? '', 8000)
    const base = flexibleText(raw.base ?? raw.baseName ?? raw.baseModel, 240)
    const workflow = flexibleText(raw.workflow ?? raw.workflowId ?? raw.workflowName, 240)
    const workflowHash = flexibleText(
      raw.workflowHash
        ?? raw.workflow_hash
        ?? raw.workflowVersion
        ?? (workflowObject && (workflowObject.workflowHash || workflowObject.hash || workflowObject.version)),
      160,
    )
    const sampler = flexibleText(raw.sampler ?? raw.sampler_name, 120)
    const seed = normalizeSeedValue(raw.seed)
    const steps = positiveNumber(raw.steps ?? raw.step)
    const cfg = finiteNumber(raw.cfg ?? raw.cfgScale ?? raw.cfg_scale)
    const width = positiveNumber(raw.width)
    const height = positiveNumber(raw.height)
    const loras = normalizeLoras(raw.loras, 'strength')
    const source = flexibleText(raw.source ?? raw.renderSource ?? raw.generationSource, 240)
    const parentImageId = safeId(raw.parentImageId ?? raw.parent_image_id ?? raw.parentId ?? '')
    if (prompt) meta.prompt = prompt
    if (negative) meta.negative = negative
    if (base) meta.base = base
    if (workflow) meta.workflow = workflow
    if (workflowHash) meta.workflowHash = workflowHash
    if (sampler) meta.sampler = sampler
    if (seed !== null && seed !== '') meta.seed = seed
    if (steps !== null) meta.steps = steps
    if (cfg !== null) meta.cfg = cfg
    if (width !== null) meta.width = width
    if (height !== null) meta.height = height
    if (loras.length) meta.loras = loras
    if (source) meta.source = source
    if (parentImageId) meta.parentImageId = parentImageId
    return meta
  }

  function metaFromConfig(config, fallback = {}) {
    return mergeMeta(normalizeMeta(fallback), normalizeMeta(config))
  }

  function configFromMeta(meta) {
    if (!isRecord(meta)) return null
    const config = {}
    if (meta.prompt) config.prompt = meta.prompt
    if (meta.negative) config.negative = meta.negative
    if (meta.base) config.base = meta.base
    if (meta.workflow) config.workflow = meta.workflow
    if (meta.sampler) config.sampler = meta.sampler
    if (meta.seed !== undefined) config.seed = String(meta.seed)
    if (meta.steps !== undefined) config.steps = meta.steps
    if (meta.cfg !== undefined) config.cfg = meta.cfg
    if (meta.width !== undefined) config.width = meta.width
    if (meta.height !== undefined) config.height = meta.height
    if (Array.isArray(meta.loras) && meta.loras.length) {
      config.loras = meta.loras.map(item => ({ name: item.name, weight: item.weight }))
    }
    return Object.keys(config).length ? config : null
  }

  function taskAliases(raw, src) {
    const config = isRecord(raw.config) ? raw.config : {}
    const aliases = [
      raw.id,
      raw.imageId,
      raw.image_id,
      raw.taskId,
      config.imageId,
      config.image_id,
      config.jobId,
      srcId(src),
    ]
    if (raw.jobId && raw.imageId) aliases.push(raw.jobId + ':' + raw.imageId)
    if (raw.jobId && raw.image_id) aliases.push(raw.jobId + ':' + raw.image_id)
    return uniqueStrings(aliases)
  }

  function normalizeTask(raw, index) {
    if (!isRecord(raw)) return null
    const id = safeId(raw.id ?? raw.imageId ?? raw.image_id ?? '')
    if (!id) return null
    const src = trustedImageSrc(raw.src || raw.url || '')
    const config = isRecord(raw.config) ? raw.config : null
    const record = isRecord(raw.renderRecord) ? raw.renderRecord : null
    const legacyMeta = normalizeMeta({
      prompt: raw.original || raw.effective || '',
      base: raw.base || '',
      workflow: raw.workflow || '',
      workflowHash: raw.workflowHash || '',
      seed: raw.seed,
      steps: raw.steps,
      cfg: raw.cfg,
      sampler: raw.sampler || raw.sampler_name || '',
      width: raw.width,
      height: raw.height,
      loras: raw.loras,
      negative: raw.negative || '',
      source: raw.source || '',
      parentImageId: raw.parentImageId ?? raw.parentId ?? '',
    })
    const configMeta = normalizeMeta(config || {})
    const recordMeta = normalizeMeta(record || {})
    const meta = mergeMeta(legacyMeta, configMeta, recordMeta)
    if (record) {
      const recordFields = [
        ['prompt', 'prompt'],
        ['negative', 'negative'],
        ['base', 'base'],
        ['loras', 'loras'],
        ['steps', 'steps'],
        ['cfg', 'cfg'],
        ['sampler', 'sampler'],
        ['width', 'width'],
        ['height', 'height'],
        ['workflow', 'workflow'],
        ['workflowHash', 'workflowHash'],
        ['source', 'source'],
        ['parentImageId', 'parentImageId'],
        ['seed', 'seed'],
      ]
      for (const [recordKey, metaKey] of recordFields) {
        if (!Object.prototype.hasOwnProperty.call(record, recordKey)) continue
        if (recordMeta[metaKey] !== undefined) continue
        delete meta[metaKey]
      }
      if (
        (Object.prototype.hasOwnProperty.call(record, 'parentImageId')
          || Object.prototype.hasOwnProperty.call(record, 'parentId'))
        && recordMeta.parentImageId === undefined
      ) {
        delete meta.parentImageId
      }
    }
    const actualSeed = normalizeSeedValue(raw.seed)
    if (actualSeed !== null) meta.seed = actualSeed
    const prompt = meta.prompt || ''
    const createdAtValue = finiteNumber(raw.createdAt ?? raw.at ?? (config && config.createdAt))
    const createdAt = createdAtValue !== null && createdAtValue >= 0 ? Math.floor(createdAtValue) : 0
    const lab = raw.lab === true
      || raw.section === 'experiment'
      || Boolean(config && (config.section === 'experiment' || config.lab === true))
    const imageId = safeId(raw.imageId ?? raw.image_id ?? (config && (config.imageId || config.image_id)) ?? '')
    return {
      kind: 'task',
      id,
      taskId: id,
      imageId,
      studioId: imageId || id,
      jobId: safeId(raw.jobId ?? (config && config.jobId) ?? ''),
      section: lab ? 'experiment' : 'daily',
      originSections: [lab ? 'experiment' : 'daily'],
      galleryIds: [],
      source: 'task',
      sources: ['task'],
      title: cleanText(raw.title, 160) || shortText(prompt, 60) || '未命名作品',
      src,
      config,
      meta,
      original: cleanText(raw.original || '', 4000),
      effective: cleanText(raw.effective || '', 4000),
      parentId: safeId(
        raw.parentId
          ?? raw.parentImageId
          ?? (record && record.parentImageId)
          ?? (config && config.parentImageId)
          ?? '',
      ),
      roundLog: Array.isArray(raw.roundLog) ? raw.roundLog.slice(0, 24).map(item => cleanText(item, 200)).filter(Boolean) : [],
      fav: raw.fav === true,
      trash: raw.trash === true,
      pending: raw.pending === true,
      lab,
      project: cleanText(raw.project ?? (config && config.project) ?? '', 120),
      projectKind: cleanText(raw.projectKind ?? '', 24),
      isOverview: raw.isOverview === true,
      pinnedCover: raw.pinnedCover === true,
      feedback: cleanText(raw.feedback || raw.review || '', 200),
      manualVerdict: '',
      createdAt,
      aliases: taskAliases(raw, src),
      task: raw,
      index,
    }
  }

  function normalizeRemote(raw, index) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || !SHA256.test(raw.id)) return null
    const rawMeta = isRecord(raw.meta) ? raw.meta : {}
    const meta = mergeMeta(
      normalizeMeta(rawMeta),
      normalizeMeta(isRecord(rawMeta.renderRecord) ? rawMeta.renderRecord : {}),
      normalizeMeta(isRecord(raw.renderRecord) ? raw.renderRecord : {}),
    )
    const actualSeed = normalizeSeedValue(raw.seed)
    if (actualSeed !== null) meta.seed = actualSeed
    const imageId = safeId(raw.imageId ?? raw.image_id ?? '')
    const jobId = safeId(raw.jobId ?? '')
    const aliases = uniqueStrings([
      raw.id,
      imageId,
      jobId && imageId ? jobId + ':' + imageId : '',
      jobId && imageId ? jobId + '/' + imageId : '',
    ])
    const sources = Array.isArray(raw.sources)
      ? raw.sources.map(item => cleanText(item, 40)).filter(Boolean).slice(0, 8)
      : []
    const source = flexibleText(raw.source, 40) || sources[0] || meta.source || ''
    const section = raw.section === 'experiment' ? 'experiment' : 'daily'
    const prompt = meta.prompt || ''
    const created = finiteNumber(raw.createdAt)
    const manualVerdict = typeof raw.manualVerdict === 'string' && VERDICT_LABELS[raw.manualVerdict]
      ? raw.manualVerdict
      : ''
    return {
      kind: 'remote',
      id: raw.id,
      taskId: '',
      imageId,
      studioId: imageId,
      jobId,
      section,
      originSections: [section],
      galleryIds: [raw.id],
      source,
      sources: sources.length ? sources : source ? [source] : [],
      title: shortText(prompt, 60) || '作品 ' + raw.id.slice(0, 8),
      src: galleryImageUrl(raw.id),
      config: null,
      meta,
      feedback: cleanText(raw.feedback, 200),
      manualVerdict,
      createdAt: created !== null && created >= 0 ? Math.floor(created) : 0,
      pending: manualVerdict === 'pending' || /^pending(?:\b|:)/i.test(cleanText(raw.feedback, 200)),
      fav: false,
      trash: false,
      lab: section === 'experiment',
      project: cleanText(raw.project ?? rawMeta.project ?? '', 120),
      projectKind: cleanText(raw.projectKind ?? '', 24),
      isOverview: raw.isOverview === true,
      pinnedCover: raw.pinnedCover === true,
      aliases,
      task: null,
      index,
    }
  }

  function workKeys(item) {
    if (!item) return []
    const keys = []
    if (item.kind === 'remote' || (Array.isArray(item.galleryIds) && item.galleryIds.length)) {
      keys.push(item.id)
      for (const id of item.galleryIds || []) keys.push(id)
    }
    const studio = safeId(item.studioId || item.imageId || (item.kind === 'task' ? item.id : ''))
    if (studio) keys.push(studio)
    return uniqueStrings(keys)
  }

  function mergeItem(remote, task) {
    if (!remote) return task
    if (!task) return remote
    const meta = mergeMeta(task.meta, remote.meta)
    const originSections = uniqueStrings([
      ...(remote.originSections || [remote.section]),
      ...(task.originSections || [task.section]),
    ])
    const galleryIds = uniqueStrings([...(remote.galleryIds || []), remote.id, ...(task.galleryIds || [])])
    const manualVerdict = remote.manualVerdict || task.manualVerdict || ''
    return {
      ...remote,
      taskId: task.taskId,
      task: task.task,
      title: task.title || remote.title,
      src: remote.src || task.src,
      config: task.config || null,
      meta,
      fav: task.fav,
      pending: manualVerdict === 'pending' || (manualVerdict ? false : Boolean(remote.pending || task.pending)),
      trash: Boolean(task.trash),
      lab: originSections.includes('experiment'),
      originSections,
      galleryIds,
      feedback: remote.feedback || task.feedback,
      createdAt: remote.createdAt || task.createdAt || 0,
      aliases: uniqueStrings([
        ...(remote.aliases || []),
        ...(task.aliases || []),
        remote.id,
        remote.imageId,
        task.id,
        task.imageId,
        ...galleryIds,
      ]),
      imageId: remote.imageId || task.imageId || '',
      jobId: remote.jobId || task.jobId || '',
      studioId: remote.studioId || task.studioId || task.imageId || task.id || '',
      manualVerdict,
      original: task.original || '',
      effective: task.effective || '',
      parentId: task.parentId || remote.parentId || '',
      project: remote.project || task.project || '',
      projectKind: remote.projectKind || task.projectKind || '',
      isOverview: Boolean(remote.isOverview || task.isOverview),
      pinnedCover: Boolean(remote.pinnedCover || task.pinnedCover),
      roundLog: task.roundLog || [],
    }
  }

  function combineItems(first, second) {
    if (!first) return second
    if (!second) return first
    const remote = first.kind === 'remote' ? first : second.kind === 'remote' ? second : null
    const task = first.kind === 'task' ? first : second.kind === 'task' ? second : null
    if (remote && task) return mergeItem(remote, task)
    const primary = remote || first
    const secondary = primary === first ? second : first
    const originSections = uniqueStrings([
      ...(primary.originSections || [primary.section]),
      ...(secondary.originSections || [secondary.section]),
    ])
    const galleryIds = uniqueStrings([
      ...(primary.galleryIds || []),
      ...(secondary.galleryIds || []),
      SHA256.test(primary.id || '') ? primary.id : '',
      SHA256.test(secondary.id || '') ? secondary.id : '',
    ])
    const manualVerdict = primary.manualVerdict || secondary.manualVerdict || ''
    return {
      ...primary,
      kind: remote ? 'remote' : primary.kind,
      id: remote ? remote.id : primary.id,
      taskId: primary.taskId || secondary.taskId || '',
      task: primary.task || secondary.task || null,
      title: primary.title || secondary.title,
      src: primary.src || secondary.src,
      config: primary.config || secondary.config || null,
      meta: mergeMeta(secondary.meta, primary.meta),
      fav: Boolean(primary.fav || secondary.fav),
      pending: manualVerdict === 'pending' || (manualVerdict ? false : Boolean(primary.pending || secondary.pending)),
      trash: Boolean(primary.trash || secondary.trash),
      lab: originSections.includes('experiment'),
      originSections,
      galleryIds,
      sources: uniqueStrings([
        ...(primary.sources || [primary.source]),
        ...(secondary.sources || [secondary.source]),
      ]),
      feedback: primary.feedback || secondary.feedback || '',
      manualVerdict,
      createdAt: Math.max(primary.createdAt || 0, secondary.createdAt || 0),
      aliases: uniqueStrings([
        ...(primary.aliases || []),
        ...(secondary.aliases || []),
        primary.id,
        secondary.id,
        primary.imageId,
        secondary.imageId,
        ...galleryIds,
      ]),
      imageId: primary.imageId || secondary.imageId || '',
      jobId: primary.jobId || secondary.jobId || '',
      studioId: primary.studioId || secondary.studioId || secondary.imageId || primary.imageId || primary.id || '',
      original: primary.original || secondary.original || '',
      effective: primary.effective || secondary.effective || '',
      parentId: primary.parentId || secondary.parentId || '',
      project: primary.project || secondary.project || '',
      projectKind: primary.projectKind || secondary.projectKind || '',
      isOverview: Boolean(primary.isOverview || secondary.isOverview),
      pinnedCover: Boolean(primary.pinnedCover || secondary.pinnedCover),
      roundLog: (primary.roundLog && primary.roundLog.length ? primary.roundLog : secondary.roundLog) || [],
    }
  }

  function mergeByWorkKey(items) {
    const output = []
    const indexByKey = new Map()
    for (const candidate of items || []) {
      if (!candidate) continue
      const matched = new Set()
      for (const key of workKeys(candidate)) {
        if (indexByKey.has(key)) matched.add(indexByKey.get(key))
      }
      let index
      if (!matched.size) {
        index = output.length
        output.push(candidate)
      } else {
        index = Math.min(...matched)
        let combined = output[index]
        for (const other of matched) {
          if (other === index || !output[other]) continue
          combined = combineItems(combined, output[other])
          output[other] = null
        }
        combined = combineItems(combined, candidate)
        output[index] = combined
      }
      for (const key of workKeys(output[index])) indexByKey.set(key, index)
    }
    return output.filter(Boolean)
  }

  function deduplicateItems(items) {
    return mergeByWorkKey(items)
  }

  function mergeCollections(remoteItems, tasks) {
    const combined = mergeByWorkKey([...(remoteItems || []), ...(tasks || [])])
    const items = combined.filter(item => item.kind === 'remote')
    const taskOnly = combined.filter(item => item.kind !== 'remote' && !item.trash)
    return { items, taskOnly }
  }

  function readFavorites() {
    try {
      const raw = global.localStorage && global.localStorage.getItem(FAVORITES_KEY)
      if (!raw) return new Set()
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return new Set()
      return new Set(parsed.map(safeId).filter(Boolean).slice(0, 2000))
    } catch {
      return new Set()
    }
  }

  function writeFavorites(list) {
    try {
      if (!global.localStorage) return false
      global.localStorage.setItem(FAVORITES_KEY, JSON.stringify(uniqueStrings(list).slice(0, 2000)))
      return true
    } catch {
      return false
    }
  }

  function readLocalVerdicts() {
    const output = {}
    try {
      const raw = global.localStorage && global.localStorage.getItem(VERDICTS_KEY)
      if (!raw) return output
      const parsed = JSON.parse(raw)
      const source = isRecord(parsed) && isRecord(parsed.items) ? parsed.items : parsed
      if (!isRecord(source)) return output
      for (const [id, value] of Object.entries(source)) {
        const key = safeId(id)
        const verdict = isRecord(value) ? value.verdict : value
        if (key && VERDICT_LABELS[verdict]) output[key] = verdict
      }
    } catch {}
    return output
  }

  function writeLocalVerdicts(values) {
    try {
      if (!global.localStorage) return false
      const items = {}
      const entries = Object.entries(isRecord(values) ? values : {})
        .map(([id, value]) => {
          const key = safeId(id)
          const verdict = isRecord(value) ? value.verdict : value
          const at = isRecord(value) && Number.isFinite(value.at) ? value.at : Date.now()
          return key && VERDICT_LABELS[verdict] ? [key, { verdict, at }] : null
        })
        .filter(Boolean)
        .sort((left, right) => right[1].at - left[1].at)
        .slice(0, 2000)
      for (const [key, value] of entries) items[key] = value
      global.localStorage.setItem(VERDICTS_KEY, JSON.stringify({ version: 1, items }))
      return true
    } catch {
      return false
    }
  }

  function localVerdictKey(item) {
    if (!item) return ''
    return safeId(item.studioId || item.imageId || (item.kind === 'task' ? item.id : ''))
  }

  function verdictOf(item) {
    if (!item) return ''
    return VERDICT_LABELS[item.manualVerdict] ? item.manualVerdict : ''
  }

  function applyLocalVerdicts(items, localVerdicts) {
    for (const item of items) {
      if (!item || item.manualVerdict || item.kind !== 'task') continue
      const saved = localVerdicts[localVerdictKey(item)]
      if (!VERDICT_LABELS[saved]) continue
      item.manualVerdict = saved
      item.pending = saved === 'pending'
    }
    return items
  }

  function rememberLocalVerdict(item, verdict) {
    const key = localVerdictKey(item)
    if (!key || !VERDICT_LABELS[verdict]) return false
    const current = readLocalVerdicts()
    current[key] = { verdict, at: Date.now() }
    return writeLocalVerdicts(current)
  }

  function applyFavoriteOverrides() {
    if (!remoteFavoriteOverrides.size) return false
    const current = readFavorites()
    let changed = false
    for (const [id, desired] of remoteFavoriteOverrides) {
      const key = safeId(id)
      if (!key) continue
      if (desired && !current.has(key)) {
        current.add(key)
        changed = true
      } else if (!desired && current.has(key)) {
        current.delete(key)
        changed = true
      }
    }
    return changed ? writeFavorites([...current]) : false
  }

  function rememberFavoriteIntent(item, desired, taskOwned) {
    if (!item) return
    const canonical = canonicalFavoriteId(item)
    const aliases = uniqueStrings([...(item.aliases || []), item.id])
    for (const alias of aliases) {
      if (alias === canonical) continue
      remoteFavoriteOverrides.set(alias, false)
    }
    if (!canonical) return
    if (taskOwned) remoteFavoriteOverrides.delete(canonical)
    else remoteFavoriteOverrides.set(canonical, Boolean(desired))
  }

  function onGlobalFavoriteStorage(event) {
    if (!remoteFavoriteOverrides.size) return
    if (event && event.key && event.key !== FAVORITES_KEY) return
    const stored = readFavorites()
    for (const id of remoteFavoriteOverrides.keys()) {
      remoteFavoriteOverrides.set(id, stored.has(id))
    }
  }

  function installFavoriteGuard() {
    if (favoriteGuardInstalled) return
    favoriteGuardInstalled = true
    if (typeof global.addEventListener !== 'function') return
    global.addEventListener('studio:change', applyFavoriteOverrides)
    global.addEventListener('pagehide', applyFavoriteOverrides)
    global.addEventListener('beforeunload', applyFavoriteOverrides)
    global.addEventListener('storage', onGlobalFavoriteStorage)
  }

  function canonicalFavoriteId(item) {
    if (!item) return ''
    return item.taskId || item.imageId || item.id || ''
  }

  function isFavorite(item, favorites) {
    if (!item) return false
    if (item.fav === true || (item.task && item.task.fav === true)) return true
    return (item.aliases || []).some(alias => favorites.has(alias))
  }

  function sourceLabel(value) {
    const key = flexibleText(value, 80)
    if (!key) return ''
    return SOURCE_LABELS[key] || key
  }

  function sourceText(item) {
    const values = Array.isArray(item.sources) && item.sources.length ? item.sources : [item.source]
    const labels = values.map(sourceLabel).filter(Boolean)
    return labels.length ? [...new Set(labels)].join(' / ') : '未记录'
  }

  function detailSourceText(item, meta) {
    return sourceLabel(meta && meta.source) || sourceText(item)
  }

  function dateText(value) {
    if (!Number.isFinite(value) || value <= 0) return ''
    try {
      return new Date(value).toLocaleString('zh-CN', { hour12: false })
    } catch {
      return ''
    }
  }

  function metaBits(item) {
    const meta = item && item.meta ? item.meta : {}
    const bits = []
    if (meta.width && meta.height) bits.push(meta.width + '×' + meta.height)
    if (meta.steps) bits.push(meta.steps + ' 步')
    if (item && verdictOf(item)) bits.push(VERDICT_LABELS[verdictOf(item)])
    else if (item && item.pending) bits.push('待选')
    return bits.slice(0, 3)
  }

  function itemOrigins(item) {
    if (!item) return []
    return uniqueStrings(item.originSections || [item.section]).filter(value => SECTION_LABELS[value])
  }

  function headingSectionText(item) {
    const labels = itemOrigins(item).map(value => SECTION_LABELS[value])
    return labels.length ? labels.join(' / ') : '作品'
  }

  function searchableText(item) {
    const meta = item.meta || {}
    return [
      item.project,
      item.title,
      meta.prompt,
      meta.negative,
      meta.base,
      meta.workflow,
      meta.workflowHash,
      meta.sampler,
      meta.source,
      meta.parentImageId,
      item.feedback,
      item.source,
      ...(item.sources || []),
      item.id,
      item.imageId,
      item.jobId,
      ...(item.aliases || []),
      ...(meta.loras || []).map(lora => lora.name),
    ].filter(Boolean).join('\n').normalize('NFC').toLowerCase()
  }

  function matchesQuery(item, query) {
    const needle = cleanText(query, 160).replace(/\s+/g, ' ').toLowerCase()
    if (!needle) return true
    const haystack = searchableText(item)
    return needle.split(' ').every(term => haystack.includes(term))
  }

  function isPendingItem(item) {
    if (!item) return false
    const verdict = verdictOf(item)
    if (verdict) return verdict === 'pending'
    return Boolean(item.pending || /^pending(?:\b|:)/i.test(item.feedback || ''))
  }

  function normalizePage(value) {
    const input = isRecord(value) ? value : {}
    const items = Array.isArray(input.items) ? input.items.map(normalizeRemote).filter(Boolean).slice(0, FETCH_LIMIT) : []
    const count = (key, fallback) => Number.isSafeInteger(input[key]) && input[key] >= 0 ? input[key] : fallback
    return {
      items,
      total: count('total', items.length),
      daily: count('daily', 0),
      experiment: count('experiment', 0),
      scanning: input.scanning === true,
      error: typeof input.error === 'string' && input.error.trim() ? safeError(input.error) : '',
    }
  }

  function taskConfigPayload(config, meta) {
    const source = isRecord(config) ? config : (configFromMeta(meta) || {})
    const output = {}
    const missing = []
    const prompt = cleanText(source.prompt ?? meta.prompt ?? '', 4000)
    if (prompt) output.prompt = prompt
    else missing.push('提示词')
    const negative = cleanText(source.negative ?? meta.negative ?? '', 4000)
    if (negative) output.negative = negative
    const state = stateObject()
    const bases = Array.isArray(state.bases) ? state.bases.map(item => cleanText(item, 240)).filter(Boolean) : []
    const requestedBase = cleanText(source.base ?? meta.base ?? '', 240)
    if (requestedBase) {
      const matched = bases.find(name => name === requestedBase)
        || bases.find(name => name.toLowerCase() === requestedBase.toLowerCase())
        || bases.find(name => name.toLowerCase().endsWith('/' + requestedBase.toLowerCase()))
      if (matched) output.base = matched
      else missing.push('底模匹配')
    } else {
      missing.push('底模')
    }
    const width = positiveNumber(source.width ?? meta.width)
    const height = positiveNumber(source.height ?? meta.height)
    if (width !== null && height !== null) {
      output.width = Math.round(width)
      output.height = Math.round(height)
    } else {
      missing.push('尺寸')
    }
    const steps = positiveNumber(source.steps ?? meta.steps)
    if (steps !== null) output.steps = Math.round(steps)
    else missing.push('步数')
    const count = positiveNumber(source.count)
    if (count !== null) output.count = Math.max(1, Math.min(4, Math.round(count)))
    if (source.seed !== undefined || meta.seed !== undefined) {
      const seed = source.seed !== undefined ? source.seed : meta.seed
      if (seed !== null && seed !== undefined && String(seed).length <= 64) output.seed = String(seed)
    } else {
      missing.push('种子')
    }
    const loras = normalizeLoras(source.loras || meta.loras, 'weight')
    if (loras.length) output.loras = loras.map(item => ({ name: item.name, weight: item.weight }))
    if (source.mode) output.mode = cleanText(source.mode, 20)
    if (source.ref) {
      const ref = trustedImageSrc(source.ref)
      if (ref) output.ref = ref
    }
    if (isRecord(source.locks)) output.locks = { ...source.locks }
    if (isRecord(source.c2)) output.c2 = { ...source.c2 }
    const workflow = cleanText(source.workflow ?? meta.workflow ?? '', 240)
    if (workflow) {
      const entries = Array.isArray(state.entries) ? state.entries : []
      const matched = entries.find(entry => entry && entry.id === workflow && entry.ready)
      if (matched) output.workflow = workflow
      else missing.push('工作流匹配')
    }
    return { payload: output, missing }
  }

  const GROUP_MODE_KEY = 'c2.gallery.groupMode'
  const HIDE_REJECTED_KEY = 'c2.gallery.hideRejected'

  function readHideRejected() {
    try {
      const value = global.localStorage && global.localStorage.getItem(HIDE_REJECTED_KEY)
      return value !== '0'
    } catch {
      return true
    }
  }

  function writeHideRejected(hide) {
    try {
      if (global.localStorage) global.localStorage.setItem(HIDE_REJECTED_KEY, hide ? '1' : '0')
    } catch {}
  }

  function readGroupMode() {
    try {
      const value = global.localStorage && global.localStorage.getItem(GROUP_MODE_KEY)
      return value === 'flat' ? 'flat' : 'projects'
    } catch {
      return 'projects'
    }
  }

  function writeGroupMode(mode) {
    try {
      if (global.localStorage) global.localStorage.setItem(GROUP_MODE_KEY, mode === 'flat' ? 'flat' : 'projects')
    } catch {}
  }

  function pickProjectCover(items, favorites) {
    if (!Array.isArray(items) || !items.length) return null
    const pinned = items.find(item => item.pinnedCover && item.src)
    if (pinned) return pinned
    const overviews = items.filter(item => item.isOverview && item.src)
    if (overviews.length) {
      overviews.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      return overviews[0]
    }
    const adopted = items.filter(item => item.src && (verdictOf(item) === 'adopted' || isFavorite(item, favorites)))
    if (adopted.length) {
      adopted.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      return adopted[0]
    }
    const withSrc = items.filter(item => item.src)
    if (withSrc.length) {
      withSrc.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      return withSrc[0]
    }
    return items[0]
  }

  function buildProjectGroups(items, favorites) {
    const map = new Map()
    for (const item of items || []) {
      const key = item.project || ''
      let group = map.get(key)
      if (!group) {
        group = {
          key,
          name: key || '未分组作品',
          items: [],
          latestAt: 0,
          hasOverview: false,
        }
        map.set(key, group)
      }
      group.items.push(item)
      if ((item.createdAt || 0) > group.latestAt) group.latestAt = item.createdAt || 0
      if (item.isOverview) group.hasOverview = true
    }
    const groups = [...map.values()].map(group => {
      group.items.sort((left, right) => {
        if (Boolean(right.isOverview) !== Boolean(left.isOverview)) return right.isOverview ? 1 : -1
        if (right.createdAt !== left.createdAt) return right.createdAt - left.createdAt
        return left.title.localeCompare(right.title, 'zh-CN')
      })
      const cover = pickProjectCover(group.items, favorites)
      const groupKind = group.items.some(item => item.projectKind === 'test')
        ? 'test'
        : group.items.every(item => item.projectKind === 'comfy' || item.source === 'comfy')
          ? 'comfy'
          : 'theme'
      return {
        ...group,
        kind: groupKind,
        cover,
        count: group.items.length,
        coverIsOverview: Boolean(cover && cover.isOverview),
      }
    })
    groups.sort((left, right) => {
      if (!left.key && right.key) return 1
      if (left.key && !right.key) return -1
      if (right.latestAt !== left.latestAt) return right.latestAt - left.latestAt
      return left.name.localeCompare(right.name, 'zh-CN')
    })
    return groups
  }

  function createGalleryView(host, key) {
    if (!host || typeof host.appendChild !== 'function') return function () {}
    const mountKey = key === 'pending' || key === 'reference' ? key : 'gallery'
    const view = mountKey === 'reference' ? 'reference' : 'library'
    const state = {
      view,
      filter: mountKey === 'pending' ? 'pending' : 'all',
      groupMode: readGroupMode(),
      hideRejected: readHideRejected(),
      rejectedCount: 0,
      projectCategory: 'theme',
      projectCounts: { theme: 0, comfy: 0, test: 0, all: 0 },
      selectedProject: null,
      projectListOffset: 0,
      projects: [],
      hasProjectData: false,
      q: '',
      offset: 0,
      items: [],
      total: 0,
      counts: { all: 0, daily: 0, experiment: 0, pending: 0, favorites: 0 },
      scanning: false,
      loading: false,
      scanBusy: false,
      error: '',
      detail: null,
      favorites: readFavorites(),
      localVerdicts: readLocalVerdicts(),
      remoteIndex: null,
      referenceRemote: null,
      viewerIndex: -1,
      activeId: '',
      activeIndex: 0,
      undoStack: [],
      busyItems: new Set(),
      versions: new Map(),
      cards: new Map(),
      tasks: [],
    }
    let disposed = false
    let sequence = 0
    let searchTimer = null
    let studioTimer = null
    let pollTimer = null
    let lightboxViewer = null
    let lightboxViewerActive = false

    const shell = node('section', 'c2g c2g--' + mountKey)
    shell.setAttribute('aria-label', VIEW_COPY[mountKey].title)
    const hero = node('header', 'c2g-hero')
    const heroCopy = node('div', 'c2g-hero-copy')
    const kicker = node('span', 'c2g-kicker', VIEW_COPY[mountKey].kicker)
    const title = node('h1', 'c2g-title', VIEW_COPY[mountKey].title)
    const description = node('p', 'c2g-description', VIEW_COPY[mountKey].description)
    heroCopy.append(kicker, title, description)
    const heroActions = node('div', 'c2g-hero-actions')
    const refreshButton = iconButton('刷新收录', 'refresh-cw', 'c2g-btn', () => void refreshGallery())
    const secondaryButton = iconButton(
      mountKey === 'reference' ? '打开素材库' : '文件整理',
      mountKey === 'reference' ? 'images' : 'archive',
      'c2g-btn c2g-btn--ghost',
      () => openPanel(mountKey === 'reference' ? 'material' : 'house'),
    )
    heroActions.append(refreshButton, secondaryButton)
    hero.append(heroCopy, heroActions)

    const panel = node('section', 'c2g-panel')
    const toolbar = node('div', 'c2g-toolbar')
    const tabs = node('div', 'c2g-tabs')
    tabs.setAttribute('role', 'tablist')
    tabs.setAttribute('aria-label', '作品分类')
    const searchWrap = node('label', 'c2g-search')
    searchWrap.append(icon('search'))
    const searchInput = node('input', 'c2g-search-input')
    searchInput.type = 'search'
    searchInput.placeholder = mountKey === 'reference' ? '搜索历史作品' : '搜索项目、提示词、底模、来源或评价'
    searchInput.autocomplete = 'off'
    searchInput.setAttribute('aria-label', '搜索作品')
    searchWrap.append(searchInput)
    const viewSwitch = node('div', 'c2g-view-switch')
    viewSwitch.setAttribute('role', 'group')
    viewSwitch.setAttribute('aria-label', '展示方式')
    const projectModeBtn = button('按项目', 'c2g-switch-btn', () => {
      if (state.groupMode === 'projects' && state.selectedProject === null) return
      state.groupMode = 'projects'
      state.selectedProject = null
      state.offset = 0
      state.detail = null
      writeGroupMode('projects')
      void load({ quiet: true })
    })
    projectModeBtn.dataset.groupMode = 'projects'
    const flatModeBtn = button('散图', 'c2g-switch-btn', () => {
      if (state.groupMode === 'flat') return
      state.groupMode = 'flat'
      state.selectedProject = null
      state.offset = 0
      state.detail = null
      writeGroupMode('flat')
      void load({ quiet: true })
    })
    flatModeBtn.dataset.groupMode = 'flat'
    viewSwitch.append(projectModeBtn, flatModeBtn)
    const hideRejectedBtn = button('隐藏淘汰', 'c2g-hide-rejected-btn', () => {
      state.hideRejected = !state.hideRejected
      writeHideRejected(state.hideRejected)
      state.offset = 0
      state.detail = null
      void load({ quiet: true })
    })
    hideRejectedBtn.dataset.toggleHideRejected = '1'
    const cleanRejectedBtn = button('清理淘汰', 'c2g-hide-rejected-btn', () => {
      openPanel('house')
    })
    cleanRejectedBtn.title = '打开文件整理，批量清理已淘汰图片'
    toolbar.append(tabs, searchWrap)

    const metaRow = node('div', 'c2g-meta-row')
    const metaLeft = node('div', 'c2g-meta-left')
    const summary = node('span', 'c2g-summary', '正在准备作品索引…')
    const status = node('span', 'c2g-status', '')
    status.setAttribute('role', 'status')
    status.setAttribute('aria-live', 'polite')
    metaLeft.append(summary, status)
    const viewControls = node('div', 'c2g-view-controls')
    viewControls.append(viewSwitch, hideRejectedBtn, cleanRejectedBtn)
    metaRow.append(metaLeft, viewControls)

    const content = node('div', 'c2g-content')
    const pager = node('nav', 'c2g-pager')
    pager.setAttribute('aria-label', '作品分页')
    const prevButton = iconButton('上一页', 'chevron-left', 'c2g-pager-btn', () => stepPage(-1))
    const nextButton = iconButton('下一页', 'chevron-right', 'c2g-pager-btn', () => stepPage(1))
    const pageInfo = node('span', 'c2g-page-info', '第 1 / 1 页')
    pager.append(prevButton, pageInfo, nextButton)
    panel.append(toolbar, metaRow, content, pager)

    const lightbox = node('dialog', 'c2g-lightbox')
    const lightboxBar = node('div', 'c2g-lightbox-bar')
    const lightboxPrev = iconButton('上一张', 'chevron-left', 'c2g-lightbox-btn', () => stepViewer(-1))
    const lightboxCaption = node('span', 'c2g-lightbox-caption', '')
    const lightboxNext = iconButton('下一张', 'chevron-right', 'c2g-lightbox-btn', () => stepViewer(1))
    const lightboxClose = iconButton('关闭大图', 'x', 'c2g-lightbox-btn', closeViewer)
    lightboxBar.append(lightboxPrev, lightboxCaption, lightboxNext, lightboxClose)
    const lightboxStage = node('div', 'c2g-lightbox-stage')
    const lightboxImage = node('img', 'c2g-lightbox-image')
    lightboxImage.alt = '作品大图'
    lightboxImage.decoding = 'async'
    lightboxStage.append(lightboxImage)
    lightbox.append(lightboxBar, lightboxStage)

    shell.append(hero, panel, lightbox)
    host.replaceChildren(shell)

    function bridgeToast(text) {
      const bridge = apiBridge()
      if (typeof bridge.toast === 'function') {
        try { bridge.toast(text); return } catch {}
      }
      updateStatus(text, false)
    }

    function openPanel(id) {
      const bridge = apiBridge()
      if (typeof bridge.open === 'function') {
        try { bridge.open(id); return true } catch {}
      }
      bridgeToast('该入口暂不可用')
      return false
    }

    function openCreate() {
      openPanel('create')
    }

    function updateStatus(text, isError) {
      status.textContent = text || ''
      status.classList.toggle('is-error', Boolean(isError))
    }

    function syncTasks() {
      const source = stateObject()
      const items = Array.isArray(source.items) ? source.items : []
      state.tasks = items.map(normalizeTask).filter(Boolean).sort((left, right) => {
        if (right.createdAt !== left.createdAt) return right.createdAt - left.createdAt
        return left.index - right.index
      })
    }

    function pageCount() {
      return Math.max(1, Math.ceil(state.total / PAGE_SIZE))
    }

    function currentPage() {
      return Math.min(pageCount(), Math.floor(state.offset / PAGE_SIZE) + 1)
    }

    function matchesFilter(item, filter) {
      if (!item || item.trash) return false
      if (state.view !== 'reference' && state.hideRejected && verdictOf(item) === 'rejected') return false
      if (filter === 'daily') return itemOrigins(item).includes('daily')
      if (filter === 'experiment') return itemOrigins(item).includes('experiment')
      if (filter === 'pending') return isPendingItem(item)
      if (filter === 'favorites') return isFavorite(item, state.favorites)
      return true
    }

    function allItems() {
      const merged = mergeCollections(state.remoteIndex || [], state.tasks)
      const combined = merged.items.concat(merged.taskOnly)
      applyLocalVerdicts(combined, state.localVerdicts)
      return combined.filter(item => !item.trash)
    }

    function updateCounts() {
      const allMatched = allItems().filter(item => matchesQuery(item, state.q))
      state.rejectedCount = allMatched.filter(item => verdictOf(item) === 'rejected').length
      const items = state.view !== 'reference' && state.hideRejected
        ? allMatched.filter(item => verdictOf(item) !== 'rejected')
        : allMatched
      state.counts = {
        all: items.length,
        daily: items.filter(item => matchesFilter(item, 'daily')).length,
        experiment: items.filter(item => matchesFilter(item, 'experiment')).length,
        pending: items.filter(item => matchesFilter(item, 'pending')).length,
        favorites: items.filter(item => matchesFilter(item, 'favorites')).length,
      }
    }

    function filterCount(filter) {
      return state.counts[filter] || 0
    }

    function renderTabs() {
      tabs.replaceChildren()
      tabs.hidden = state.view === 'reference'
      if (state.view === 'reference') return
      updateCounts()
      for (const filter of FILTERS) {
        const active = state.filter === filter.id
        const tab = button('', 'c2g-tab' + (active ? ' is-active' : ''), () => {
          if (state.filter === filter.id) return
          state.filter = filter.id
          state.selectedProject = null
          state.projectListOffset = 0
          state.offset = 0
          state.detail = null
          state.activeId = ''
          state.activeIndex = 0
          renderTabs()
          void load()
        })
        tab.setAttribute('role', 'tab')
        tab.setAttribute('aria-selected', String(active))
        tab.dataset.filter = filter.id
        tab.append(icon(filter.icon), node('span', 'c2g-tab-label', filter.label), node('span', 'c2g-tab-count', String(filterCount(filter.id))))
        tabs.append(tab)
      }
    }

    function isProjectGridActive() {
      return state.view !== 'reference'
        && state.groupMode === 'projects'
        && state.selectedProject === null
        && state.hasProjectData
    }

    function renderViewSwitch() {
      const showSwitch = state.view !== 'reference' && state.hasProjectData
      viewSwitch.hidden = !showSwitch
      projectModeBtn.classList.toggle('is-active', state.groupMode === 'projects')
      projectModeBtn.setAttribute('aria-pressed', String(state.groupMode === 'projects'))
      flatModeBtn.classList.toggle('is-active', state.groupMode === 'flat')
      flatModeBtn.setAttribute('aria-pressed', String(state.groupMode === 'flat'))
      const showHide = state.view !== 'reference' && (state.rejectedCount > 0 || !state.hideRejected)
      hideRejectedBtn.hidden = !showHide
      hideRejectedBtn.classList.toggle('is-active', state.hideRejected)
      hideRejectedBtn.setAttribute('aria-pressed', String(state.hideRejected))
      hideRejectedBtn.replaceChildren(
        node('span', '', state.hideRejected ? '隐藏淘汰' : '含淘汰'),
        ...(state.rejectedCount ? [node('span', 'c2g-pill-count', String(state.rejectedCount))] : []),
      )
      cleanRejectedBtn.hidden = state.view === 'reference' || state.rejectedCount === 0
      viewControls.hidden = !showSwitch && !showHide && cleanRejectedBtn.hidden
    }

    function renderSummary() {
      renderViewSwitch()
      if (state.view === 'reference') {
        summary.textContent = state.total ? '共 ' + state.total + ' 张可选参考' : '暂无可选参考'
        return
      }
      const parts = []
      if (state.selectedProject !== null) {
        parts.push('项目：' + (state.selectedProject || '未分组作品'), '共 ' + state.total + ' 张')
      } else if (isProjectGridActive()) {
        parts.push('共 ' + state.total + ' 个项目')
      } else if (state.q) {
        parts.push('搜索 ' + state.total + ' 张', '匹配总计 ' + state.counts.all + ' 张')
      } else if (state.filter !== 'all') {
        parts.push('筛选 ' + state.total + ' 张', '总计 ' + state.counts.all + ' 张')
      } else {
        parts.push('共 ' + state.total + ' 张')
      }
      parts.push('日常 ' + state.counts.daily, '实验 ' + state.counts.experiment)
      if (state.counts.pending) parts.push('待选 ' + state.counts.pending)
      summary.textContent = parts.join(' · ')
    }

    function renderPager() {
      const pages = pageCount()
      const page = currentPage()
      pager.hidden = Boolean(state.detail) || state.total <= PAGE_SIZE
      pageInfo.textContent = '第 ' + page + ' / ' + pages + ' 页'
      prevButton.disabled = state.loading || state.offset <= 0
      nextButton.disabled = state.loading || state.offset + PAGE_SIZE >= state.total
      refreshButton.disabled = state.scanBusy
      refreshButton.classList.toggle('is-busy', state.scanBusy)
    }

    function imageBlock(item, className, source) {
      const wrap = node('div', className || 'c2g-media')
      wrap.style.setProperty('--c2g-image-ratio', String(imageRatio(item)))
      const src = imageSrc(source || item.src)
      if (!src) {
        wrap.classList.add('is-empty')
        wrap.append(icon('image-off'), node('span', '', '暂无图片'))
        return wrap
      }
      const img = node('img', 'c2g-image')
      img.src = src
      img.alt = headingSectionText(item) + ' · ' + item.title
      img.loading = 'lazy'
      img.decoding = 'async'
      img.draggable = false
      img.addEventListener('load', () => {
        const ratio = compactRatio(img.naturalWidth, img.naturalHeight)
        if (ratio) wrap.style.setProperty('--c2g-image-ratio', String(ratio))
      })
      img.addEventListener('error', () => {
        img.removeAttribute('src')
        wrap.classList.add('is-broken')
        if (!wrap.querySelector('.c2g-media-fallback')) {
          const fallback = node('span', 'c2g-media-fallback', '图片未载入')
          fallback.append(icon('image-off'))
          wrap.append(fallback)
        }
      })
      wrap.append(img)
      return wrap
    }

    function addBadges(container, item) {
      const origins = itemOrigins(item)
      container.append(badge(headingSectionText(item), origins.length === 1 && origins[0] === 'experiment' ? 'accent' : 'plain'))
      if (item.pinnedCover) container.append(badge('项目封面', 'accent'))
      else if (item.isOverview) container.append(badge('总览拼图', 'accent'))
      if (isPendingItem(item)) container.append(badge('待选', 'plain'))
      if (isFavorite(item, state.favorites)) container.append(badge('已收藏', 'plain'))
      const verdict = verdictOf(item)
      if (verdict && verdict !== 'pending') container.append(badge(VERDICT_LABELS[verdict], verdict === 'adopted' ? 'accent' : 'plain'))
      const version = versionInfo(item)
      const versions = version && Array.isArray(version.versions) ? version.versions : []
      if (versions.length) {
        container.append(badge(versions.length + ' 个版本', 'plain'))
        if (version.coverScale) container.append(badge(version.coverScale + '× 封面', 'muted'))
      } else if (version && version.unavailable === true) {
        container.append(badge('版本不可用', 'muted'))
      }
      if (!item.src) container.append(badge('无图片', 'muted'))
    }

    function addMetaBits(container, item) {
      const bits = metaBits(item)
      if (!bits.length) {
        container.append(node('span', 'c2g-meta-bit', item.config ? '参数已记录' : '参数未记录'))
        return
      }
      for (const bit of bits) container.append(node('span', 'c2g-meta-bit', bit))
    }

    function focusCard(index) {
      const cards = content.querySelectorAll('.c2g-card')
      if (!cards.length) return
      const next = Math.max(0, Math.min(cards.length - 1, index))
      cards.forEach((card, cardIndex) => {
        card.tabIndex = cardIndex === next ? 0 : -1
      })
      state.activeIndex = next
      state.activeId = cards[next].dataset.id || ''
      if (typeof cards[next].focus === 'function') cards[next].focus({ preventScroll: true })
      if (typeof cards[next].scrollIntoView === 'function') {
        cards[next].scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }

    function upscaleTarget(item) {
      if (!item) return null
      const galleryId = (item.galleryIds || []).find(id => SHA256.test(id || ''))
        || (SHA256.test(item.id || '') ? item.id : '')
      if (galleryId) return { galleryId }
      const imageId = safeId(item.imageId || (item.kind === 'task' ? item.id : ''))
      return imageId ? { imageId } : null
    }

    function versionKey(item) {
      const target = upscaleTarget(item)
      if (!target) return ''
      return target.galleryId ? 'gallery:' + target.galleryId : 'image:' + target.imageId
    }

    function versionInfo(item) {
      const key = versionKey(item)
      return key ? state.versions.get(key) || null : null
    }

    function displaySource(item) {
      const info = versionInfo(item)
      if (info && Array.isArray(info.versions) && info.versions.length && info.coverSrc && imageSrc(info.coverSrc)) {
        return info.coverSrc
      }
      return item.src
    }

    function normalizeVersionList(data) {
      const hasList = isRecord(data) && Array.isArray(data.versions)
      const input = isRecord(data) ? data : {}
      const versions = Array.isArray(input.versions)
        ? input.versions.filter(version => isRecord(version) && version.trashed !== true && typeof version.src === 'string')
          .map(version => ({
            id: safeId(version.id),
            src: version.src,
            width: positiveNumber(version.width),
            height: positiveNumber(version.height),
            scale: positiveNumber(version.scale),
            mode: cleanText(version.mode, 32),
            trashed: false,
          }))
          .filter(version => version.id && imageSrc(version.src))
        : []
      const coverId = safeId(input.coverId)
      const cover = versions.find(version => version.id === coverId) || null
      const original = isRecord(input.original) ? input.original : {}
      const originalSrc = typeof original.src === 'string' && imageSrc(original.src) ? original.src : ''
      return {
        loaded: true,
        loading: false,
        unavailable: !hasList,
        versions,
        coverId,
        coverSrc: cover ? cover.src : originalSrc,
        coverScale: cover && cover.scale ? cover.scale : null,
        original: {
          src: originalSrc,
          width: positiveNumber(original.width),
          height: positiveNumber(original.height),
        },
      }
    }

    async function hydrateVersion(item, force) {
      const bridge = apiBridge()
      if (disposed || typeof bridge.api !== 'function' || !global.C2Upscale) return
      const target = upscaleTarget(item)
      const key = versionKey(item)
      if (!target || !key) return
      const cached = state.versions.get(key)
      if (cached && (cached.loading || (cached.loaded && !force))) return
      state.versions.set(key, { ...(cached || {}), loading: true })
      try {
        const result = await bridge.api('upscale', { action: 'list', ...target })
        if (disposed) return
        state.versions.set(key, normalizeVersionList(result))
      } catch {
        if (disposed) return
        const versions = Array.isArray(cached?.versions) ? cached.versions : []
        state.versions.set(key, {
          ...(cached || {}),
          loaded: true,
          loading: false,
          versions,
          unavailable: versions.length === 0,
        })
      }
      refreshItemViews(item)
    }

    function hydrateVisibleVersions() {
      if (!global.C2Upscale) return
      for (const item of state.items) void hydrateVersion(item, false)
    }

    function refreshItemViews(item) {
      if (!item) return
      const card = state.cards.get(item.id)
      if (card && typeof card.update === 'function') card.update()
      if (state.detail && state.detail.id === item.id) {
        state.detail = item
        refreshDetail(item)
      }
    }

    async function openUpscale(item) {
      const upscale = global.C2Upscale
      const target = upscaleTarget(item)
      if (!target) {
        bridgeToast('该作品缺少可用的作品编号')
        return false
      }
      if (!upscale || typeof upscale.open !== 'function') {
        bridgeToast('超分功能尚未就绪')
        return false
      }
      try {
        const result = upscale.open(target)
        if (result && typeof result.then === 'function') await result
        if (!disposed) await hydrateVersion(item, true)
        return true
      } catch (error) {
        if (!disposed) bridgeToast('超分面板打开失败：' + safeError(error))
        return false
      }
    }

    function triggerAutoUpscale(item) {
      const upscale = global.C2Upscale
      const target = upscaleTarget(item)
      if (!target || !upscale || typeof upscale.auto !== 'function') return false
      try {
        const result = upscale.auto(target, 'adopted')
        if (result && typeof result.then === 'function') {
          result.then(() => hydrateVersion(item, true)).catch(() => {})
        }
        return true
      } catch {
        return false
      }
    }

    function renderCard(item, index, referenceMode) {
      const article = node('article', 'c2g-card')
      article.tabIndex = state.activeId ? (state.activeId === item.id ? 0 : -1) : (index === 0 ? 0 : -1)
      article.dataset.id = item.id
      article.setAttribute('role', 'listitem')
      article.setAttribute('aria-label', '查看作品 ' + item.title + ' 的详情')
      article.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          if (event.target !== article) return
          event.preventDefault()
          openDetail(item)
          return
        }
        if (event.key === ' ') {
          if (event.target !== article) return
          event.preventDefault()
          openViewer(item)
          return
        }
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          event.preventDefault()
          focusCard(index + 1)
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
          event.preventDefault()
          focusCard(index - 1)
        }
      })
      const markActive = () => {
        state.activeIndex = index
        state.activeId = item.id
        content.querySelectorAll('.c2g-card').forEach((card, cardIndex) => {
          card.tabIndex = cardIndex === index ? 0 : -1
        })
      }
      article.addEventListener('focus', markActive)
      article.addEventListener('focusin', markActive)
      article.addEventListener('click', markActive)

      const mediaWrap = node('div', 'c2g-card-media')
      const mediaButton = button('', 'c2g-media-button', event => {
        event.stopPropagation()
        openViewer(item)
      })
      mediaButton.dataset.cardAction = 'viewer'
      mediaButton.setAttribute('aria-label', '查看大图')
      mediaButton.append(imageBlock(item, 'c2g-media', displaySource(item)))
      const badges = node('div', 'c2g-card-badges')
      addBadges(badges, item)
      mediaWrap.append(mediaButton, badges)
      const zoomCue = node('span', 'c2g-card-zoom')
      zoomCue.setAttribute('aria-hidden', 'true')
      zoomCue.append(icon('maximize-2'))
      mediaWrap.append(zoomCue)
      const fav = button('', 'c2g-fav', event => {
        event.stopPropagation()
        void toggleFavorite(item)
      })
      fav.append(icon('star'))
      mediaWrap.append(fav)

      const body = node('div', 'c2g-card-body')
      const titleRow = node('div', 'c2g-card-title-row')
      const titleLabel = cardTitle(item)
      const titleElement = node('h3', 'c2g-card-title', titleLabel)
      titleElement.title = item.title || titleLabel
      titleRow.append(titleElement)
      let pickButton = null
      if (!referenceMode && item.taskId) {
        pickButton = button('当前', 'c2g-pick-btn', event => {
          event.stopPropagation()
          pickItem(item)
        })
        pickButton.dataset.cardAction = 'pick'
        pickButton.setAttribute('aria-label', '设为当前预览')
        pickButton.title = '设为当前预览'
        pickButton.prepend(icon('eye'))
        titleRow.append(pickButton)
      }
      const bits = node('div', 'c2g-meta-bits')
      addMetaBits(bits, item)
      const actions = node('div', 'c2g-card-actions')
      let statusText = null
      let restoreButton = null
      let verdictButtons = []
      let refButton = null
      const referenceButtons = []
      if (referenceMode) {
        actions.classList.add('c2g-card-actions--pair')
        const useButton = button('设为参考', 'c2g-card-btn c2g-card-btn--primary', event => {
          event.stopPropagation()
          useAsReference(item)
        })
        useButton.dataset.cardAction = 'use-reference'
        useButton.prepend(icon('image-plus'))
        referenceButtons.push(useButton)
        const detailButton = button('详情', 'c2g-card-btn', event => {
          event.stopPropagation()
          openDetail(item)
        })
        detailButton.dataset.cardAction = 'detail'
        detailButton.prepend(icon('info'))
        actions.append(useButton, detailButton)
      } else {
        const decisionRow = node('div', 'c2g-decision-row')
        statusText = node('span', 'c2g-decision-status', '')
        restoreButton = button('恢复待选', 'c2g-restore-btn', event => {
          event.stopPropagation()
          void setVerdict(item, 'pending')
        })
        restoreButton.title = '把这张作品恢复为待选状态'
        decisionRow.append(statusText, restoreButton)
        const decisions = node('div', 'c2g-decisions')
        decisions.setAttribute('role', 'group')
        decisions.setAttribute('aria-label', '作品三选一处理')
        for (const verdict of VERDICTS) {
          const action = button('', 'c2g-decision-btn c2g-decision-btn--' + verdict.id, event => {
            event.stopPropagation()
            void setVerdict(item, verdict.id)
          })
          action.dataset.verdict = verdict.id
          action.setAttribute('aria-keyshortcuts', verdict.key)
          action.append(node('span', '', verdict.label))
          decisions.append(action)
          verdictButtons.push(action)
        }
        const detailButton = button('详情', 'c2g-card-btn c2g-card-btn--primary', event => {
          event.stopPropagation()
          openDetail(item)
        })
        detailButton.dataset.cardAction = 'detail'
        detailButton.prepend(icon('info'))
        refButton = button('参考', 'c2g-card-btn', event => {
          event.stopPropagation()
          useAsReference(item)
        })
        refButton.dataset.cardAction = 'reference'
        refButton.prepend(icon('image-plus'))
        const upscaleButton = button('超分', 'c2g-card-btn', event => {
          event.stopPropagation()
          void openUpscale(item)
        })
        upscaleButton.dataset.cardAction = 'upscale'
        upscaleButton.prepend(icon('sparkles'))
        actions.append(detailButton, refButton, upscaleButton)
        body.append(titleRow, bits, decisionRow, decisions, shortcutLegend())
      }
      if (referenceMode) body.append(titleRow, bits)
      body.append(actions)
      article.append(mediaWrap, body)

      const update = () => {
        const source = displaySource(item)
        const hasImage = Boolean(imageSrc(source))
        mediaButton.replaceChildren(imageBlock(item, 'c2g-media', source))
        mediaButton.disabled = !hasImage
        mediaButton.setAttribute('aria-label', hasImage ? '查看大图' : '该作品暂无图片')
        mediaButton.title = hasImage ? '查看大图' : '该作品暂无图片'
        zoomCue.hidden = !hasImage
        badges.replaceChildren()
        addBadges(badges, item)
        const favorite = isFavorite(item, state.favorites)
        fav.className = 'c2g-fav' + (favorite ? ' is-on' : '')
        fav.setAttribute('aria-label', favorite ? '取消收藏' : '收藏作品')
        fav.setAttribute('aria-pressed', String(favorite))
        bits.replaceChildren()
        addMetaBits(bits, item)
        if (refButton) refButton.disabled = !hasImage
        for (const referenceButton of referenceButtons) referenceButton.disabled = !hasImage
        if (statusText && restoreButton) {
          const current = verdictOf(item)
          const busy = state.busyItems.has(item.id)
          const pending = current === 'pending' || (!current && isPendingItem(item))
          const statusLabel = pending
            ? '待选'
            : current ? VERDICT_LABELS[current] : '未标注'
          statusText.textContent = '状态：' + statusLabel
          restoreButton.hidden = pending
          restoreButton.disabled = busy || pending
          for (const action of verdictButtons) {
            const active = current === action.dataset.verdict
            action.classList.toggle('is-active', active)
            action.setAttribute('aria-pressed', String(active))
            action.disabled = busy
          }
        }
        article.dataset.verdict = verdictOf(item) || (isPendingItem(item) ? 'pending' : '')
      }
      update()
      state.cards.set(item.id, { article, item, update })
      return article
    }

    function emptyState(iconName, heading, copy, actionText, actionHandler) {
      const wrap = node('div', 'c2g-empty')
      const inner = node('div', 'c2g-empty-inner')
      const mark = node('span', 'c2g-empty-icon')
      mark.append(icon(iconName))
      inner.append(mark, node('h3', '', heading), node('p', '', copy))
      if (actionText && typeof actionHandler === 'function') {
        const actions = node('div', 'c2g-empty-actions')
        actions.append(button(actionText, 'c2g-btn c2g-btn--primary', actionHandler))
        inner.append(actions)
      }
      wrap.append(inner)
      return wrap
    }

    function renderEmpty() {
      if (state.loading) {
        return emptyState('loader-circle', '正在读取作品', state.view === 'reference' ? '正在整理可作参考的历史作品。' : '正在读取本机作品索引与任务历史。')
      }
      if (state.error) {
        return emptyState('triangle-alert', '作品库暂不可用', state.error, '重新读取', () => void load())
      }
      if (state.q) {
        return emptyState('search-x', '没有匹配的作品', '可以调整搜索词，或切换全部、日常、实验、待选与收藏分类。', '清空搜索', () => {
          searchInput.value = ''
          state.q = ''
          state.offset = 0
          void load()
        })
      }
      if (state.view === 'reference') {
        return emptyState('images', '还没有可作参考的作品', '生成或收录作品后，可在这里直接设为参考图。', '打开素材库', () => openPanel('material'))
      }
      if (state.filter === 'pending') {
        return emptyState('circle-check', '没有待选作品', '新任务产生的待选条目和恢复为待选的作品会出现在这里。', '查看全部作品', () => {
          state.filter = 'all'
          state.offset = 0
          renderTabs()
          void load()
        })
      }
      if (state.filter === 'favorites') {
        return emptyState('star', '还没有收藏作品', '在作品卡片或详情中点击收藏，即可集中显示在这里。', '浏览全部作品', () => {
          state.filter = 'all'
          state.offset = 0
          renderTabs()
          void load()
        })
      }
      return emptyState('images', '当前分类还没有作品', '可刷新收录本机作品，或返回创作区生成第一张作品。', '刷新收录', () => void refreshGallery())
    }

    function detailRow(list, label, value, field) {
      const text = value === undefined || value === null || String(value).trim() === ''
        ? '未记录'
        : String(value)
      const row = node('div', 'c2g-spec-row')
      if (field) row.dataset.detailField = field
      row.append(node('dt', '', label), node('dd', '', text))
      list.append(row)
    }

    function weightText(value) {
      const weight = finiteNumber(value)
      return weight === null ? '未记录' : String(weight)
    }

    function renderDetail() {
      const item = state.detail
      if (!item) return null
      const wrapper = node('div', 'c2g-detail')
      const top = node('div', 'c2g-detail-top')
      const back = iconButton('返回作品列表', 'arrow-left', 'c2g-btn c2g-btn--ghost', backToGrid)
      const summaryText = [headingSectionText(item), sourceText(item), dateText(item.createdAt)].filter(Boolean).join(' · ')
      top.append(back, node('span', 'c2g-detail-summary', summaryText))
      const coverId = SHA256.test(item.id || '') ? item.id : (item.galleryIds || []).find(id => SHA256.test(id)) || ''
      if (state.view !== 'reference' && item.project && coverId) {
        const pinCoverBtn = iconButton(
          item.pinnedCover ? '已设为项目封面' : '设为项目封面',
          'image',
          'c2g-btn' + (item.pinnedCover ? '' : ' c2g-btn--ghost'),
          async () => {
            const bridge = apiBridge()
            if (typeof bridge.api !== 'function') return
            try {
              await bridge.api('gallery-project', {
                action: 'set-cover',
                project: item.project,
                id: item.pinnedCover ? '' : coverId,
              })
              state.remoteIndex = null
              item.pinnedCover = !item.pinnedCover
              bridgeToast(item.pinnedCover ? '已设为项目封面' : '已取消固定封面')
              void load({ quiet: true })
            } catch (error) {
              bridgeToast('封面设置失败：' + safeError(error))
            }
          },
        )
        top.append(pinCoverBtn)
      }

      const layout = node('div', 'c2g-detail-layout')
      const mediaColumn = node('div', 'c2g-detail-media-column')
      const mediaButton = button('', 'c2g-detail-media', () => openViewer(item))
      const detailSource = displaySource(item)
      mediaButton.disabled = !imageSrc(detailSource)
      mediaButton.setAttribute('aria-label', imageSrc(detailSource) ? '查看作品大图' : '该作品暂无图片')
      mediaButton.append(imageBlock(item, 'c2g-detail-image', detailSource))
      if (imageSrc(detailSource)) {
        const zoomHint = node('span', 'c2g-zoom-hint')
        zoomHint.append(icon('maximize-2'), node('span', '', '查看大图'))
        mediaButton.append(zoomHint)
      }
      mediaColumn.append(mediaButton)
      if (item.original || item.effective) {
        const roundLog = node('section', 'c2g-round-log')
        roundLog.append(node('h3', '', '轮次记录'))
        if (item.original) roundLog.append(node('p', '', '原始需求：' + shortText(item.original, 180)))
        if (item.effective) roundLog.append(node('p', '', '实际提示词：' + shortText(item.effective, 180)))
        if (Array.isArray(item.roundLog) && item.roundLog.length) {
          const list = node('ul', 'c2g-round-list')
          for (const entry of item.roundLog) list.append(node('li', '', entry))
          roundLog.append(list)
        }
        mediaColumn.append(roundLog)
      }

      const aside = node('aside', 'c2g-detail-aside')
      const badges = node('div', 'c2g-detail-badges')
      addBadges(badges, item)
      aside.append(badges, node('h2', '', item.title))

      const hasConfig = Boolean(item.config)
      const meta = item.meta || {}
      const hasMeta = Object.keys(meta).length > 0
      let note = '复刻沿用已记录的实际参数，续改只调整指定内容；未记录的字段不会自动补造。'
      if (!hasConfig && !hasMeta) note = '该作品缺少实际参数记录；仍可查看图片、超分、收藏或设为参考。'
      else if (!hasConfig) note = '该作品仅保留部分元数据，未记录项会明确标出。'
      const noteBox = node('div', 'c2g-detail-note')
      noteBox.append(icon('info'), node('span', '', note))
      aside.append(noteBox)

      const actionGrid = node('div', 'c2g-detail-actions')
      const replay = iconButton('复刻', 'copy', 'c2g-btn c2g-btn--primary c2g-btn--wide', event => {
        event.stopPropagation()
        openRevision(item, 'replay')
      })
      replay.dataset.detailAction = 'replay'
      replay.title = '沿用实际参数重新规划'
      const revise = iconButton('续改', 'pencil', 'c2g-btn', event => {
        event.stopPropagation()
        openRevision(item, 'revise')
      })
      revise.dataset.detailAction = 'revise'
      revise.title = '只修改指定内容并生成新版'
      const ref = iconButton('设为参考图', 'image-plus', 'c2g-btn', () => useAsReference(item))
      ref.disabled = !imageSrc(displaySource(item))
      const fav = iconButton(
        isFavorite(item, state.favorites) ? '取消收藏' : '收藏作品',
        'star',
        'c2g-btn',
        () => void toggleFavorite(item),
      )
      fav.dataset.detailAction = 'fav'
      const upscale = iconButton('超分与版本', 'sparkles', 'c2g-btn', () => void openUpscale(item))
      upscale.disabled = !upscaleTarget(item)
      actionGrid.append(replay, revise, ref, fav, upscale)
      aside.append(actionGrid)

      if (item.kind === 'remote' || SHA256.test(item.id) || localVerdictKey(item)) {
        const verdictBox = node('section', 'c2g-verdict')
        verdictBox.dataset.detailVerdict = '1'
        const verdictHead = node('div', 'c2g-verdict-head')
        const verdictState = node('span', '', '')
        verdictHead.append(node('h3', '', '三选一处理'), verdictState)
        const verdictActions = node('div', 'c2g-verdict-actions')
        for (const verdict of VERDICTS) {
          const action = button('', 'c2g-verdict-btn', () => void setVerdict(item, verdict.id))
          action.dataset.verdict = verdict.id
          action.setAttribute('aria-keyshortcuts', verdict.key)
          action.append(node('span', '', verdict.label))
          verdictActions.append(action)
        }
        const restore = button('恢复待选', 'c2g-restore-btn c2g-restore-btn--detail', () => void setVerdict(item, 'pending'))
        restore.dataset.detailAction = 'restore'
        const current = verdictOf(item)
        const pending = current === 'pending' || (!current && isPendingItem(item))
        verdictState.textContent = pending
          ? '当前：待选'
          : current ? '当前：' + VERDICT_LABELS[current] : '未标注'
        for (const action of verdictActions.querySelectorAll('.c2g-verdict-btn')) {
          const active = current === action.dataset.verdict
          action.classList.toggle('is-active', active)
          action.setAttribute('aria-pressed', String(active))
        }
        restore.hidden = pending
        restore.disabled = pending || state.busyItems.has(item.id)
        const legend = shortcutLegend()
        legend.classList.add('c2g-shortcut-legend--detail')
        verdictBox.append(verdictHead, verdictActions, legend, restore)
        aside.append(verdictBox)
      }

      const specs = node('dl', 'c2g-spec-list')
      detailRow(specs, '来源分类', itemOrigins(item).map(value => SECTION_LABELS[value]).join(' / ') || '作品', 'section')
      detailRow(specs, '来源', detailSourceText(item, meta), 'source')
      detailRow(specs, '实际尺寸', meta.width && meta.height ? meta.width + ' × ' + meta.height : '未记录', 'size')
      detailRow(specs, '采样步数', meta.steps !== undefined ? meta.steps + ' 步' : '未记录', 'steps')
      detailRow(specs, 'CFG', meta.cfg !== undefined ? String(meta.cfg) : '未记录', 'cfg')
      detailRow(specs, '采样器', meta.sampler || '未记录', 'sampler')
      detailRow(specs, '随机种子', meta.seed !== undefined ? String(meta.seed) : '未记录', 'seed')
      detailRow(specs, '底模', meta.base || '未记录', 'base')
      const loraRow = node('div', 'c2g-spec-row c2g-spec-row--stack')
      loraRow.dataset.detailField = 'loras'
      loraRow.append(node('dt', '', 'LoRA / 权重'))
      const loraValue = node('dd', '')
      if (meta.loras && meta.loras.length) {
        const chips = node('div', 'c2g-chip-row')
        for (const lora of meta.loras) {
          const weight = weightText(lora.weight)
          const chip = node('span', 'c2g-chip', lora.name + ' × ' + weight)
          chip.dataset.loraName = lora.name
          chip.dataset.loraWeight = weight
          chips.append(chip)
        }
        loraValue.append(chips)
      } else {
        loraValue.textContent = '未记录'
      }
      loraRow.append(loraValue)
      specs.append(loraRow)
      detailRow(specs, '最终提示词', meta.prompt || '未记录', 'prompt')
      if (meta.negative) detailRow(specs, '负面提示词', meta.negative, 'negative')
      detailRow(specs, '工作流', meta.workflow || '未记录', 'workflow')
      detailRow(specs, '工作流版本', meta.workflowHash || '未记录', 'workflow-version')
      detailRow(specs, '父作品', meta.parentImageId || item.parentId || '未记录', 'parent')
      detailRow(specs, '任务反馈', item.feedback, 'feedback')
      detailRow(specs, '收录时间', dateText(item.createdAt), 'created-at')
      aside.append(specs)

      const detailFoot = node('div', 'c2g-detail-foot')
      const pick = button('设为当前预览', 'c2g-link-btn', () => pickItem(item))
      pick.dataset.detailAction = 'pick'
      pick.disabled = !item.taskId
      pick.title = item.taskId ? '在创作区设为当前作品' : '该作品尚未关联当前任务历史'
      detailFoot.append(
        button('打开文件整理', 'c2g-link-btn', () => openPanel('house')),
        pick,
      )
      aside.append(detailFoot)

      layout.append(mediaColumn, aside)
      wrapper.append(top, layout)
      return wrapper
    }

    function refreshDetail(item) {
      if (!item || !state.detail || state.detail.id !== item.id) return
      const root = content.querySelector('.c2g-detail')
      if (!root) return
      const badges = root.querySelector('.c2g-detail-badges')
      if (badges) {
        badges.replaceChildren()
        addBadges(badges, item)
      }
      const fav = root.querySelector('[data-detail-action="fav"]')
      if (fav) {
        const favorite = isFavorite(item, state.favorites)
        fav.setAttribute('aria-label', favorite ? '取消收藏' : '收藏作品')
        const label = fav.querySelector('span:last-child')
        if (label) label.textContent = favorite ? '取消收藏' : '收藏作品'
      }
      const box = root.querySelector('[data-detail-verdict]')
      if (box) {
        const current = verdictOf(item)
        const busy = state.busyItems.has(item.id)
        const pending = current === 'pending' || (!current && isPendingItem(item))
        const stateLabel = box.querySelector('.c2g-verdict-head span')
        if (stateLabel) stateLabel.textContent = pending ? '当前：待选' : current ? '当前：' + VERDICT_LABELS[current] : '未标注'
        for (const action of box.querySelectorAll('.c2g-verdict-btn')) {
          const active = current === action.dataset.verdict
          action.classList.toggle('is-active', active)
          action.setAttribute('aria-pressed', String(active))
          action.disabled = busy
        }
        const restore = box.querySelector('[data-detail-action="restore"]')
        if (restore) {
          restore.hidden = pending
          restore.disabled = busy || pending
        }
      }
    }

    function renderProjectCard(group) {
      const article = node('article', 'c2g-project-card')
      article.dataset.project = group.key
      article.setAttribute('role', 'listitem')
      article.tabIndex = 0
      const openProject = () => {
        state.projectListOffset = state.offset
        state.selectedProject = group.key
        state.offset = 0
        state.detail = null
        void load({ quiet: true })
      }
      article.addEventListener('click', openProject)
      article.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          openProject()
        }
      })
      const mediaWrap = node('div', 'c2g-card-media')
      const cover = group.cover
      if (cover) {
        mediaWrap.append(imageBlock(cover, 'c2g-media', displaySource(cover)))
      } else {
        mediaWrap.append(node('div', 'c2g-media'))
      }
      const badges = node('div', 'c2g-card-badges')
      if (group.coverIsOverview) badges.append(badge('总览拼图', 'accent'))
      if (group.kind === 'comfy') badges.append(badge('ComfyUI', 'muted'))
      else if (group.kind === 'test') badges.append(badge('测试', 'muted'))
      badges.append(badge(group.count + ' 张', 'plain'))
      mediaWrap.append(badges)
      const body = node('div', 'c2g-card-body')
      const titleRow = node('div', 'c2g-card-title-row')
      const titleEl = node('h3', 'c2g-card-title', group.name)
      titleEl.title = group.name
      titleRow.append(titleEl)
      const metaLine = node('div', 'c2g-project-meta')
      const timeText = group.latestAt ? dateText(group.latestAt) : ''
      metaLine.append(
        node('span', 'c2g-project-count', '共 ' + group.count + ' 张作品' + (group.coverIsOverview ? ' · 拼图封面' : '')),
        timeText ? node('span', 'c2g-project-time', timeText) : node('span', 'c2g-project-time', ''),
      )
      body.append(titleRow, metaLine)
      article.append(mediaWrap, body)
      return article
    }

    function renderResults() {
      state.cards.clear()
      content.replaceChildren()
      if (state.detail) {
        content.append(renderDetail())
        renderPager()
        return
      }
      if (isProjectGridActive()) {
        const pills = [
          { id: 'theme', label: '主题作品', count: state.projectCounts.theme },
          { id: 'comfy', label: 'ComfyUI 输出', count: state.projectCounts.comfy },
          { id: 'test', label: '开发测试', count: state.projectCounts.test },
          { id: 'all', label: '全部项目', count: state.projectCounts.all },
        ].filter(p => p.id === 'all' || p.id === 'theme' || p.count > 0)
        if (pills.length > 2) {
          const pillBar = node('div', 'c2g-project-pills')
          pillBar.setAttribute('role', 'tablist')
          pillBar.setAttribute('aria-label', '项目分类')
          for (const pill of pills) {
            const active = state.projectCategory === pill.id
            const btn = button('', 'c2g-pill-btn' + (active ? ' is-active' : ''), () => {
              if (state.projectCategory === pill.id) return
              state.projectCategory = pill.id
              state.projectListOffset = 0
              state.offset = 0
              void load({ quiet: true })
            })
            btn.dataset.projectCategory = pill.id
            btn.setAttribute('aria-selected', String(active))
            btn.append(node('span', '', pill.label), node('span', 'c2g-pill-count', String(pill.count)))
            pillBar.append(btn)
          }
          content.append(pillBar)
        }
        if (!state.projects.length) {
          content.append(renderEmpty())
          renderPager()
          return
        }
        const grid = node('div', 'c2g-grid c2g-grid--projects')
        grid.setAttribute('role', 'list')
        for (const group of state.projects) {
          grid.append(renderProjectCard(group))
        }
        content.append(grid)
        renderPager()
        return
      }
      if (state.selectedProject !== null) {
        const bar = node('div', 'c2g-project-bar')
        const backBtn = iconButton('返回全部项目', 'arrow-left', 'c2g-btn c2g-btn--ghost', () => {
          state.selectedProject = null
          state.offset = state.projectListOffset || 0
          state.detail = null
          void load({ quiet: true })
        })
        const heading = node('div', 'c2g-project-bar-title', state.selectedProject || '未分组作品')
        const countTag = node('span', 'c2g-project-bar-count', '共 ' + state.total + ' 张')
        bar.append(backBtn, heading, countTag)
        if (state.selectedProject) {
          const renameBtn = iconButton('重命名 / 合并', 'edit-3', 'c2g-btn c2g-btn--ghost', async () => {
            const currentName = state.selectedProject
            const nextName = typeof global.prompt === 'function'
              ? global.prompt('输入新的项目名称（若输入已有项目名，则自动合并到该项目）：', currentName)
              : null
            if (!nextName || !nextName.trim() || nextName.trim() === currentName) return
            const bridge = apiBridge()
            if (typeof bridge.api !== 'function') return
            try {
              const reply = await bridge.api('gallery-project', {
                action: 'rename',
                from: currentName,
                to: nextName.trim(),
              })
              state.remoteIndex = null
              state.selectedProject = reply?.to || nextName.trim()
              state.offset = 0
              bridgeToast('项目已更新为：' + state.selectedProject)
              void load({ quiet: true })
            } catch (error) {
              bridgeToast('项目重命名失败：' + safeError(error))
            }
          })
          bar.append(renameBtn)
        }
        content.append(bar)
      }
      if (!state.items.length) {
        content.append(renderEmpty())
        renderPager()
        return
      }
      const grid = node('div', 'c2g-grid')
      grid.setAttribute('role', 'list')
      if (!state.items.some(item => item.id === state.activeId)) {
        state.activeId = state.items[0] ? state.items[0].id : ''
        state.activeIndex = 0
      } else {
        state.activeIndex = Math.max(0, state.items.findIndex(item => item.id === state.activeId))
      }
      state.items.forEach((item, index) => {
        grid.append(renderCard(item, index, state.view === 'reference'))
      })
      content.append(grid)
      renderPager()
      hydrateVisibleVersions()
    }

    function renderAll() {
      renderTabs()
      renderSummary()
      renderResults()
      renderPager()
    }

    function setItems(items, total) {
      state.items = items
      state.total = Math.max(0, total)
      if (state.offset > 0 && state.offset >= state.total) {
        state.offset = Math.max(0, (pageCount() - 1) * PAGE_SIZE)
      }
    }

    function openDetail(item) {
      state.detail = item
      renderResults()
      const back = content.querySelector('.c2g-detail-top .c2g-btn')
      if (back && typeof back.focus === 'function') back.focus({ preventScroll: false })
    }

    function backToGrid() {
      state.detail = null
      renderResults()
    }

    function viewerItems() {
      if (state.items.length) return state.items
      return state.detail ? [state.detail] : []
    }

    function releaseLightboxViewer() {
      const controller = lightboxViewer
      lightboxViewer = null
      lightboxViewerActive = false
      if (!controller || (typeof controller !== 'object' && typeof controller !== 'function')) return
      for (const method of ['destroy', 'dispose', 'unmount']) {
        if (typeof controller[method] !== 'function') continue
        try { controller[method]() } catch {}
        break
      }
    }

    function mountLightboxViewer(item, src) {
      const viewer = global.C2Viewer
      if (!item || !src || !viewer || typeof viewer.mount !== 'function') return false
      try {
        const controller = viewer.mount(lightboxImage, lightboxStage, {
          id: safeId(item.id || item.imageId || ''),
          src,
        })
        if (controller) lightboxViewer = controller
        lightboxViewerActive = true
        return true
      } catch {
        lightboxViewerActive = false
        return false
      }
    }

    function currentViewerItem() {
      const items = viewerItems()
      return state.viewerIndex >= 0 ? items[state.viewerIndex] || null : null
    }

    function showViewerAt(index) {
      const items = viewerItems()
      if (!items.length) return
      const next = Math.max(0, Math.min(items.length - 1, index))
      const item = items[next]
      const src = imageSrc(displaySource(item))
      if (!src) return
      state.viewerIndex = next
      lightboxImage.src = src
      lightboxImage.alt = item.title || '作品大图'
      lightboxCaption.textContent = (next + 1) + ' / ' + items.length + ' · ' + item.title
      lightboxPrev.disabled = next <= 0
      lightboxNext.disabled = next >= items.length - 1
      if (lightbox.open) mountLightboxViewer(item, src)
    }

    function openViewer(item) {
      const items = viewerItems()
      let index = items.findIndex(entry => entry.id === item.id)
      if (index < 0) {
        items.push(item)
        index = items.length - 1
      }
      if (!imageSrc(displaySource(item))) return
      showViewerAt(index)
      if (typeof lightbox.showModal === 'function') {
        if (!lightbox.open) lightbox.showModal()
      } else {
        lightbox.setAttribute('open', '')
      }
      const current = currentViewerItem()
      if (current) mountLightboxViewer(current, imageSrc(displaySource(current)))
    }

    function closeViewer() {
      releaseLightboxViewer()
      if (typeof lightbox.close === 'function' && lightbox.open) lightbox.close()
      else lightbox.removeAttribute('open')
      state.viewerIndex = -1
    }

    function stepViewer(delta) {
      if (!lightbox.open || state.viewerIndex < 0) return
      showViewerAt(state.viewerIndex + delta)
    }

    function stepPage(delta) {
      if (state.loading) return
      const next = state.offset + delta * PAGE_SIZE
      if (next < 0 || next >= state.total) return
      state.offset = Math.max(0, next)
      state.detail = null
      void load()
    }

    function updateChrome() {
      updateCounts()
      renderTabs()
      renderSummary()
      renderPager()
    }

    function undoDescriptor(item) {
      return {
        itemId: item.id,
        studioId: localVerdictKey(item),
        galleryIds: uniqueStrings([
          ...(item.galleryIds || []),
          SHA256.test(item.id || '') ? item.id : '',
        ]),
        title: item.title,
      }
    }

    function pushUndo(entry) {
      if (!entry) return
      state.undoStack.push(entry)
      if (state.undoStack.length > 60) state.undoStack.shift()
    }

    function findUndoTarget(descriptor) {
      if (!descriptor) return null
      const galleryIds = new Set(descriptor.galleryIds || [])
      if (SHA256.test(descriptor.itemId || '')) galleryIds.add(descriptor.itemId)
      const studioId = descriptor.studioId || ''
      const matches = allItems().filter(item => {
        if (item.id === descriptor.itemId) return true
        if (studioId && localVerdictKey(item) === studioId) return true
        return (item.galleryIds || []).some(id => galleryIds.has(id))
      })
      if (matches.length) return matches[0]
      return state.items.find(item => item.id === descriptor.itemId) || state.detail || null
    }

    function toggleFavorite(item, options = {}) {
      const desired = !isFavorite(item, state.favorites)
      const previous = !desired
      const next = new Set(state.favorites)
      for (const alias of item.aliases || []) next.delete(alias)
      next.delete(item.id)
      if (desired) {
        const canonical = canonicalFavoriteId(item)
        if (canonical) next.add(canonical)
      }
      if (!writeFavorites([...next])) {
        bridgeToast('浏览器存储不可用，收藏状态未保存')
        return false
      }
      state.favorites = next
      const source = stateObject()
      const rawItems = Array.isArray(source.items) ? source.items : []
      let matchedTask = false
      for (const raw of rawItems) {
        if (!isRecord(raw)) continue
        const aliases = taskAliases(raw, raw.src)
        if (aliases.some(alias => (item.aliases || []).includes(alias)) || raw.id === item.taskId) {
          raw.fav = desired
          matchedTask = true
        }
      }
      rememberFavoriteIntent(item, desired, matchedTask)
      const actions = actionsObject()
      if (matchedTask && typeof actions.sync === 'function') {
        try { actions.sync() } catch {}
        state.favorites = readFavorites()
      }
      syncTasks()
      if (!options.fromUndo) {
        pushUndo({
          type: 'favorite',
          ...undoDescriptor(item),
          previous,
          next: desired,
        })
      }
      if (state.detail && state.detail.id === item.id) state.detail = { ...state.detail, fav: desired }
      if (!matchesFilter(item, state.filter) && state.view !== 'reference' && state.filter === 'favorites') {
        void load({ quiet: true })
      } else {
        refreshItemViews(item)
      }
      updateChrome()
      bridgeToast(desired ? '已加入收藏' : '已取消收藏')
      return desired
    }

    function useAsReference(item) {
      const src = imageSrc(item.src)
      if (!src) {
        bridgeToast('该作品没有可用图片，无法设为参考')
        return false
      }
      const source = stateObject()
      source.ref = src
      source.refInfo = {
        source: item.kind === 'remote' ? 'gallery' : 'task',
        id: canonicalFavoriteId(item) || item.id,
        usage: 'reference',
      }
      const actions = actionsObject()
      if (typeof actions.sync === 'function') {
        try { actions.sync() } catch {}
      }
      bridgeToast('已设为参考图')
      openCreate()
      return true
    }

    function openRevision(item, mode) {
      if (!item || (mode !== 'replay' && mode !== 'revise')) return false
      const revision = global.C2Revision
      if (!revision || typeof revision.open !== 'function') {
        bridgeToast(mode === 'replay' ? '复刻接口尚未就绪' : '续改接口尚未就绪')
        return false
      }
      try {
        const result = revision.open(item, mode)
        if (result && typeof result.then === 'function') {
          result.catch(error => {
            if (!disposed) bridgeToast((mode === 'replay' ? '复刻' : '续改') + '打开失败：' + safeError(error))
          })
        }
        return result !== false
      } catch (error) {
        bridgeToast((mode === 'replay' ? '复刻' : '续改') + '打开失败：' + safeError(error))
        return false
      }
    }

    function reuseItem(item) {
      const result = taskConfigPayload(item.config, item.meta)
      if (!Object.keys(result.payload).length) {
        bridgeToast('缺少可复用参数元数据，无法复用')
        return false
      }
      const actions = actionsObject()
      if (typeof actions.apply !== 'function') {
        bridgeToast('参数复用接口尚未就绪')
        return false
      }
      try {
        const applied = actions.apply(result.payload)
        if (applied === false) {
          bridgeToast('参数复用失败，请检查当前工作流与模型')
          return false
        }
        if (item.taskId && typeof actions.pick === 'function') {
          try { actions.pick(item.taskId) } catch {}
        }
      } catch (error) {
        bridgeToast('参数复用失败：' + safeError(error))
        return false
      }
      const missing = result.missing.length ? '；缺少' + result.missing.join('、') + '，沿用当前设置' : ''
      bridgeToast('已复用作品参数' + missing)
      openCreate()
      return true
    }

    function pickItem(item) {
      if (!item.taskId) {
        bridgeToast('该作品尚未关联当前任务历史，不能设为当前画布')
        return false
      }
      const actions = actionsObject()
      if (typeof actions.pick !== 'function') {
        bridgeToast('选片接口尚未就绪')
        return false
      }
      try {
        const result = actions.pick(item.taskId)
        if (result === false) {
          bridgeToast('当前任务中未找到该作品，无法设为当前画布')
          return false
        }
      } catch (error) {
        bridgeToast('设为当前作品失败：' + safeError(error))
        return false
      }
      bridgeToast('已设为当前预览')
      return true
    }

    async function setVerdict(item, verdict, options = {}) {
      if (!item || !VERDICT_LABELS[verdict] || state.busyItems.has(item.id)) return false
      const remoteId = SHA256.test(item.id || '') ? item.id : ''
      const localKey = localVerdictKey(item)
      const current = verdictOf(item)
      if (!remoteId && !localKey) {
        bridgeToast('该作品缺少稳定的作品编号')
        return false
      }
      const previous = current || 'pending'
      state.busyItems.add(item.id)
      refreshItemViews(item)
      try {
        if (remoteId) {
          const bridge = apiBridge()
          if (typeof bridge.api !== 'function') throw Error('作品库接口尚未就绪')
          const result = await bridge.api('gallery-verdict', { id: remoteId, verdict })
          if (disposed) return false
          if (!result || result.ok !== true) throw Error(result && result.error ? result.error : '作品状态保存失败')
          const cached = (state.remoteIndex || []).filter(entry => (
            entry.id === remoteId
            || (entry.galleryIds || []).includes(remoteId)
            || (localKey && (entry.imageId === localKey || entry.studioId === localKey))
          ))
          for (const entry of cached) {
            entry.manualVerdict = verdict
            entry.pending = verdict === 'pending'
          }
        } else if (!rememberLocalVerdict(item, verdict)) {
          throw Error('浏览器存储不可用，状态未保存')
        }
        item.manualVerdict = verdict
        item.pending = verdict === 'pending'
        const rawItems = Array.isArray(stateObject().items) ? stateObject().items : []
        for (const raw of rawItems) {
          if (!isRecord(raw)) continue
          const aliases = taskAliases(raw, raw.src)
          if (raw.id === item.id || raw.image_id === localKey || aliases.includes(localKey)) {
            raw.pending = verdict === 'pending'
          }
        }
        if (state.detail && state.detail.id === item.id) {
          state.detail = item
        }
        if (!options.fromUndo) {
          pushUndo({
            type: 'verdict',
            ...undoDescriptor(item),
            previous,
            next: verdict,
          })
        }
        state.busyItems.delete(item.id)
        const visible = state.view === 'reference' || (
          matchesFilter(item, state.filter)
          && matchesQuery(item, state.q)
          && !item.trash
        )
        if (!visible) {
          void load({ quiet: true })
        } else {
          refreshItemViews(item)
          updateChrome()
        }
        if (verdict === 'adopted') triggerAutoUpscale(item)
        bridgeToast('作品状态已保存：' + VERDICT_LABELS[verdict])
        return true
      } catch (error) {
        state.busyItems.delete(item.id)
        if (!disposed) {
          refreshItemViews(item)
          bridgeToast('作品状态保存失败：' + safeError(error))
        }
        return false
      }
    }

    async function undoLast() {
      const entry = state.undoStack.pop()
      if (!entry) {
        bridgeToast('没有可撤销的操作')
        return false
      }
      const target = findUndoTarget(entry)
      if (!target) {
        bridgeToast('原作品已不在当前列表，无法撤销')
        return false
      }
      if (entry.type === 'favorite') {
        if (isFavorite(target, state.favorites) !== entry.previous) {
          toggleFavorite(target, { fromUndo: true })
          bridgeToast(entry.previous ? '已撤销取消收藏' : '已撤销收藏')
        }
        return true
      }
      if (entry.type === 'verdict') {
        const applied = await setVerdict(target, entry.previous, { fromUndo: true })
        if (applied) bridgeToast('已撤销上一步处理')
        return applied
      }
      return false
    }

    async function requestPage(section, q, offset, limit) {
      const bridge = apiBridge()
      if (typeof bridge.api !== 'function') throw Error('作品库接口尚未就绪')
      const params = new URLSearchParams({
        section,
        q: q || '',
        offset: String(offset),
        limit: String(limit),
      })
      return normalizePage(await bridge.api('gallery?' + params.toString()))
    }

    async function fetchSectionAll(section, q) {
      const output = []
      let scanning = false
      let offset = 0
      let total = 0
      for (let page = 0; page < MAX_INDEX_PAGES; page += 1) {
        const result = await requestPage(section, q, offset, FETCH_LIMIT)
        scanning = scanning || result.scanning
        if (!result.items.length) break
        output.push(...result.items)
        offset += result.items.length
        total = result.total
        if (offset >= total) break
      }
      return { items: output, scanning }
    }

    async function ensureRemoteIndex() {
      if (Array.isArray(state.remoteIndex)) return state.remoteIndex
      const [daily, experiment] = await Promise.all([fetchSectionAll('daily', ''), fetchSectionAll('experiment', '')])
      state.remoteIndex = deduplicateItems(daily.items.concat(experiment.items))
      state.scanning = daily.scanning || experiment.scanning
      return state.remoteIndex
    }

    function localFilteredItems(remoteItems) {
      const merged = mergeCollections(remoteItems, state.tasks)
      const combined = applyLocalVerdicts(merged.items.concat(merged.taskOnly), state.localVerdicts)
      const filtered = combined.filter(item => {
        if (item.trash) return false
        if (!matchesQuery(item, state.q)) return false
        if (state.view === 'reference') return true
        return matchesFilter(item, state.filter)
      })
      filtered.sort((left, right) => {
        if (right.createdAt !== left.createdAt) return right.createdAt - left.createdAt
        return left.title.localeCompare(right.title, 'zh-CN')
      })
      return filtered
    }

    async function loadReference(ticket, quiet) {
      if (!quiet) updateStatus('正在读取历史作品…', false)
      const remote = await ensureRemoteIndex()
      if (disposed || ticket !== sequence) return
      state.referenceRemote = remote
      const filtered = localFilteredItems(remote)
      setItems(filtered.slice(state.offset, state.offset + PAGE_SIZE), filtered.length)
      state.error = ''
      renderAll()
      updateStatus(state.scanning ? '后台正在扫描本机作品，当前显示已收录结果。' : '', false)
    }

    async function loadIndexed(ticket, quiet) {
      if (!quiet) updateStatus('正在读取完整作品索引…', false)
      const remote = await ensureRemoteIndex()
      if (disposed || ticket !== sequence) return
      const filtered = localFilteredItems(remote)
      state.hasProjectData = filtered.some(item => Boolean(item.project))
      if (!state.hasProjectData) {
        state.selectedProject = null
      }
      if (state.selectedProject !== null) {
        const groupItems = filtered.filter(item => (item.project || '') === state.selectedProject)
        groupItems.sort((left, right) => {
          if (Boolean(right.isOverview) !== Boolean(left.isOverview)) return right.isOverview ? 1 : -1
          if (right.createdAt !== left.createdAt) return right.createdAt - left.createdAt
          return left.title.localeCompare(right.title, 'zh-CN')
        })
        state.projects = []
        setItems(groupItems.slice(state.offset, state.offset + PAGE_SIZE), groupItems.length)
      } else if (isProjectGridActive()) {
        const allGroups = buildProjectGroups(filtered, state.favorites)
        state.projectCounts = {
          all: allGroups.length,
          theme: allGroups.filter(g => g.kind === 'theme').length,
          comfy: allGroups.filter(g => g.kind === 'comfy').length,
          test: allGroups.filter(g => g.kind === 'test').length,
        }
        if (state.projectCategory === 'theme' && state.projectCounts.theme === 0) {
          state.projectCategory = 'all'
        } else if (state.projectCategory !== 'all' && state.projectCounts[state.projectCategory] === 0) {
          state.projectCategory = state.projectCounts.theme > 0 ? 'theme' : 'all'
        }
        const visibleGroups = state.projectCategory === 'all'
          ? allGroups
          : allGroups.filter(g => g.kind === state.projectCategory)
        state.projects = visibleGroups.slice(state.offset, state.offset + PAGE_SIZE)
        setItems([], visibleGroups.length)
      } else {
        state.projects = []
        setItems(filtered.slice(state.offset, state.offset + PAGE_SIZE), filtered.length)
      }
      state.error = ''
      renderAll()
      updateStatus(state.scanning ? '后台正在扫描本机作品，当前显示已收录结果。' : '', false)
    }

    async function load(options = {}) {
      if (disposed) return
      const ticket = ++sequence
      state.loading = true
      state.error = ''
      syncTasks()
      state.localVerdicts = readLocalVerdicts()
      updateCounts()
      renderSummary()
      renderPager()
      if (!options.quiet) {
        if (state.view === 'reference') renderResults()
        else if (!state.items.length) renderResults()
      }
      try {
        if (state.view === 'reference') await loadReference(ticket, options.quiet)
        else await loadIndexed(ticket, options.quiet)
      } catch (error) {
        if (disposed || ticket !== sequence) return
        state.error = safeError(error)
        state.items = []
        state.total = 0
        renderAll()
        updateStatus(state.error, true)
      } finally {
        if (!disposed && ticket === sequence) {
          state.loading = false
          renderSummary()
          renderPager()
          if (state.error || (!state.items.length && !state.projects.length && !state.detail)) renderResults()
        }
      }
    }

    function scheduleScanPoll() {
      clearTimeout(pollTimer)
      pollTimer = setTimeout(() => {
        if (disposed || state.scanning) return
        if (state.view !== 'reference') {
          void load({ quiet: true })
        }
      }, 4000)
    }

    async function refreshGallery() {
      if (state.scanBusy) return
      const bridge = apiBridge()
      if (typeof bridge.api !== 'function') {
        updateStatus('作品库接口尚未就绪', true)
        return
      }
      state.scanBusy = true
      renderPager()
      updateStatus('正在请求刷新本机作品索引…', false)
      try {
        const result = await bridge.api('gallery-scan', {})
        if (disposed) return
        if (result && result.ok === false) {
          updateStatus('刷新失败：' + safeError(result.error), true)
          return
        }
        state.remoteIndex = null
        state.referenceRemote = null
        state.versions.clear()
        state.scanning = Boolean(result && result.scanning)
        await load({ quiet: true })
        if (disposed) return
        if (state.error) return
        updateStatus(state.scanning ? '作品库正在后台扫描，当前显示已收录结果。' : '作品库已刷新。', false)
        if (state.scanning) scheduleScanPoll()
      } catch (error) {
        if (!disposed) updateStatus('刷新失败：' + safeError(error), true)
      } finally {
        if (!disposed) {
          state.scanBusy = false
          renderPager()
        }
      }
    }

    function onStudioChange() {
      if (disposed) return
      clearTimeout(studioTimer)
      studioTimer = setTimeout(() => {
        if (disposed) return
        state.favorites = readFavorites()
        state.localVerdicts = readLocalVerdicts()
        syncTasks()
        if (!state.remoteIndex) {
          renderAll()
          return
        }
        const refreshed = localFilteredItems(state.remoteIndex)
        const sameItems = refreshed.length === state.total
          && state.items.every((item, index) => refreshed[index] && refreshed[index].id === item.id)
        if (state.detail) {
          const nextDetail = refreshed.find(item => item.id === state.detail.id)
            || refreshed.find(item => item.aliases.some(alias => state.detail.aliases.includes(alias)))
          if (nextDetail) state.detail = nextDetail
          renderResults()
          updateChrome()
          return
        }
        if (sameItems) {
          state.items.forEach((item, index) => {
            Object.assign(item, refreshed[index])
            refreshItemViews(item)
          })
          updateChrome()
        } else {
          setItems(refreshed.slice(state.offset, state.offset + PAGE_SIZE), refreshed.length)
          renderAll()
        }
      }, 0)
    }

    function onStorage(event) {
      if (disposed) return
      if (event && event.key && event.key !== FAVORITES_KEY && event.key !== VERDICTS_KEY) return
      if (!event || !event.key || event.key === FAVORITES_KEY) {
        state.favorites = readFavorites()
        for (const item of state.items) refreshItemViews(item)
        if (state.detail) refreshDetail(state.detail)
        if (state.filter === 'favorites') void load({ quiet: true })
        else updateChrome()
      }
      if (!event || !event.key || event.key === VERDICTS_KEY) {
        state.localVerdicts = readLocalVerdicts()
        if (state.filter === 'pending') void load({ quiet: true })
        else {
          for (const item of state.items) {
            if (item.kind !== 'task') continue
            item.manualVerdict = state.localVerdicts[localVerdictKey(item)] || ''
            refreshItemViews(item)
          }
          updateChrome()
        }
      }
    }

    function activeItem() {
      return state.items[state.activeIndex]
        || state.items.find(item => item.id === state.activeId)
        || state.items[0]
        || null
    }

    function stepDetail(delta) {
      if (!state.detail || !state.items.length) return
      const index = state.items.findIndex(item => item.id === state.detail.id)
      const next = index >= 0 ? index + delta : 0
      if (next < 0 || next >= state.items.length) return
      state.detail = state.items[next]
      state.activeIndex = next
      state.activeId = state.detail.id
      renderResults()
      const back = content.querySelector('.c2g-detail-top .c2g-btn')
      if (back && typeof back.focus === 'function') back.focus({ preventScroll: true })
    }

    function applyShortcutVerdict(item, key) {
      const verdict = VERDICTS.find(entry => entry.key === key)
      if (verdict) void setVerdict(item, verdict.id)
    }

    function onDocumentKeydown(event) {
      if (disposed || !event || event.defaultPrevented) return
      const target = event.target
      const tag = target && target.tagName ? String(target.tagName).toUpperCase() : ''
      const editable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)
      if (lightbox.open) {
        if (event.key === 'ArrowLeft') {
          event.preventDefault()
          stepViewer(-1)
        } else if (event.key === 'ArrowRight') {
          event.preventDefault()
          stepViewer(1)
        }
        return
      }
      if (editable) return
      const modifier = event.ctrlKey || event.metaKey
      if (modifier && !event.altKey && String(event.key || '').toLowerCase() === 'z') {
        event.preventDefault()
        if (!event.repeat) void undoLast()
        return
      }
      if (state.detail) {
        if (event.key === 'Escape') {
          event.preventDefault()
          backToGrid()
        } else if (event.key === 'ArrowLeft' && !modifier) {
          event.preventDefault()
          stepDetail(-1)
        } else if (event.key === 'ArrowRight' && !modifier) {
          event.preventDefault()
          stepDetail(1)
        } else if (event.key === ' ' && tag !== 'BUTTON' && tag !== 'A') {
          event.preventDefault()
          openViewer(state.detail)
        } else if (!modifier && !event.repeat && ['1', '2', '3'].includes(event.key)) {
          event.preventDefault()
          applyShortcutVerdict(state.detail, event.key)
        }
        return
      }
      if (event.key === '/' && !modifier) {
        event.preventDefault()
        searchInput.focus()
        return
      }
      if (event.key === 'ArrowLeft' && !modifier) {
        event.preventDefault()
        focusCard(state.activeIndex - 1)
        return
      }
      if (event.key === 'ArrowRight' && !modifier) {
        event.preventDefault()
        focusCard(state.activeIndex + 1)
        return
      }
      if (event.key === ' ' && !modifier && tag !== 'BUTTON' && tag !== 'A') {
        const item = activeItem()
        if (item) {
          event.preventDefault()
          openViewer(item)
        }
        return
      }
      if (!modifier && !event.repeat && ['1', '2', '3'].includes(event.key)) {
        const item = activeItem()
        if (item) {
          event.preventDefault()
          applyShortcutVerdict(item, event.key)
        }
      }
    }

    let wheelLockedUntil = 0
    function onLightboxWheel(event) {
      if (!lightbox.open || !event) return
      if (lightboxViewerActive) return
      const delta = Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX
      if (!delta) return
      event.preventDefault()
      if (Date.now() < wheelLockedUntil) return
      wheelLockedUntil = Date.now() + 180
      stepViewer(delta > 0 ? 1 : -1)
    }

    function onTabsWheel(event) {
      if (!event || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      if (tabs.scrollWidth <= tabs.clientWidth) return
      event.preventDefault()
      tabs.scrollLeft += event.deltaY
    }

    function onSearchInput() {
      clearTimeout(searchTimer)
      searchTimer = setTimeout(() => {
        if (disposed) return
        state.q = cleanText(searchInput.value, 160).replace(/\s+/g, ' ')
        state.offset = 0
        state.detail = null
        state.activeId = ''
        void load()
      }, 240)
    }

    function onLightboxClick(event) {
      if (event.target === lightbox) closeViewer()
    }

    function onLightboxClose() {
      releaseLightboxViewer()
      state.viewerIndex = -1
    }

    searchInput.addEventListener('input', onSearchInput)
    tabs.addEventListener('wheel', onTabsWheel, { passive: false })
    lightbox.addEventListener('click', onLightboxClick)
    lightbox.addEventListener('wheel', onLightboxWheel, { passive: false })
    lightbox.addEventListener('close', onLightboxClose)
    global.addEventListener('studio:change', onStudioChange)
    global.addEventListener('storage', onStorage)
    document.addEventListener('keydown', onDocumentKeydown)

    syncTasks()
    renderAll()
    void load()

    return function cleanup() {
      if (disposed) return
      disposed = true
      sequence += 1
      clearTimeout(searchTimer)
      clearTimeout(studioTimer)
      clearTimeout(pollTimer)
      global.removeEventListener('studio:change', onStudioChange)
      global.removeEventListener('storage', onStorage)
      document.removeEventListener('keydown', onDocumentKeydown)
      searchInput.removeEventListener('input', onSearchInput)
      tabs.removeEventListener('wheel', onTabsWheel)
      lightbox.removeEventListener('click', onLightboxClick)
      lightbox.removeEventListener('wheel', onLightboxWheel)
      lightbox.removeEventListener('close', onLightboxClose)
      state.cards.clear()
      state.busyItems.clear()
      closeViewer()
      if (host.firstChild === shell) host.removeChild(shell)
    }
  }

  global.C2Gallery = {
    mount(host, key) {
      return createGalleryView(host, key)
    },
  }
  installFavoriteGuard()
})(window)
