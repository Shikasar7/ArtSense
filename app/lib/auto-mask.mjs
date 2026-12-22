import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {readFamilySourceSync} from './family-source.mjs'
import {maskLimit, readRegisteredMask, registerMask} from './mask-registry.mjs'
import {validateMaskPng} from './pixel-executor.mjs'
import {isPngBuffer, parsePngChunks} from './pngmeta.mjs'

const MAX_TARGET_LENGTH = 48
const MAX_CHINESE_TARGET = 24
const MAX_CONFIG_BYTES = 4096
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const CHINESE = /[\u3400-\u9fff]/u
const ENGLISH_TARGET = /^[a-z][a-z -]{0,47}$/
const ANIMATION_CHUNKS = new Set(['acTL', 'fcTL', 'fdAT'])

// 仅用于常见中文物体优先映射成短英文；未命中时仍把中文短目标交给视觉识别。
const CHINESE_OBJECTS = [
  ['笔记本电脑', 'laptop'], ['玻璃杯', 'glass'], ['马克杯', 'mug'], ['茶杯', 'cup'],
  ['水杯', 'cup'], ['杯子', 'cup'], ['花瓶', 'vase'], ['瓶子', 'bottle'],
  ['酒瓶', 'bottle'], ['盘子', 'plate'], ['碟子', 'plate'], ['碗', 'bowl'],
  ['勺子', 'spoon'], ['叉子', 'fork'], ['水壶', 'kettle'], ['茶壶', 'teapot'],
  ['桌子', 'table'], ['餐桌', 'table'], ['椅子', 'chair'], ['沙发', 'sofa'],
  ['台灯', 'lamp'], ['花朵', 'flower'], ['鲜花', 'flower'], ['花', 'flower'],
  ['盆栽', 'plant'], ['植物', 'plant'], ['草地', 'grass'], ['树', 'tree'],
  ['猫', 'cat'], ['狗', 'dog'], ['鸟', 'bird'], ['鱼', 'fish'], ['马', 'horse'],
  ['人', 'person'], ['人物', 'person'], ['脸', 'face'], ['头发', 'hair'],
  ['衣服', 'clothing'], ['衬衫', 'shirt'], ['外套', 'jacket'], ['裙子', 'skirt'],
  ['裤子', 'pants'], ['帽子', 'hat'], ['鞋', 'shoe'], ['鞋子', 'shoe'],
  ['房子', 'house'], ['建筑', 'building'], ['窗户', 'window'], ['门', 'door'],
  ['墙', 'wall'], ['天空', 'sky'], ['云', 'cloud'], ['太阳', 'sun'],
  ['月亮', 'moon'], ['山', 'mountain'], ['海', 'sea'], ['水', 'water'],
  ['背景', 'background'], ['前景', 'foreground'], ['苹果', 'apple'],
  ['香蕉', 'banana'], ['橙子', 'orange'], ['水果', 'fruit'], ['书', 'book'],
  ['手机', 'phone'], ['电脑', 'computer'], ['显示器', 'monitor'], ['汽车', 'car'],
  ['自行车', 'bicycle'], ['床', 'bed'], ['枕头', 'pillow'], ['地毯', 'rug'],
].sort((a, b) => b[0].length - a[0].length)

