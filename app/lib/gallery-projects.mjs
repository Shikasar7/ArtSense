import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const FILE_NAME = 'gallery-projects.json'
const SHA256 = /^[0-9a-f]{64}$/
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanProjectName(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim().normalize('NFC')
  if (!text || text.length > 120 || CONTROL.test(text) || /[\\/]/.test(text)) return ''
  return text
}

export function readProjectPrefs(root) {
  const file = path.join(root, FILE_NAME)
  const empty = { renames: {}, covers: {} }
  try {
    if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) return empty
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isRecord(parsed)) return empty
    const renames = {}
    if (isRecord(parsed.renames)) {
      for (const [k, v] of Object.entries(parsed.renames)) {
        const from = cleanProjectName(k)
        const to = cleanProjectName(v)
        if (from && to && from !== to) renames[from] = to
      }
    }
    const covers = {}
    if (isRecord(parsed.covers)) {
      for (const [k, v] of Object.entries(parsed.covers)) {
        const proj = cleanProjectName(k)
        if (proj && typeof v === 'string' && SHA256.test(v)) covers[proj] = v
      }
    }
    return { renames, covers }
  } catch {
    return empty
  }
}

function writeProjectPrefs(root, prefs) {
  fs.mkdirSync(root, { recursive: true })
  const file = path.join(root, FILE_NAME)
  const tmp = `${file}.${randomUUID()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, renames: prefs.renames, covers: prefs.covers }, null, 2), { flag: 'wx', mode: 0o600 })
  fs.renameSync(tmp, file)
  return prefs
}

export function resolveProjectName(rawName, prefs) {
  let current = typeof rawName === 'string' ? rawName : ''
  if (!current || !isRecord(prefs?.renames)) return current
  const seen = new Set()
  while (prefs.renames[current] && !seen.has(current)) {
    seen.add(current)
    current = prefs.renames[current]
  }
  return current
}

export function renameGalleryProject(root, fromRaw, toRaw) {
  const from = cleanProjectName(fromRaw)
  const to = cleanProjectName(toRaw)
  if (!from || !to) throw Error('项目名称无效（不能为空或包含斜杠）')
  if (from === to) return { ok: true, from, to }
  const prefs = readProjectPrefs(root)
  for (const [k, v] of Object.entries(prefs.renames)) {
    if (v === from) prefs.renames[k] = to
  }
  if (prefs.renames[to] === from) delete prefs.renames[to]
  prefs.renames[from] = to
  if (prefs.covers[from] && !prefs.covers[to]) {
    prefs.covers[to] = prefs.covers[from]
  }
  delete prefs.covers[from]
  writeProjectPrefs(root, prefs)
  return { ok: true, from, to }
}

export function setGalleryProjectCover(root, projectRaw, imageId) {
  const project = cleanProjectName(projectRaw)
  if (!project) throw Error('项目名称无效')
  const prefs = readProjectPrefs(root)
  if (!imageId) {
    delete prefs.covers[project]
    writeProjectPrefs(root, prefs)
    return { ok: true, project, id: '' }
  }
  if (typeof imageId !== 'string' || !SHA256.test(imageId)) throw Error('作品编号无效')
  prefs.covers[project] = imageId
  writeProjectPrefs(root, prefs)
  return { ok: true, project, id: imageId }
}
