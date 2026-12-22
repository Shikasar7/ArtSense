import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {projectAuthorCard, publicHttpsSource} from './author-library.mjs'

const LIBRARY_FILE = 'author-library.json'
const BACKUP_FILE = 'author-library.json.bak'
const LOCK_FILE = '.author-library.lock'
const MAX_QUERY_ITEMS = 10
const MAX_LIBRARY_BYTES = 2 * 1024 * 1024
const MAX_RESPONSE_BYTES = 1024 * 1024
const REQUEST_TIMEOUT_MS = 8000
const REQUEST_INTERVAL_MS = 300
const LOCK_WAIT_MS = 5000
const STALE_LOCK_MS = 30000
const FULL_SHA256 = /^[0-9a-f]{64}$/
const FULL_SHA256_ANY_CASE = /^[0-9a-f]{64}$/i
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const MIRROR_TAG = /[[【(]\s*(?:mirror|re-?upload|repost|镜像版?|搬运版?|转载版?)(?:\s+(?:version|upload|copy|版本))?\s*[\])】]/i
const MIRROR_PHRASE = /(?:^|\s)(?:re-?upload|repost|mirror\s+(?:version|upload|copy)|镜像(?:版|版本|搬运)|搬运(?:版|版本)|转载(?:版|版本))(?=$|[\s:：\-_.])/i
const MIRROR_FLAGS = Object.freeze(['isMirror', 'mirror', 'isMirrored', 'mirrored', 'isReupload', 'reupload', 'isRepost', 'repost'])
const MIRROR_ACCOUNT = /^(?:mirror|re-?upload|repost|镜像搬运工?|搬运工?|转载号?)(?:[\s_.-]*(?:bot|uploader|reposter|account|er|账号|搬运工?|转载号?))?$/i
const FAILED_RESULT_STATUSES = new Set(['unverified', 'timeout', 'http_error', 'failed', 'rate_limited', 'storage_error'])
const OPERATION_QUEUES = new Map()

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function comparablePath(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function samePath(left, right) {
  return comparablePath(left) === comparablePath(right)
}

function sleep(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

function emptySummary(status, code = '', error = '') {
  return {
    ok: status === 'completed' || status === 'partial',
    status,
    ...(code ? {code} : {}),
    ...(error ? {error} : {}),
    requested: 0,
    checked: 0,
    added: 0,
    updated: 0,
    existing: 0,
    notFound: 0,
    failed: 0,
    remaining: 0,
    written: false,
    backup: false,
    rateLimited: false,
    results: [],
  }
}

function resolveRoot(root) {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0')) return null
  try {
    const real = fs.realpathSync.native(path.resolve(root.trim()))
    if (!fs.statSync(real).isDirectory()) return null
    return real
  } catch {
    return null
  }
}

function withOperationQueue(key, task) {
  const previous = OPERATION_QUEUES.get(key) || Promise.resolve()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const chained = previous.then(() => gate)
  OPERATION_QUEUES.set(key, chained)
  return previous.then(async () => {
    try {
      return await task()
    } finally {
      release()
      if (OPERATION_QUEUES.get(key) === chained) OPERATION_QUEUES.delete(key)
    }
  }, async () => {
    try {
      return await task()
    } finally {
      release()
      if (OPERATION_QUEUES.get(key) === chained) OPERATION_QUEUES.delete(key)
    }
  })
}

function readLibrary(realRoot) {
  const file = path.join(realRoot, LIBRARY_FILE)
  let entry
  try {
    entry = fs.lstatSync(file)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {state: 'missing', file, raw: null, doc: {version: 1, entries: {}}}
    }
    return {state: 'invalid', file}
  }
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size <= 0 || entry.size > MAX_LIBRARY_BYTES) {
    return {state: 'invalid', file}
  }
  let descriptor
  try {
    const actual = fs.realpathSync.native(file)
    if (!samePath(actual, file) || !samePath(path.dirname(actual), realRoot)
      || path.basename(actual) !== LIBRARY_FILE) return {state: 'invalid', file}
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    const before = fs.fstatSync(descriptor)
    if (!before.isFile() || before.size <= 0 || before.size > MAX_LIBRARY_BYTES) return {state: 'invalid', file}
    const raw = Buffer.allocUnsafe(before.size)
    let offset = 0
    while (offset < before.size) {
      const count = fs.readSync(descriptor, raw, offset, before.size - offset, null)
      if (count <= 0) return {state: 'invalid', file}
      offset += count
    }
    const after = fs.fstatSync(descriptor)
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) {
      return {state: 'invalid', file}
    }
    const parsed = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.entries)) {
      return {state: 'invalid', file}
    }
    return {state: 'ok', file, raw, doc: parsed}
  } catch {
    return {state: 'invalid', file}
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor) } catch {}
    }
  }
}