const CHINESE_ACTION = '(?:替换成|替换为|更换成|更换为|修改成|修改为|改成|改为|调成|调为|变成|变为|转成|转为|涂成|染成|换成|换为|移除|去掉|删除|删掉|擦除|消除|去除|抹掉|拿掉|换掉|替换掉|替换|更换|修改|调整|重绘|编辑|(?:改|调|变|涂|染)(?=成|为|得|蓝|红|绿|黄|白|黑|紫|粉|橙|灰|棕|青))'
const ENGLISH_COLORS = '(?:blue|red|green|yellow|orange|purple|pink|black|white|gr[ae]y|brown|cyan|teal)'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function validateOriginalPng(value) {
  const bytes = Buffer.isBuffer(value)
    ? value
    : value instanceof Uint8Array
      ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      : null
  if (!bytes || !isPngBuffer(bytes)) {
    throw Error('自动选区只支持 PNG 原图，请先转换为普通 8 位无透明 PNG。')
  }
  let chunks
  try {
    chunks = parsePngChunks(bytes)
  } catch {
    throw Error('原图 PNG 无效，请重新导出为普通 8 位无透明 PNG。')
  }
  if (chunks.length < 3 || chunks[0]?.type !== 'IHDR' || chunks[0].data.length !== 13) {
    throw Error('原图 PNG 文件头无效，请重新导出为普通 8 位无透明 PNG。')
  }

  let totalBytes = 8
  let headers = 0
  let sawIdat = false
  let idatClosed = false
  let sawIend = false
  for (const entry of chunks) {
    totalBytes += 12 + entry.data.length
    if (ANIMATION_CHUNKS.has(entry.type)) throw Error('自动选区不接受动画 PNG 原图。')
    if (entry.type === 'tRNS') throw Error('自动选区不接受透明通道或 tRNS 原图。')
    if (entry.type === 'eXIf') throw Error('自动选区不接受带方向信息的 PNG 原图。')
    if (/^[A-Z]/.test(entry.type) && !['IHDR', 'PLTE', 'IDAT', 'IEND'].includes(entry.type)) {
      throw Error(`原图 PNG 包含不支持的关键块：${entry.type}`)
    }
    if (entry.type === 'IHDR') {
      headers += 1
      if (headers !== 1) throw Error('原图 PNG 的 IHDR 重复。')
    } else if (entry.type === 'IDAT') {
      if (idatClosed) throw Error('原图 PNG 的 IDAT 必须连续。')
      sawIdat = true
    } else if (entry.type === 'IEND') {
      if (entry.data.length !== 0) throw Error('原图 PNG 的 IEND 无效。')
      sawIend = true
    } else if (sawIdat) {
      idatClosed = true
    }
  }
  if (totalBytes !== bytes.length || !sawIdat || !sawIend || chunks.at(-1)?.type !== 'IEND') {
    throw Error('原图 PNG 块结构无效，请重新导出。')
  }

  const header = chunks[0].data
  const width = header.readUInt32BE(0)
  const height = header.readUInt32BE(4)
  if (!width || !height || width > 100000 || height > 100000) throw Error('原图尺寸无效。')
  if (header[8] !== 8) throw Error('自动选区只支持 8 位 PNG 原图。')
  if (header[9] === 4 || header[9] === 6) {
    throw Error('自动选区不接受带透明通道的 PNG 原图，请转换为无透明 RGB PNG。')
  }
  if (header[9] !== 0 && header[9] !== 2) {
    throw Error('自动选区只接受普通 8 位灰度或 RGB PNG 原图。')
  }
  if (header[10] !== 0 || header[11] !== 0 || header[12] !== 0) {
    throw Error('自动选区只接受非隔行的普通 PNG 原图。')
  }
  return {width, height}
}

function extractPosition(instruction) {
  const text = instruction.toLowerCase()
  const hCandidates = []
  const vCandidates = []
  const addH = (pos, pattern) => {
    const match = pattern.exec(text)
    if (match) hCandidates.push({pos, index: match.index})
  }
  const addV = (pos, pattern) => {
    const match = pattern.exec(text)
    if (match) vCandidates.push({pos, index: match.index})
  }
  addH('left', /最?左(?:上|下)?(?:侧|边|面|方|角|部)?|\bleft(?:most|[- ]?side)?\b/i)
  addH('right', /最?右(?:上|下)?(?:侧|边|面|方|角|部)?|\bright(?:most|[- ]?side)?\b/i)
  addH('center', /中央|正中|中间|中心|\b(?:in\s+the\s+)?(?:center|middle)\b/i)
  addV('top', /最?(?:左|右)?上(?:侧|边|面|方|角|部)?|顶部|\b(?:top|upper)(?:[- ]?(?:left|right))?\b/i)
  addV('bottom', /最?(?:左|右)?下(?:侧|边|面|方|角|部)?|底部|\b(?:bottom|lower)(?:[- ]?(?:left|right))?\b/i)
  hCandidates.sort((a, b) => a.index - b.index)
  vCandidates.sort((a, b) => a.index - b.index)
  const h = hCandidates[0]?.pos ?? ''
  const v = vCandidates[0]?.pos ?? ''
  if (v && (h === 'left' || h === 'right')) return `${v}-${h}`
  if (h) return h
  if (v) return v
  return ''
}

function mappedChineseTargetHits(phrase) {
  const hits = []
  for (const [chinese, english] of CHINESE_OBJECTS) {
    let offset = 0
    while (offset < phrase.length) {
      const index = phrase.indexOf(chinese, offset)
      if (index < 0) break
      const end = index + chinese.length
      if (!hits.some(hit => index < hit.end && end > hit.start)) {
        hits.push({start: index, end, target: english})
      }
      offset = end
    }
  }
  return hits.sort((a, b) => a.start - b.start)
}

