// P5-D trusted host bridge. It wires discovery only to trusted host options,
// the local Studio model archive and the existing P4 research queue. It never
// opens a network connection, downloads content, dispatches samples or uses GPU.
import { createDiscovery } from './p5-discovery.mjs'

const CANDIDATE_FIELDS = Object.freeze(['id', 'name', 'site', 'architecture', 'license', 'bytes', 'compatible', 'version', 'sha256'])
const REQUEST_FIELDS = Object.freeze(['action', 'project', 'site', 'keywords', 'architecture', 'candidateId', 'explicit', 'previewOnly'])
const EXPERIMENT_FIELDS = Object.freeze(['requestId', 'hypothesis', 'workflow', 'hash', 'prompt', 'baseId', 'weights', 'seeds', 'budget'])
const LOCAL_SITE = 'local'
const SHA256 = /^[0-9a-f]{64}$/
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/
const ARCH = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const UNSAFE = /[\x00-\x1f\x7f]/
const URLISH = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|data:)/i

function record(value) {
 return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function own(object, key) {
 try { return object !== null && object !== undefined && Object.hasOwn(object, key) ? object[key] : undefined } catch { return undefined }
}

function positiveSize(value) {
 return Number.isSafeInteger(value) && value > 0 ? value : null
}

function safeStrings(value) {
 if (!Array.isArray(value)) return []
 const result = []
 for (const item of value.slice(0, 64)) {
  if (typeof item !== 'string') continue
  const text = item.trim()
  if (text && text.length <= 160 && !UNSAFE.test(text) && !URLISH.test(text) && !text.includes('\\') && !text.includes('/')) result.push(text)
 }
 return result
}

// Local model names are relative names inside Studio's configured roots. Only
// the final safe file component is exposed to discovery; absolute paths, URLs
// and control characters never leave the bridge.
function safeLocalName(value) {
 if (typeof value !== 'string') return null
 const raw = value.trim()
 if (!raw || raw.length > 512 || UNSAFE.test(raw)) return null
 if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('\\\\') || raw.startsWith('/') || URLISH.test(raw)) return null
 const parts = raw.split(/[\\/]+/).filter(part => part && part !== '.' && part !== '..')
 const base = parts.at(-1)
 if (!base || base.length > 160 || UNSAFE.test(base) || /[\\/]/.test(base) || URLISH.test(base)) return null
 return base
}

function safeLicense(value) {
 if (typeof value !== 'string') return 'unknown'
 const text = value.trim()
 if (!text || text.length > 80 || UNSAFE.test(text) || URLISH.test(text) || /[\\/]/.test(text)) return 'unknown'
 return text
}

function safeVersion(value) {
 if (typeof value !== 'string') return null
 const text = value.trim()
 if (!text || text.length > 64 || UNSAFE.test(text) || URLISH.test(text) || /[\\/]/.test(text)) return null
 return text
}

function localCandidate(raw, bytes) {
 if (!record(raw) || own(raw, 'kind') !== 'lora' || own(raw, 'available') !== true) return null
 if (!positiveSize(bytes)) return null
 const id = own(raw, 'id')
 const digest = own(raw, 'sha256') === undefined ? id : own(raw, 'sha256')
 if (typeof id !== 'string' || !ID.test(id) || typeof digest !== 'string' || !SHA256.test(digest)) return null
 const name = safeLocalName(own(raw, 'name'))
 if (!name) return null
 const family = own(raw, 'family')
 if (typeof family !== 'string') return null
 const architecture = family.trim().toLowerCase()
 if (!ARCH.test(architecture) || architecture.length > 64) return null
 return {
  id, name, site: LOCAL_SITE, architecture, license: safeLicense(own(raw, 'license')), bytes,
  compatible: architecture !== 'unknown', version: safeVersion(own(raw, 'version')), sha256: digest,
 }
}

function publicCandidate(value) {
 const result = {}
 for (const key of CANDIDATE_FIELDS) result[key] = own(value, key)
 return result
}

function publicRequest(value) {
 const result = {}
 for (const key of REQUEST_FIELDS) {
  const item = own(value, key)
  if (item === undefined) continue
  result[key] = key === 'keywords' && Array.isArray(item) ? [...item] : item
 }
 return result
}