async function atomicWrite(file, bytes) {
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`,
  )
  let handle
  try {
    handle = await fs.promises.open(temporary, 'wx', 0o600)
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    handle = null
    await fs.promises.rename(temporary, file)
  } catch {
    if (handle) await handle.close().catch(() => {})
    await fs.promises.unlink(temporary).catch(() => {})
    throw new Error('atomic write failed')
  }
}

async function acquireFileLock(realRoot) {
  const file = path.join(realRoot, LOCK_FILE)
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    let handle
    let created = false
    try {
      handle = await fs.promises.open(file, 'wx', 0o600)
      created = true
      try {
        await handle.writeFile(JSON.stringify({pid: process.pid, at: Date.now()}) + '\n')
        await handle.sync()
      } finally {
        await handle.close()
        handle = null
      }
      return async () => {
        await fs.promises.unlink(file).catch(() => {})
      }
    } catch (error) {
      if (created) {
        if (handle) await handle.close().catch(() => {})
        await fs.promises.unlink(file).catch(() => {})
      }
      if (error?.code !== 'EEXIST') throw error
      try {
        const entry = await fs.promises.lstat(file)
        if (entry.isFile() && !entry.isSymbolicLink() && Date.now() - entry.mtimeMs > STALE_LOCK_MS) {
          await fs.promises.unlink(file)
          continue
        }
      } catch {}
      if (Date.now() >= deadline) throw new Error('lock timeout')
      await sleep(25)
    }
  }
}

async function protectBackup(realRoot, current) {
  if (current.state === 'missing') return false
  const backup = path.join(realRoot, BACKUP_FILE)
  try {
    const entry = await fs.promises.lstat(backup)
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('invalid backup')
    return true
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  await atomicWrite(backup, current.raw)
  return true
}

function modelHash(model) {
  if (!isRecord(model) || model.available !== true) return ''
  let hash = ''
  if (Object.hasOwn(model, 'sha256') && model.sha256 !== undefined) {
    if (typeof model.sha256 !== 'string' || !FULL_SHA256.test(model.sha256)) return ''
    hash = model.sha256
  }
  if (Object.hasOwn(model, 'id') && typeof model.id === 'string' && FULL_SHA256.test(model.id)) {
    if (hash && hash !== model.id) return ''
    hash = model.id
  }
  return hash
}

function headerValue(response, name) {
  const headers = response?.headers
  if (!headers) return ''
  if (typeof headers.get === 'function') {
    try { return String(headers.get(name) ?? '') } catch { return '' }
  }
  if (!isRecord(headers)) return ''
  const key = Object.keys(headers).find(item => item.toLowerCase() === name.toLowerCase())
  return key ? String(headers[key] ?? '') : ''
}

function responseSourceIsValid(response, expectedUrl) {
  if (response?.redirected === true) return false
  if (typeof response?.url !== 'string' || !response.url) return true
  try {
    const actual = new URL(response.url)
    const expected = new URL(expectedUrl)
    return actual.protocol === 'https:'
      && actual.hostname === 'civitai.com'
      && actual.port === ''
      && !actual.username
      && !actual.password
      && actual.pathname === expected.pathname
      && actual.search === ''
      && actual.hash === ''
  } catch {
    return false
  }
}

async function readJsonBody(response) {
  const failure = (code, message) => {
    const error = new Error(message)
    error.code = code
    return error
  }
  if (typeof response.text === 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) throw failure('RESPONSE_TOO_LARGE', 'response too large')
    try {
      return JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch {
      throw failure('INVALID_JSON', 'invalid json')
    }
  }
  if (typeof response.arrayBuffer === 'function') {
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length > MAX_RESPONSE_BYTES) throw failure('RESPONSE_TOO_LARGE', 'response too large')
    try {
      return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
    } catch {
      throw failure('INVALID_JSON', 'invalid json')
    }
  }
  if (typeof response.json === 'function') {
    const value = await response.json()
    let serialized = ''
    try { serialized = JSON.stringify(value) } catch { throw failure('INVALID_JSON', 'invalid json') }
    if (Buffer.byteLength(serialized || '', 'utf8') > MAX_RESPONSE_BYTES) {
      throw failure('RESPONSE_TOO_LARGE', 'response too large')
    }
    return value
  }
  throw failure('UNREADABLE_RESPONSE', 'unreadable response')
}

async function requestVersion(fetchImpl, hash) {
  const url = `https://civitai.com/api/v1/model-versions/by-hash/${hash}`
  const controller = new AbortController()
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      const error = new Error('timeout')
      error.code = 'ETIMEDOUT'
      reject(error)
    }, REQUEST_TIMEOUT_MS)
  })
  try {
    const options = {
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: {
        accept: 'application/json',
        'user-agent': 'Studio2-PublicCards/1.0',
      },
      signal: controller.signal,
    }
    const response = await Promise.race([
      Promise.resolve().then(() => fetchImpl(url, options)),
      timeout,
    ])
    if (response?.redirected === true || !responseSourceIsValid(response, url)) {
      return {kind: 'unverified', reason: 'source_mismatch'}
    }
    const status = Number.isInteger(response?.status) ? response.status : response?.ok === true ? 200 : 0
    if (status === 404) return {kind: 'not_found'}
    if (status === 429) return {kind: 'rate_limited'}
    const ok = response?.ok === true || (response?.ok === undefined && status >= 200 && status < 300)
    if (!ok || (status !== 0 && (status < 200 || status >= 300))) return {kind: 'http_error'}
    const contentType = headerValue(response, 'content-type')
    if (contentType && !/\bapplication\/(?:[a-z0-9.+-]*\+)?json\b/i.test(contentType)) {
      return {kind: 'unverified', reason: 'content_type'}
    }
    const declared = Number(headerValue(response, 'content-length') || 0)
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      return {kind: 'unverified', reason: 'response_too_large'}
    }
    let data
    try {
      data = await Promise.race([readJsonBody(response), timeout])
    } catch (error) {
      if (error?.code === 'ETIMEDOUT' || controller.signal.aborted) return {kind: 'timeout'}
      if (error?.code === 'RESPONSE_TOO_LARGE') return {kind: 'unverified', reason: 'response_too_large'}
      if (error?.code === 'INVALID_JSON' || error?.code === 'UNREADABLE_RESPONSE') {
        return {kind: 'unverified', reason: 'invalid_response'}
      }
      return {kind: 'failed'}
    }
    if (!isRecord(data)) return {kind: 'unverified', reason: 'invalid_response'}
    return {kind: 'ok', data}
  } catch (error) {
    if (error?.code === 'ETIMEDOUT' || controller.signal.aborted) return {kind: 'timeout'}
    return {kind: 'failed'}
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function positiveId(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) return value
  return ''
}