function mappedChineseTargets(phrase) {
  return [...new Set(mappedChineseTargetHits(phrase).map(hit => hit.target))]
}

function shortChinesePhrase(value) {
  let phrase = value
    .replace(/[，。；;,.!?！？]/g, '')
    .replace(/^(?:请帮我|请|帮我|麻烦|直接|重新|只|仅|局部|把|将|对|给|图片|图像|画面|照片|图中|图里)+/u, '')
    .trim()
  phrase = phrase.replace(/(?:的)?(?:颜色|色彩|色调)+$/u, '')
  const possessive = phrase.lastIndexOf('的')
  if (possessive >= 0) phrase = phrase.slice(possessive + 1)
  phrase = phrase
    .replace(/^(?:最?左(?:侧|边|面|方|部)?|最?右(?:侧|边|面|方|部)?|中间|中央|正中|中心)+/u, '')
    .replace(/^(?:这个|那个|这些|那些|这只|那只|一个|一只|两个|两只|几个|其中的?)+/u, '')
    .replace(/(?:都|也|一起)+$/u, '')
    .trim()
  if (!phrase || !CHINESE.test(phrase) || phrase.length > MAX_CHINESE_TARGET || CONTROL.test(phrase)) {
    return ''
  }
  if (/^(?:浅|深|亮|暗|淡|鲜艳|柔和|的)*(?:红|蓝|绿|黄|白|黑|紫|粉|橙|灰|棕|青|金|银|彩)色?(?:调)?$/u.test(phrase)) {
    return ''
  }
  return phrase
}

function chineseTarget(instruction, position) {
  if ((instruction.match(/[把将]/g) ?? []).length > 1) {
    throw Error('检测到多个可能对象，请用 target 指定要修改的那一个物体。')
  }
  let phrase = ''
  const ba = new RegExp(`[把将]\\s*([^，。；,;]{1,80}?)\\s*(?:的?(?:颜色|色彩|色调))?\\s*${CHINESE_ACTION}`, 'u').exec(instruction)
  if (ba) {
    phrase = ba[1]
  } else {
    const action = new RegExp(CHINESE_ACTION, 'u').exec(instruction)
    if (!action) return ''
    const before = instruction.slice(0, action.index)
      .replace(/^(?:请帮我|请|帮我|麻烦|直接|重新|只|仅|局部|把|将|对|给)+/u, '')
      .trim()
    if (before) {
      phrase = before
    } else {
      let after = instruction.slice(action.index + action[0].length)
        .split(/[，。；,;]/u)[0]
        .replace(/^(?:一下|掉|除|去|成|为|得)+/u, '')
      const laterAction = new RegExp(CHINESE_ACTION, 'u').exec(after)
      if (laterAction?.index > 0) after = after.slice(0, laterAction.index)
      phrase = after
        .replace(/(?:的)?(?:颜色|色彩|色调)(?:改|调|变|换|转)?(?:成|为|得)?.*$/u, '')
        .replace(/(?:变成|改为|调成|变为|转成|转为|涂成|染成|为|成)[^，。；,;]{0,20}色.*$/u, '')
    }
  }
  const rawPhrase = phrase
  if (/(?:两个|两只|几(?:个|只)|多(?:个|只)|所有|全部)/u.test(rawPhrase)) {
    throw Error('检测到多个可能对象，请指定位置，或用 target 指定其中一个物体。')
  }
  const rawHits = mappedChineseTargetHits(rawPhrase)
  if (rawHits.length > 1) {
    throw Error('检测到多个可能对象，请用 target 指定要修改的那一个物体。')
  }
  if (/(?:和|与|以及|跟|及|、)/u.test(rawPhrase) && /(?:都|一起|左.*右|右.*左|上.*下|下.*上)/u.test(rawPhrase)) {
    throw Error('检测到多个可能对象，请指定位置，或用 target 指定其中一个物体。')
  }
  phrase = shortChinesePhrase(phrase)
  if (!phrase) return ''
  if (!position && /(?:都|一起)/u.test(rawPhrase)) {
    throw Error('检测到多个可能对象，请指定位置，或用 target 指定其中一个物体。')
  }
  const targets = mappedChineseTargets(phrase)
  if (targets.length > 1) {
    throw Error('检测到多个可能对象，请用 target 指定要修改的那一个物体。')
  }
  return targets[0] ?? phrase
}