export function createDiscoveryBridge({ root, options = {}, getModels, measureModel = null, research = null } = {}) {
 if (typeof root !== 'string' || !root.trim() || root.includes('\0')) throw TypeError('发现桥接需要有效数据目录')
 if (typeof getModels !== 'function') throw TypeError('发现桥接需要可信模型档案读取函数')
 const trusted = record(options) ? options : {}
 // Only these trusted host fields participate. HTTP and tool inputs never reach
 // policy, providers, adapters, credentials or experiment conditions.
 const policy = typeof trusted.policy === 'function' ? trusted.policy : () => ({ offline: true })
 const rawProviders = trusted.providers
 const providers = rawProviders !== null && (typeof rawProviders === 'object' || typeof rawProviders === 'function') ? rawProviders : {}
 const now = typeof trusted.now === 'function' ? trusted.now : Date.now
 const experimentSource = typeof trusted.experimentFactory === 'function'
  ? trusted.experimentFactory
  : typeof trusted.experiment === 'function'
   ? trusted.experiment
   : record(trusted.experiment) ? trusted.experiment : null
 let session = null
 let closed = false
 let closing = null

 async function localSearch(request) {
  const models = await getModels()
  if (!Array.isArray(models)) throw Error('模型档案不可用')
  const keywords = Array.isArray(request?.keywords) ? request.keywords.map(item => String(item).toLowerCase()) : []
  const result = []
  for (const raw of models) {
   if (!record(raw) || own(raw, 'kind') !== 'lora' || own(raw, 'available') !== true) continue
   const name = safeLocalName(own(raw, 'name'))
   if (!name) continue
   const family = own(raw, 'family')
   if (typeof family !== 'string') continue
   const architecture = family.trim().toLowerCase()
   if (!ARCH.test(architecture) || architecture.length > 64) continue
   if (keywords.length) {
    const haystack = [name, architecture, safeLicense(own(raw, 'license')), safeVersion(own(raw, 'version')) ?? '', ...safeStrings(own(raw, 'tags')), ...safeStrings(own(raw, 'triggerWords'))].join('\n').toLowerCase()
    if (!keywords.every(keyword => haystack.includes(keyword))) continue
   }
   // Size must come from a trusted profile annotation or an on-disk stat via
   // the host helper. Unknown sizes are omitted rather than guessed.
   let bytes = positiveSize(own(raw, 'bytes')) ?? positiveSize(own(raw, 'size'))
   if (!bytes && typeof measureModel === 'function') {
    try { bytes = positiveSize(await measureModel(raw)) } catch { bytes = null }
   }
   const candidate = localCandidate(raw, bytes)
   if (candidate) result.push(candidate)
   if (result.length >= 512) break
  }
  return result
 }

 async function enqueueVerified(verified, request) {
  if (closed) throw Error('发现服务已关闭')
  if (typeof research !== 'function') throw Error('受控研究入队未启用')
  if (!record(verified) || typeof verified.sha256 !== 'string' || !SHA256.test(verified.sha256)
   || verified.compatible !== true || verified.id !== request.candidateId || verified.site !== request.site) {
   throw Error('候选未通过最终核验')
  }
  let spec = experimentSource
  if (typeof spec === 'function') {
   const context = Object.freeze({ candidate: Object.freeze(publicCandidate(verified)), request: Object.freeze(publicRequest(request)) })
   spec = await spec(context)
  }
  if (!record(spec)) throw Error('受控实验条件无效')
  if (spec.project !== request.project) throw Error('实验项目与发现授权项目不一致')
  if (spec.loraId !== undefined && spec.loraId !== verified.sha256) throw Error('实验 LoRA 与已验证候选不一致')
  const experiment = { action: 'enqueue', project: request.project, loraId: verified.sha256 }
  for (const key of EXPERIMENT_FIELDS) {
   if (Object.hasOwn(spec, key) && spec[key] !== undefined) experiment[key] = structuredClone(spec[key])
  }
  return await research(experiment)
 }

 function instance() {
  if (closed) return null
  if (session) return session
  const config = { root, providers, policy, local: localSearch, now }
  if (experimentSource) config.enqueue = enqueueVerified
  session = createDiscovery(config)
  return session
 }

 async function discover(input) {
  if (closed) return { ok: false, code: 'closed', message: '发现服务已关闭', mode: 'offline', sites: [] }
  try {
   const active = instance()
   if (!active) return { ok: false, code: 'closed', message: '发现服务已关闭', mode: 'offline', sites: [] }
   return await active.run(input)
  } catch {
   return { ok: false, code: 'storage_failed', message: '发现服务暂不可用', mode: 'offline', sites: [] }
  }
 }

 function close() {
  if (closing) return closing
  closed = true
  const active = session
  let pending
  try { pending = active ? active.close() : { closed: true } } catch (error) { pending = Promise.reject(error) }
  closing = Promise.resolve(pending).then(() => ({ closed: true }))
  // Preserve old fire-and-forget callers while still exposing failures to awaiters.
  closing.catch(() => {})
  return closing
 }

 function whenClosed() {
  return close()
 }

 return { discover, close, whenClosed }
}
