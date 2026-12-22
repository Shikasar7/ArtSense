import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

const FILE_NAME = 'p7-experience.json'
const HEX_ID = /^[0-9a-f]{64}$/
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const ROW_KEYS = Object.freeze([
  'project', 'workflow', 'keywords', 'baseId', 'loraId',
  'strength', 'summary', 'artifactId', 'experimentId',
])
const QUERY_KEYS = new Set(['project', 'prompt', 'workflow', 'models'])

const LIMITS = Object.freeze({
  root: 4096,
  project: 96,
  workflow: 128,
  keyword: 32,
  keywords: 16,
  summary: 500,
  prompt: 16000,
})

const MIN_STRENGTH = -20
const MAX_STRENGTH = 20

const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function pathLike(value) {
  return /[a-z]:[\\/]/i.test(value)
    || /\\/.test(value)
    || /[a-z][a-z0-9+.-]*:\/\//i.test(value)
    || /[^\s/]+\/[^\s/]+/.test(value)
    || /(?:^|[\\/])\.\.[\\/]?/.test(value)
}

function cleanRoot(root) {
  if (typeof root !== 'string' || !root.trim() || root.length > LIMITS.root
    || root.includes('\0') || CONTROL.test(root)) {
    throw Error('实验经验目录无效')
  }
  let directory
  try {
    directory = path.resolve(root.trim())
  } catch {
    throw Error('实验经验目录无效')
  }
  const file = path.resolve(directory, FILE_NAME)
  const relative = path.relative(directory, file)
  if (relative !== FILE_NAME || path.isAbsolute(relative)) throw Error('实验经验路径无效')
  return { directory, file }
}

function cleanText(value, { name, max, nonEmpty = true, rejectSeparators = false, rejectPaths = true }) {
  if (typeof value !== 'string') throw Error(`实验经验${name}无效`)
  if (value.length > max || value.includes('\0') || CONTROL.test(value)) throw Error(`实验经验${name}无效`)
  const text = value.trim().normalize('NFC')
  if ((nonEmpty && !text) || text.length > max) throw Error(`实验经验${name}无效`)
  if (rejectPaths && pathLike(text)) throw Error(`实验经验${name}不能包含路径`)
  if (rejectSeparators && /[\\/]/.test(text)) throw Error(`实验经验${name}不能包含路径分隔符`)
  return text
}

function cleanId(value, name) {
  if (typeof value !== 'string' || !HEX_ID.test(value)) throw Error(`实验经验${name}必须是 64 位小写十六进制`)
  return value
}

function cleanKeywords(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > LIMITS.keywords) {
    throw Error('实验经验关键词数量无效')
  }
  const keywords = []
  for (const item of value) {
    const keyword = cleanText(item, {
      name: '关键词',
      max: LIMITS.keyword,
      rejectSeparators: true,
    })
    keywords.push(keyword)
  }
  return keywords
}

function cleanStrength(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)
    || value < MIN_STRENGTH || value > MAX_STRENGTH) {
    throw Error('实验经验 LoRA 强度无效')
  }
  return value === 0 ? 0 : value
}

function normalizeRow(row) {
  if (!isRecord(row)) throw Error('实验经验记录无效')
  const keys = Object.keys(row)
  if (keys.length !== ROW_KEYS.length || keys.some(key => !ROW_KEYS.includes(key))) {
    throw Error('实验经验记录字段无效')
  }
  return {
    project: cleanText(row.project, {
      name: '项目',
      max: LIMITS.project,
      rejectSeparators: true,
    }),
    workflow: cleanText(row.workflow, {
      name: '工作流',
      max: LIMITS.workflow,
      rejectSeparators: true,
    }),
    keywords: cleanKeywords(row.keywords),
    baseId: cleanId(row.baseId, '底模 ID'),
    loraId: cleanId(row.loraId, 'LoRA ID'),
    strength: cleanStrength(row.strength),
    summary: cleanText(row.summary, {
      name: '摘要',
      max: LIMITS.summary,
    }),
    artifactId: typeof row.artifactId==='string' && /^\d{8}-\d{6}-\d{2,4}$/.test(row.artifactId) ? row.artifactId : cleanId(row.artifactId, '产物 ID'),
    experimentId: typeof row.experimentId==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{7,59}$/.test(row.experimentId) ? row.experimentId : cleanId(row.experimentId, '实验 ID'),
  }
}