function normalizeEnglishPhrase(value) {
  let phrase = value.trim().toLowerCase()
  phrase = phrase.replace(/\s+(?:on|in|at|near|by|under|above|beside|next\s+to|from)\s+.*$/i, '')
  phrase = phrase.replace(/^(?:(?:the|a|an|this|that|these|those|my|your|our|its|his|her|some|one)\s+)+/i, '')
  let words = phrase.split(/\s+/).filter(Boolean)
  const removable = new Set([
    'red', 'blue', 'green', 'yellow', 'orange', 'purple', 'pink', 'black',
    'white', 'gray', 'grey', 'brown', 'cyan', 'teal', 'small', 'large', 'big',
    'little', 'old', 'new', 'left', 'right', 'center', 'middle', 'ceramic',
    'wooden', 'metal', 'plastic', 'whole',
  ])
  if (words.length > 1) words = words.filter(word => !removable.has(word))
  phrase = words.join(' ').replace(/[^a-z -]/g, '').trim()
  if (!phrase || phrase.length > MAX_TARGET_LENGTH || !ENGLISH_TARGET.test(phrase)) return ''
  const stop = new Set([
    'it', 'this', 'that', 'them', 'they', 'these', 'those', 'image', 'picture',
    'photo', 'everything', 'thing', 'something', 'anything', 'object', 'area',
    'region', 'section', 'part', 'all',
  ])
  if (stop.has(phrase)) return ''
  if (/\s/.test(phrase)) phrase = phrase.split(/\s+/).at(-1)
  return stop.has(phrase) ? '' : phrase
}

function englishTarget(instruction) {
  const text = instruction.trim().toLowerCase()
  const patterns = [
    /(?:change|recolor|recolour|paint|adjust|modify|turn)\s+(?:the\s+)?(?:colou?r|tone)\s+of\s+(?:the\s+)?(.+?)(?:\s+(?:to|into)\s+.*)?$/,
    /(?:change|recolor|recolour|paint|adjust|modify|turn)\s+(?:the\s+)?(.+?)(?:'s)?\s+(?:colou?r|tone)\s+(?:to|into)\b/,
    /(?:replace|swap|substitute)\s+(?:the\s+)?(.+?)\s+(?:with|by|for)\b/,
    /(?:remove|delete|erase|clear|take out|get rid of)\s+(?:the\s+)?(.+?)(?:[,.!?;]|$)/,
    new RegExp(`(?:make|turn|paint|recolor|recolour)\\s+(?:the\\s+)?(.+?)\\s+${ENGLISH_COLORS}\\b`),
    /(?:change|recolor|recolour|paint|turn|make|set|edit|modify|adjust|repaint|retouch)\s+(?:the\s+)?(.+?)(?:\s+(?:to|into)\s+.*)?$/,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (!match) continue
    const raw = match[1]
    if (/[,&]|\band\b|\bor\b|\//.test(raw)) {
      throw Error('检测到多个可能对象，请用 target 指定要修改的那一个物体。')
    }
    if (/\b(?:both|two|three|several|multiple|all)\b/.test(raw)) {
      throw Error('检测到多个可能对象，请指定位置，或用 target 指定其中一个物体。')
    }
    const target = normalizeEnglishPhrase(raw)
    if (target) return target
  }
  return ''
}

function normalizeExplicitTarget(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') throw Error('target 请填写简短英文或中文物体名。')
  const text = value.trim()
  if (!text || CONTROL.test(text) || text.length > MAX_TARGET_LENGTH || /[\\/<>]/.test(text)
    || /^[a-z][a-z0-9+.-]*:/i.test(text)) {
    throw Error('target 请填写简短英文或中文物体名。')
  }
  if (CHINESE.test(text)) {
    const mapped = mappedChineseTargets(text)
    if (mapped.length > 1) throw Error('检测到多个可能对象，请只指定一个 target。')
    if (mapped.length === 1) return mapped[0]
    if (text.length > MAX_CHINESE_TARGET) throw Error('target 请填写简短物体名。')
    return text
  }
  const target = text.toLowerCase().replace(/\s+/g, ' ')
  if (!ENGLISH_TARGET.test(target)) throw Error('target 请填写简短英文物体名，例如 cup。')
  return target
}

function resolveTarget(instruction, explicitTarget) {
  const position = extractPosition(instruction)
  const explicit = normalizeExplicitTarget(explicitTarget)
  if (explicit) return {target: explicit, position}
  const chinese = CHINESE.test(instruction) ? chineseTarget(instruction, position) : ''
  if (chinese) return {target: chinese, position}
  return {target: englishTarget(instruction), position}
}

function safeMetric(value, name, maximum) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > maximum) {
    throw Error(`自动选区返回的 ${name} 无效。`)
  }
  return value
}