function matchingFullHash(file, hash) {
  if (!isRecord(file) || !isRecord(file.hashes)) return false
  for (const [key, value] of Object.entries(file.hashes)) {
    if (key.toLowerCase() !== 'sha256' || typeof value !== 'string' || !FULL_SHA256_ANY_CASE.test(value)) continue
    if (value.toLowerCase() === hash) return true
  }
  return false
}

function mirrorIndicated(payload, model) {
  for (const source of [payload, model]) {
    for (const key of MIRROR_FLAGS) {
      const value = source[key]
      if (value === true) return true
      if (typeof value === 'string' && /^(?:true|yes|mirror|reupload|repost|镜像|搬运|转载)$/i.test(value.trim())) return true
    }
  }
  return [model?.name, payload?.name]
    .filter(value => typeof value === 'string')
    .some(value => MIRROR_TAG.test(value) || MIRROR_PHRASE.test(value))
}

function explicitAuthor(value) {
  if (typeof value === 'string') {
    const text = value.trim()
    return !text || CONTROL.test(text) ? '' : text
  }
  if (!isRecord(value)) return ''
  const username = value.username ?? value.name
  return typeof username === 'string' && username.trim() && !CONTROL.test(username) ? username.trim() : ''
}

function reviewAuthor(payload, model, mirror) {
  for (const source of [payload, model]) {
    for (const key of ['originalAuthor', 'originalCreator']) {
      if (Object.hasOwn(source, key)) {
        const author = explicitAuthor(source[key])
        if (author) return author
      }
    }
  }
  if (mirror) return ''
  const author = explicitAuthor(model.creator) || explicitAuthor(payload.creator) || explicitAuthor(model.owner)
  return author && !MIRROR_ACCOUNT.test(author) ? author : ''
}