function parseRows(raw) {
  const parsed = JSON.parse(raw)
  if (!Array.isArray(parsed)) throw Error('实验经验文件损坏')
  const rows = []
  for (const entry of parsed) {
    try {
      rows.push(normalizeRow(entry))
    } catch {
      // Stored rows are untrusted too: invalid entries never re-enter recall.
    }
  }
  return rows
}

function readRows(file, { strict = false } = {}) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    if (strict) throw Error('实验经验文件不可读')
    return []
  }
  try {
    return parseRows(raw)
  } catch {
    if (strict) throw Error('实验经验文件损坏')
    return []
  }
}

function writeRowsAtomically(directory, file, rows) {
  try {
    fs.mkdirSync(directory, { recursive: true })
    const stat = fs.statSync(directory)
    if (!stat.isDirectory()) throw Error('not_directory')
  } catch {
    throw Error('实验经验目录不可用')
  }

  const payload = `${JSON.stringify(rows, null, 2)}\n`
  const temp = path.join(directory, `.${FILE_NAME}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  let fd
  try {
    fd = fs.openSync(temp, 'wx', 0o600)
    fs.writeFileSync(fd, payload, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temp, file)
  } catch {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
    try { fs.unlinkSync(temp) } catch {}
    throw Error('实验经验保存失败')
  }
}

export function saveExperience(root, row) {
  const { directory, file } = cleanRoot(root)
  const cleaned = normalizeRow(row)
  const existing = readRows(file, { strict: true })
  const rows = existing.filter(item => !(
    item.project === cleaned.project && item.experimentId === cleaned.experimentId
  ))
  rows.push(cleaned)
  writeRowsAtomically(directory, file, rows)
  return {
    ...cleaned,
    keywords: [...cleaned.keywords],
  }
}

function queryModels(models) {
  if (!Array.isArray(models)) return { bases: new Set(), loras: new Set() }
  const bases = new Set()
  const loras = new Set()
  for (const model of models) {
    if (!isRecord(model) || typeof model.id !== 'string' || !HEX_ID.test(model.id)
      || model.available !== true) continue
    if (model.kind === 'base') bases.add(model.id)
    else if (model.kind === 'lora') loras.add(model.id)
  }
  return { bases, loras }
}

export function recallExperience(root, options) {
  const { file } = cleanRoot(root)
  if (!isRecord(options) || Object.keys(options).some(key => !QUERY_KEYS.has(key))) {
    throw Error('实验经验查询参数无效')
  }
  const project = cleanText(options.project, {
    name: '项目',
    max: LIMITS.project,
    rejectSeparators: true,
  })
  if (typeof options.prompt !== 'string') throw Error('实验经验提示词无效')
  if (options.prompt.length > LIMITS.prompt || options.prompt.includes('\0') || CONTROL.test(options.prompt)) {
    throw Error('实验经验提示词无效')
  }
  const rawPrompt = options.prompt.trim().normalize('NFC')
  if (!rawPrompt || pathLike(rawPrompt)) return []
  const prompt = rawPrompt.toLowerCase()

  let workflow
  if (options.workflow !== undefined && options.workflow !== null) {
    if (typeof options.workflow !== 'string') throw Error('实验经验工作流无效')
    const trimmed = options.workflow.trim()
    if (trimmed) {
      workflow = cleanText(options.workflow, {
        name: '工作流',
        max: LIMITS.workflow,
        rejectSeparators: true,
      })
    }
  }

  const { bases, loras } = queryModels(options.models)
  if (!bases.size || !loras.size) return []

  const matches = []
  const rows = readRows(file)
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    if (row.project !== project) continue
    if (workflow !== undefined && row.workflow !== workflow) continue
    if (!bases.has(row.baseId) || !loras.has(row.loraId)) continue
    let score = 0
    const counted = new Set()
    for (const keyword of row.keywords) {
      const folded = keyword.toLowerCase()
      if (!counted.has(folded) && prompt.includes(folded)) {
        counted.add(folded)
        score++
      }
    }
    if (score > 0) matches.push({ row, score, index })
  }

  matches.sort((left, right) => right.score - left.score || right.index - left.index)
  return matches.slice(0, 3).map(({ row }) => ({
    ...row,
    keywords: [...row.keywords],
  }))
}