function normalizeSegmentResult(value) {
  if (!isRecord(value)) throw Error('自动选区服务返回了无效结果。')
  const mask = Buffer.isBuffer(value.mask)
    ? Buffer.from(value.mask)
    : value.mask instanceof Uint8Array
      ? Buffer.from(value.mask)
      : null
  if (!mask || !mask.length || mask.length > maskLimit) {
    throw Error('自动选区返回的遮罩格式无效。')
  }
  return {
    mask,
    confidence: safeMetric(value.confidence, '置信度', 1),
    coverage: safeMetric(value.coverage, '覆盖率', 1),
    featherPx: safeMetric(value.featherPx, '羽化参数', Number.MAX_SAFE_INTEGER),
  }
}

function safeSegmentError(error) {
  const message = cleanText(error?.message)
  if (message && message.length <= 400 && !CONTROL.test(message) && !/[\\/]|^[a-z]:/i.test(message)) {
    return Error(message)
  }
  return Error('自动选区失败，请改用手动遮罩。')
}

async function defaultSegmentRegion(args) {
  let module
  try {
    module = await import('./region-render.mjs')
  } catch {
    throw Error('本机区域识别模块不可用，请改用手动遮罩。')
  }
  if (typeof module.segmentRegion !== 'function') {
    throw Error('本机区域识别接口不可用，请改用手动遮罩。')
  }
  return module.segmentRegion(args)
}

function cacheDirectory(root, create = false) {
  const dir = path.join(root, 'auto-masks')
  if (create) {
    try { fs.mkdirSync(dir, {recursive: true}) } catch { return null }
  }
  const stat = fs.lstatSync(dir, {throwIfNoEntry: false})
  if (!stat) return null
  if (stat.isSymbolicLink() || !stat.isDirectory()) return null
  return dir
}

function extractTargetQualifiers(instruction) {
  if (typeof instruction !== 'string' || !instruction) return ''
  let subject = instruction
  const ba = new RegExp(`[把将]\\s*([^，。；,;]{1,80}?)\\s*(?:的?(?:颜色|色彩|色调))?\\s*${CHINESE_ACTION}`, 'u').exec(instruction)
  if (ba) subject = ba[1]
  else {
    const en = /(?:change|recolor|recolour|paint|turn|make|replace|remove|delete|edit|modify)\s+(?:the\s+)?(.+?)(?:\s+(?:to|into|with|by|for)\b|[,.!?;]|$)/i.exec(instruction)
    if (en) subject = en[1]
  }
  const zhHits = [...subject.matchAll(/(?:浅|深|亮|暗|淡|鲜艳)?(?:红|蓝|绿|黄|白|黑|紫|粉|橙|灰|棕|青|金|银)色?|陶瓷|玻璃|木质|木头|金属|塑料|小号|大号|透明/gu)].map(m => m[0])
  const enHits = [...subject.toLowerCase().matchAll(/\b(?:red|blue|green|yellow|orange|purple|pink|black|white|gray|grey|brown|cyan|teal|silver|gold|ceramic|glass|wooden|metal|plastic|small|large|big|little)\b/g)].map(m => m[0])
  return [...new Set([...zhHits, ...enHits])].sort().join('|')
}

function cacheDescriptor({imageDigest, width, height, target, position, instruction}) {
  const qualifier = target ? extractTargetQualifiers(instruction) : ''
  return {
    version: 1,
    imageDigest,
    width,
    height,
    target,
    position,
    query: target ? qualifier : instruction.replace(/\s+/g, ' ').trim().toLowerCase(),
    polarity: 'white_edit',
  }
}

function cacheFile(root, descriptor) {
  const dir = cacheDirectory(root, false)
  if (!dir) return null
  const id = sha256(JSON.stringify(descriptor))
  return {dir, file: path.join(dir, `${id}.json`)}
}