function weight(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= -20 && value <= 20
    ? (Object.is(value, -0) ? 0 : value)
    : null
}

function explicitRange(payload, model) {
  const containers = [
    payload.weightRange,
    payload.strengthRange,
    model.weightRange,
    model.strengthRange,
  ]
  for (const range of containers) {
    if (!isRecord(range)) continue
    const min = weight(range.min)
    const max = weight(range.max)
    if (min !== null && max !== null && min <= max) return {min, max}
  }
  const pairs = [
    [payload.recommendedMin, payload.recommendedMax],
    [payload.min, payload.max],
    [model.recommendedMin, model.recommendedMax],
    [model.min, model.max],
    [payload.minWeight, payload.maxWeight],
    [model.minWeight, model.maxWeight],
  ]
  for (const [rawMin, rawMax] of pairs) {
    const min = weight(rawMin)
    const max = weight(rawMax)
    if (min !== null && max !== null && min <= max) return {min, max}
  }
  return {min: null, max: null}
}

function buildCard(payload, hash) {
  if (!isRecord(payload) || !isRecord(payload.model)) {
    return {ok: false, reason: 'invalid_response'}
  }
  const model = payload.model
  const versionId = positiveId(payload.id)
  const modelId = positiveId(payload.modelId ?? model.id)
  if (!versionId || !modelId) return {ok: false, reason: 'missing_source_ids'}
  if (payload.modelId !== undefined && model.id !== undefined
    && positiveId(payload.modelId) !== positiveId(model.id)) {
    return {ok: false, reason: 'source_id_conflict'}
  }
  const files = Array.isArray(payload.files) ? payload.files : []
  if (!files.some(file => matchingFullHash(file, hash))) {
    return {ok: false, reason: 'hash_mismatch'}
  }
  const source = publicHttpsSource(`https://civitai.com/models/${modelId}?modelVersionId=${versionId}`)
  if (!source) return {ok: false, reason: 'source_mismatch'}
  const mirror = mirrorIndicated(payload, model)
  const range = explicitRange(payload, model)
  const card = projectAuthorCard({
    match: 'exact',
    title: typeof model.name === 'string' ? model.name : '',
    author: reviewAuthor(payload, model, mirror),
    version: typeof payload.name === 'string' ? payload.name : '',
    source,
    evidence: `Civitai by-hash 全 SHA-256 精确匹配，版本 ${versionId}，SHA-256 ${hash}`,
    summary: '',
    triggers: [],
    min: range.min,
    max: range.max,
    images: [],
  })
  if (!card || card.match !== 'exact') return {ok: false, reason: 'invalid_card'}
  return {ok: true, card}
}

function finalizeSummary(summary) {
  summary.added = summary.results.filter(item => item.status === 'added').length
  summary.notFound = summary.results.filter(item => item.status === 'not_found').length
  summary.failed = summary.results.filter(item => FAILED_RESULT_STATUSES.has(item.status)).length
  summary.ok = true
  summary.status = summary.failed > 0 || summary.remaining > 0 ? 'partial' : 'completed'
  return summary
}

async function mergeCards(realRoot, pending) {
  let release
  try {
    release = await acquireFileLock(realRoot)
    const current = readLibrary(realRoot)
    if (current.state === 'invalid') return {state: 'invalid'}
    const entries = {...current.doc.entries}
    const addedIds = []
    const existingIds = []
    for (const [id, card] of pending) {
      if (Object.hasOwn(entries, id)) {
        existingIds.push(id)
        continue
      }
      entries[id] = card
      addedIds.push(id)
    }
    if (!addedIds.length) return {state: 'unchanged', existingIds}
    const backup = await protectBackup(realRoot, current)
    const next = {...current.doc, version: 1, entries}
    await atomicWrite(current.file, Buffer.from(JSON.stringify(next, null, 2) + '\n', 'utf8'))
    return {state: 'written', addedIds, existingIds, backup}
  } catch {
    return {state: 'storage_error'}
  } finally {
    if (release) await release()
  }
}

