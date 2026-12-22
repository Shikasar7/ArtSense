import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const DEFAULT_INTERVAL_MS = 60_000
const SHA256 = /^[0-9a-f]{64}$/
const MIME = new Set(['image/png', 'image/jpeg', 'image/webp'])
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

async function optionalModule(relative) {
  const url = new URL(relative, import.meta.url)
  if (!fs.existsSync(fileURLToPath(url))) return null
  return import(url.href)
}

const sourcesModule = await optionalModule('./gallery-sources.mjs')
const storeModule = await optionalModule('./gallery-store.mjs')
const defaultSources = typeof sourcesModule?.gallerySources === 'function'
  ? sourcesModule.gallerySources
  : null
const defaultCreateStore = typeof storeModule?.createGalleryStore === 'function'
  ? storeModule.createGalleryStore
  : null

function safeError(error) {
  const raw = typeof error?.message === 'string' ? error.message : ''
  const text = raw.trim().normalize('NFC')
  if (!text || text.length > 240 || CONTROL.test(text)
    || /[\\/]/.test(text) || /^[a-z]:/i.test(text) || /[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    return '作品库扫描失败'
  }
  return text
}

function validStore(value) {
  return isRecord(value)
    && typeof value.scan === 'function'
    && typeof value.list === 'function'
    && typeof value.image === 'function'
    && typeof value.close === 'function'
}

export function createGallery(root, options = {}) {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0') || !path.isAbsolute(root)) {
    throw Error('作品库需要绝对数据目录')
  }
  const trusted = isRecord(options) ? options : {}
  const resolvedRoot = path.resolve(root)
  const gallerySources = typeof trusted.gallerySources === 'function'
    ? trusted.gallerySources
    : defaultSources
  if (typeof gallerySources !== 'function') throw Error('作品库来源模块不可用')

  let store = trusted.store
  if (store === undefined) {
    const createStore = typeof trusted.createGalleryStore === 'function'
      ? trusted.createGalleryStore
      : defaultCreateStore
    if (typeof createStore !== 'function') throw Error('作品库存储模块不可用')
    store = createStore(resolvedRoot)
    if (store && typeof store.then === 'function') throw Error('作品库存储接口必须同步返回')
  }
  if (!validStore(store)) throw Error('作品库存储接口无效')

  const autoScan = trusted.autoScan !== false
  const intervalMs = Number.isFinite(trusted.intervalMs) && trusted.intervalMs >= 1
    ? Math.floor(trusted.intervalMs)
    : DEFAULT_INTERVAL_MS
  const setImmediateFn = typeof trusted.setImmediate === 'function' ? trusted.setImmediate : setImmediate
  const clearImmediateFn = typeof trusted.clearImmediate === 'function' ? trusted.clearImmediate : clearImmediate
  const setIntervalFn = typeof trusted.setInterval === 'function' ? trusted.setInterval : setInterval
  const clearIntervalFn = typeof trusted.clearInterval === 'function' ? trusted.clearInterval : clearInterval

  let closed = false
  let closing = null
  let active = null
  let lastError = null
  let startupHandle = null
  let intervalHandle = null

  function scan() {
    if (closed) return Promise.resolve({ok: false, scanning: false, error: '作品库已关闭'})
    if (active) return active
    lastError = null
    let run
    run = Promise.resolve().then(async () => {
      if (closed) return {ok: false, scanning: false, error: '作品库已关闭'}
      try {
        const sources = gallerySources(resolvedRoot)
        if (sources && typeof sources.then === 'function') throw Error('作品库来源接口必须同步返回')
        if (!isRecord(sources) || !Array.isArray(sources.roots) || !Array.isArray(sources.files)) {
          throw Error('作品库来源结果无效')
        }
        await store.scan(sources)
        if (!closed) lastError = null
        return {ok: true, scanning: false, error: null}
      } catch (error) {
        const message = safeError(error)
        if (!closed) lastError = message
        return {ok: false, scanning: false, error: message}
      }
    }).finally(() => {
      if (active === run) active = null
    })
    active = run
    return run
  }

  function list(query = {}) {
    if (closed) {
      return {items: [], total: 0, daily: 0, experiment: 0, scanning: false, error: '作品库已关闭'}
    }
    let result
    try {
      result = store.list(isRecord(query) ? query : {})
    } catch (error) {
      const message = safeError(error)
      lastError = message
      return {
        items: [], total: 0, daily: 0, experiment: 0,
        scanning: Boolean(active), error: message,
      }
    }
    if (!isRecord(result)) {
      const message = '作品库列表不可用'
      lastError = message
      return {
        items: [], total: 0, daily: 0, experiment: 0,
        scanning: Boolean(active), error: message,
      }
    }
    return {
      items: Array.isArray(result.items) ? result.items : [],
      total: Number.isSafeInteger(result.total) && result.total >= 0 ? result.total : 0,
      daily: Number.isSafeInteger(result.daily) && result.daily >= 0 ? result.daily : 0,
      experiment: Number.isSafeInteger(result.experiment) && result.experiment >= 0 ? result.experiment : 0,
      scanning: Boolean(active),
      error: lastError,
    }
  }

  function image(id) {
    if (closed || typeof id !== 'string' || !SHA256.test(id)) return null
    try {
      const value = store.image(id)
      if (!isRecord(value) || !Buffer.isBuffer(value.bytes) || !value.bytes.length
        || !MIME.has(value.mime)) return null
      return {bytes: value.bytes, mime: value.mime}
    } catch {
      return null
    }
  }

  function close() {
    if (closing) return closing
    if (closed) return undefined
    closed = true
    if (startupHandle !== null) {
      try { clearImmediateFn(startupHandle) } catch {}
      startupHandle = null
    }
    if (intervalHandle !== null) {
      try { clearIntervalFn(intervalHandle) } catch {}
      intervalHandle = null
    }
    try {
      closing = store.close() ?? null
    } catch {
      closing = null
    }
    if (closing && typeof closing.catch === 'function') closing.catch(() => {})
    return closing ?? undefined
  }

  if (autoScan) {
    startupHandle = setImmediateFn(() => {
      startupHandle = null
      if (!closed) void scan()
    })
    startupHandle?.unref?.()
    intervalHandle = setIntervalFn(() => {
      if (!closed) void scan()
    }, intervalMs)
    intervalHandle?.unref?.()
  }

  // File location remains internal. Only the verified image bytes cross HTTP.
  function resolveImagePath(id) {
    if (closed || typeof id !== 'string' || !SHA256.test(id)) return null
    return store.resolveImagePath?.(id) ?? null
  }
  return {scan, list, image, resolveImagePath, close}
}