function readCachedMask(root, descriptor) {
  const located = cacheFile(root, descriptor)
  if (!located) return null
  try {
    const stat = fs.lstatSync(located.file, {throwIfNoEntry: false})
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null
    const saved = JSON.parse(fs.readFileSync(located.file, 'utf8'))
    if (!isRecord(saved)
      || saved.version !== descriptor.version
      || saved.imageDigest !== descriptor.imageDigest
      || saved.width !== descriptor.width
      || saved.height !== descriptor.height
      || saved.target !== descriptor.target
      || saved.position !== descriptor.position
      || saved.query !== descriptor.query
      || saved.polarity !== descriptor.polarity
      || typeof saved.maskId !== 'string'
      || !/^[a-f0-9]{64}\.png$/.test(saved.maskId)) return null
    const bytes = readRegisteredMask(root, saved.maskId)
    if (!bytes) return null
    const dimensions = validateMaskPng(bytes)
    if (dimensions.width !== descriptor.width || dimensions.height !== descriptor.height) return null
    return {
      mask: {source: 'reference', id: saved.maskId, polarity: 'white_edit'},
      summary: {
        target: descriptor.target,
        confidence: safeMetric(saved.confidence, '置信度', 1),
        coverage: safeMetric(saved.coverage, '覆盖率', 1),
        featherPx: safeMetric(saved.featherPx, '羽化参数', Number.MAX_SAFE_INTEGER),
      },
    }
  } catch {
    return null
  }
}

function writeCachedMask(root, descriptor, registered, summary) {
  const dir = cacheDirectory(root, true)
  if (!dir) return
  const id = sha256(JSON.stringify(descriptor))
  const file = path.join(dir, `${id}.json`)
  try {
    const stat = fs.lstatSync(file, {throwIfNoEntry: false})
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) return
    fs.writeFileSync(file, JSON.stringify({
      ...descriptor,
      maskId: registered.id,
      confidence: summary.confidence,
      coverage: summary.coverage,
      featherPx: summary.featherPx,
    }), {mode: 0o600})
  } catch {}
}

export async function buildAutoMask(options = {}) {
  const {root, studio, editSource, instruction, target} = options
  if (typeof root !== 'string' || !root.trim()) throw Error('Studio 数据目录不可用。')
  if (typeof instruction !== 'string' || !instruction.trim()) throw Error('请说明要局部修改的内容。')
  const resolved = resolveTarget(instruction, target)

  let image
  try {
    image = readFamilySourceSync({root, studio, source: editSource})
  } catch (error) {
    throw error instanceof Error ? error : Error('编辑原图不可用，请重新选择。')
  }
  const strict = validateOriginalPng(image.bytes)
  if (strict.width !== image.width || strict.height !== image.height) {
    throw Error('原图 PNG 尺寸与读取结果不一致，请重新导出。')
  }
  const digest = sha256(image.bytes)
  if (digest !== image.digest) throw Error('原图摘要校验失败，请重新选择。')

  const descriptor = cacheDescriptor({
    imageDigest: digest,
    width: image.width,
    height: image.height,
    target: resolved.target,
    position: resolved.position,
    instruction,
  })
  const cached = readCachedMask(root, descriptor)
  if (cached) return {...cached, imageDigest: digest}

  const runner = typeof options.segmentRegion === 'function'
    ? options.segmentRegion
    : defaultSegmentRegion
  let raw
  try {
    raw = await runner({
      client: options.client,
      workflows: options.workflows,
      family: options.family,
      root,
      studio,
      editSource: {source: image.source, id: image.id},
      imageDigest: digest,
      width: image.width,
      height: image.height,
      target: resolved.target,
      position: resolved.position,
      vision: options.vision,
      instruction,
      bytes: image.bytes,
    })
  } catch (error) {
    throw safeSegmentError(error)
  }
  const result = normalizeSegmentResult(raw)
  const dimensions = validateMaskPng(result.mask)
  if (dimensions.width !== image.width || dimensions.height !== image.height) {
    throw Error('自动遮罩尺寸与原图不一致，请改用手动遮罩。')
  }
  const registered = await registerMask(root, result.mask, validateMaskPng)
  if (!registered || registered.source !== 'reference'
    || typeof registered.id !== 'string' || !/^[a-f0-9]{64}\.png$/.test(registered.id)
    || registered.width !== image.width || registered.height !== image.height) {
    throw Error('自动遮罩保存后复核失败，请重试或改用手动遮罩。')
  }
  const summary = {
    target: resolved.target,
    confidence: result.confidence,
    coverage: result.coverage,
    featherPx: result.featherPx,
  }
  writeCachedMask(root, descriptor, registered, summary)
  return {
    mask: {source: 'reference', id: registered.id, polarity: 'white_edit'},
    imageDigest: digest,
    summary,
  }
}