export async function supplementCards({
  root,
  models,
  allowNetwork,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (allowNetwork !== true) {
    return emptySummary('disabled', 'network_not_authorized', '公开作者卡补全需要本次运行时明确授权')
  }
  const realRoot = resolveRoot(root)
  if (!realRoot) return emptySummary('invalid_root', 'invalid_root', '作者库数据目录无效')
  if (!Array.isArray(models)) return emptySummary('invalid_input', 'invalid_models', '本地模型清单无效')
  const libraryPath = path.join(realRoot, LIBRARY_FILE)
  return await withOperationQueue(comparablePath(libraryPath), async () => {
    const initial = readLibrary(realRoot)
    if (initial.state === 'invalid') {
      return emptySummary('library_invalid', 'library_invalid', '现有作者库无效，已拒绝覆盖')
    }
    const existing = new Set(Object.keys(initial.doc.entries))
    const seen = new Set()
    const missing = []
    let existingCount = 0
    for (const model of models) {
      const hash = modelHash(model)
      if (!hash || seen.has(hash)) continue
      seen.add(hash)
      if (existing.has(hash)) {
        existingCount += 1
        continue
      }
      missing.push(hash)
    }
    const selected = missing.slice(0, MAX_QUERY_ITEMS)
    if (!selected.length) {
      const summary = emptySummary('completed')
      summary.existing = existingCount
      return summary
    }
    if (typeof fetchImpl !== 'function') {
      const summary = emptySummary('unavailable', 'fetch_unavailable', '当前运行环境不支持公开资料查询')
      summary.existing = existingCount
      summary.remaining = missing.length
      return summary
    }

    const summary = emptySummary('completed')
    summary.existing = existingCount
    summary.requested = selected.length
    summary.remaining = missing.length - selected.length
    const pending = new Map()
    const resultByHash = new Map()
    let lastRequestAt = 0
    for (let index = 0; index < selected.length; index += 1) {
      const hash = selected[index]
      if (lastRequestAt > 0) {
        const wait = REQUEST_INTERVAL_MS - (Date.now() - lastRequestAt)
        if (wait > 0) await sleep(wait)
      }
      lastRequestAt = Date.now()
      summary.checked += 1
      const outcome = await requestVersion(fetchImpl, hash)
      if (outcome.kind === 'ok') {
        const built = buildCard(outcome.data, hash)
        if (built.ok) {
          pending.set(hash, built.card)
          const item = {id: hash, status: 'verified', source: built.card.source}
          resultByHash.set(hash, item)
          summary.results.push(item)
        } else {
          summary.results.push({id: hash, status: 'unverified', reason: built.reason})
        }
        continue
      }
      if (outcome.kind === 'unverified') {
        summary.results.push({id: hash, status: 'unverified', reason: outcome.reason})
        continue
      }
      summary.results.push({id: hash, status: outcome.kind})
      if (outcome.kind === 'rate_limited') {
        summary.rateLimited = true
        summary.remaining += selected.length - index - 1
        break
      }
    }

    if (pending.size > 0) {
      const merged = await mergeCards(realRoot, pending)
      if (merged.state === 'invalid' || merged.state === 'storage_error') {
        const failed = emptySummary(
          merged.state === 'invalid' ? 'library_invalid' : 'storage_error',
          merged.state === 'invalid' ? 'library_invalid' : 'storage_error',
          merged.state === 'invalid' ? '现有作者库无效，已拒绝覆盖' : '作者库暂不可保存，已保留原文件',
        )
        failed.existing = existingCount
        failed.requested = summary.requested
        failed.checked = summary.checked
        failed.remaining = summary.remaining
        failed.results = summary.results.map(item => item.status === 'verified'
          ? {id: item.id, status: 'storage_error'}
          : item)
        failed.failed = failed.results.filter(item => FAILED_RESULT_STATUSES.has(item.status)).length
        failed.notFound = failed.results.filter(item => item.status === 'not_found').length
        failed.rateLimited = summary.rateLimited
        return failed
      }
      for (const id of merged.addedIds || []) {
        const item = resultByHash.get(id)
        if (item) item.status = 'added'
      }
      for (const id of merged.existingIds || []) {
        const item = resultByHash.get(id)
        if (item) item.status = 'existing'
        summary.existing += 1
      }
      if (merged.state === 'written') {
        summary.written = true
        summary.backup = merged.backup === true
      }
    }
    return finalizeSummary(summary)
  })
}
