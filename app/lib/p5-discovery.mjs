import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { openStore } from './p5-store.mjs'

const ACTIONS = new Set(['status', 'search', 'list', 'download', 'enqueue'])
const REQUEST_KEYS = new Set(['action', 'project', 'site', 'keywords', 'architecture', 'candidateId', 'explicit', 'previewOnly'])
const CANDIDATE_FIELDS = Object.freeze(['id', 'name', 'site', 'architecture', 'license', 'bytes', 'compatible', 'version', 'sha256'])
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/
const GRANT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const ARCH = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const SHA256 = /^[0-9a-f]{64}$/
const UNSAFE = /[\x00-\x1f\x7f]/
const URL_IN_TEXT = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|data:|javascript:|vbscript:)/i
const MAX_HEADER_BYTES = 16 * 1024 * 1024
const TENSOR_DTYPES = new Set(['BOOL', 'U8', 'I8', 'F8_E5M2', 'F8_E4M3', 'F16', 'BF16', 'I16', 'U16', 'F32', 'F64', 'I32', 'U32', 'I64', 'U64'])

class Denied extends Error {
 constructor(code) {
  super(code)
  this.code = code
 }
}

function fail(code, message = '') {
 const texts = {
  invalid_input: '发现请求包含无效或不允许的参数',
  closed: '发现服务已关闭',
  offline: '当前为离线或无有效授权，仅允许本地检索',
  policy_invalid: '可信授权信息无效，已按离线处理',
  policy_revoked: '授权已撤销、变更或过期，操作已中止',
  site_not_allowed: '指定站点不在当前可信授权范围内',
  site_unavailable: '指定站点没有可用的合成适配器',
  search_failed: '远程合成检索失败，未获得可信结果',
  redirect_rejected: '检测到重定向或跨域返回，已拒绝',
  local_unavailable: '本地模型检索暂不可用',
  not_found: '候选不在已核验的发现缓存中',
  not_approved: '该候选尚未获得当前授权的逐项批准',
  site_mismatch: '候选站点与缓存站点不一致',
  unknown_license: '候选许可未知，下载与入队已拒绝',
  incompatible: '候选与目标架构不兼容',
  file_too_large: '候选超过单件大小限制',
  candidate_changed: '同一候选的元数据已变化，未覆盖已安装记录',
  reservation_lost: '下载预留已失效，未提交安装',
  limit_files: '本授权文件数已用尽',
  limit_bytes: '本授权总容量不足',
  disk_space: '磁盘余量不足以安全保留下载空间',
  disk_unavailable: '无法核验磁盘余量',
  download_unavailable: '该站点没有可用的合成下载适配器',
  download_failed: '下载数据不可信或传输失败，已清理临时内容',
  size_mismatch: '下载大小与已核验声明不一致',
  digest_mismatch: '下载内容 SHA-256 与已核验声明不一致',
  format_invalid: '下载内容不是有效的 Safetensors 文件',
  storage_failed: '发现存储写入失败，操作未完成',
  not_installed: '候选未安装到当前项目，不能入队',
  enqueue_unavailable: '受控研究入队未配置',
  limit_experiments: '本授权研究实验预算已用尽',
  enqueue_failed: '受控入队结果未知，已保留预算占用，不自动重试',
  status: '已读取当前发现授权状态',
  listed: '已返回本地模型列表',
  local_results: '已完成本地优先检索；未访问远程站点',
  searched: '已完成已授权站点的合成检索',
  partial: '已返回本地结果；远程站点未提供可用结果',
  preview_only: '仅完成无副作用预检',
  downloaded: '已完成校验并安装到当前项目',
  dedup: '相同内容已安装，已复用现有内容',
  enqueued: '已验证候选并提交受控入队'
 }
 const known = Object.hasOwn(texts, code) ? code : 'invalid_input'
 return { ok: false, code: known === code ? code : 'invalid_input', message: message || texts[known], mode: 'offline', sites: [] }
}

function isRecord(value) {
 return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function own(object, key) {
 try { return Object.hasOwn(object, key) ? object[key] : undefined } catch { return undefined }
}

function cleanText(value, min, max, { unsafe = UNSAFE, noUrl = false } = {}) {
 if (typeof value !== 'string') return null
 const result = value.trim()
 if (result.length < min || result.length > max || unsafe.test(result)) return null
 if (noUrl && URL_IN_TEXT.test(result)) return null
 return result
}

function validSite(value) {
 if (typeof value !== 'string' || value.length < 1 || value.length > 253) return false
 return value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
}

function normalizeProject(value) {
 const text = cleanText(value, 1, 96, { unsafe: /[\x00-\x1f\x7f]/ })
 if (!text || /[\\/]/.test(text) || URL_IN_TEXT.test(text) || text.includes('..')) return null
 return text.normalize('NFC')
}

function normalizeId(value) {
 return typeof value === 'string' && ID.test(value) ? value : null
}

function normalizeRequest(input) {
 if (!isRecord(input)) return null
 for (const key of Object.keys(input)) if (!REQUEST_KEYS.has(key)) return null
 const action = own(input, 'action')
 if (typeof action !== 'string' || !ACTIONS.has(action)) return null
 const project = normalizeProject(own(input, 'project'))
 if (!project) return null
 const request = { action, project }
 const site = own(input, 'site')
 if (site !== undefined) {
  if (!validSite(site)) return null
  request.site = site
 }
 const keywords = own(input, 'keywords')
 if (keywords !== undefined) {
  if (!Array.isArray(keywords) || keywords.length > 12) return null
  const cleaned = []
  for (const keyword of keywords) {
   const value = cleanText(keyword, 1, 64)
   if (!value) return null
   cleaned.push(value)
  }
  request.keywords = cleaned
 }
 const architecture = own(input, 'architecture')
 if (architecture !== undefined) {
  if (typeof architecture !== 'string' || !ARCH.test(architecture)) return null
  request.architecture = architecture.toLowerCase()
 }
 const candidateId = own(input, 'candidateId')
 if (candidateId !== undefined) {
  if (!normalizeId(candidateId)) return null
  request.candidateId = candidateId
 }
 for (const key of ['explicit', 'previewOnly']) {
  const value = own(input, key)
  if (value !== undefined) {
   if (typeof value !== 'boolean') return null
   request[key] = value
  }
 }
 return request
}

function unknownLicense(value) {
 const normalized = value.toLowerCase().replace(/\s+/g, ' ').trim()
 return /^(?:unknown(?:$|[\s_-].*)|unlicensed(?:$|[\s_-].*)|none|n\/?a|noassertion|not specified)$/.test(normalized)
}

function normalizeCandidate(raw, expectedSite, requestedArchitecture) {
 if (!isRecord(raw)) return null
 const id = own(raw, 'id')
 if (typeof id !== 'string' || !ID.test(id)) return null
 const site = own(raw, 'site')
 if (!validSite(site)) return null
 const name = cleanText(own(raw, 'name'), 1, 160, { noUrl: true })
 if (!name || /[\\/]/.test(name) || name.includes('://')) return null
 const rawArch = own(raw, 'architecture')
 if (typeof rawArch !== 'string' || !ARCH.test(rawArch)) return null
 const architecture = rawArch.toLowerCase()
 const rawLicense = own(raw, 'license')
 let license = 'unknown'
 if (rawLicense !== undefined && rawLicense !== null) {
  const checked = cleanText(rawLicense, 1, 80, { noUrl: true })
  if (!checked || /[\\/]/.test(checked)) return null
  license = checked
 }
 const bytes = own(raw, 'bytes')
 if (!Number.isSafeInteger(bytes) || bytes <= 0) return null
 const rawCompatible = own(raw, 'compatible')
 if (typeof rawCompatible !== 'boolean') return null
 const versionRaw = own(raw, 'version')
 let version = null
 if (versionRaw !== undefined && versionRaw !== null) {
  version = cleanText(versionRaw, 1, 64, { noUrl: true })
   if (!version || /[\\/]/.test(version)) return null
 }
 const sha256 = own(raw, 'sha256')
 if (typeof sha256 !== 'string' || !SHA256.test(sha256)) return null
  const compatible = rawCompatible === true && site === expectedSite
  && (!requestedArchitecture || architecture === requestedArchitecture)
 return { id, name, site, architecture, license, bytes, compatible, version, sha256 }
}

function publicCandidate(value) {
 if (!value) return null
 return Object.fromEntries(CANDIDATE_FIELDS.map(key => [key, value[key]]))
}

function ownProvider(providers, site) {
 if (!isRecord(providers) && typeof providers !== 'object' && typeof providers !== 'function') return null
 if (providers === null) return null
 const provider = own(providers, site)
 return provider && (typeof provider === 'object' || typeof provider === 'function') ? provider : null
}

function isThenable(value) {
 return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof own(value, 'then') === 'function'
}

function redirectError(error) {
 const code = own(error, 'code')
 return code === 'REDIRECT' || code === 'ERR_REDIRECT' || code === 'REDIRECT_REJECTED'
}

function hasRedirect(value) {
 if (!isRecord(value)) return false
 return own(value, 'redirected') === true || !!own(value, 'redirect') || !!own(value, 'location')
}

function safeResult(base, extra = {}) {
 return { ...base, ...extra }
}

function baseSuccess(code, message, mode, sites, extra = {}) {
 return { ok: true, code, message, mode, sites, ...extra }
}

function asBinary(chunk) {
 if (Buffer.isBuffer(chunk)) return chunk
 if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
 if (chunk instanceof ArrayBuffer) return Buffer.from(chunk)
 return null
}

function errorCode(error) {
 return error instanceof Denied ? error.code : null
}

const TENSOR_WIDTHS = new Map([
 ['BOOL', 1n], ['U8', 1n], ['I8', 1n], ['F8_E5M2', 1n], ['F8_E4M3', 1n],
 ['F16', 2n], ['BF16', 2n], ['I16', 2n], ['U16', 2n],
 ['F32', 4n], ['I32', 4n], ['U32', 4n], ['F64', 8n], ['I64', 8n], ['U64', 8n]
])

async function readExactly(handle, buffer, position) {
 let offset = 0
 while (offset < buffer.length) {
  const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset)
  if (!bytesRead) return false
  offset += bytesRead
 }
 return true
}

function validateHeader(parsed, dataSize) {
 if (!isRecord(parsed)) return false
 const keys = Object.keys(parsed)
 const tensorKeys = keys.filter(key => key !== '__metadata__')
 if (tensorKeys.length < 1) return false
 if (Object.hasOwn(parsed, '__metadata__')) {
  const metadata = parsed.__metadata__
  if (!isRecord(metadata) || Array.isArray(metadata)) return false
  if (Object.keys(metadata).length > 4096) return false
  for (const value of Object.values(metadata)) if (typeof value !== 'string') return false
 }
 const intervals = []
 for (const key of tensorKeys) {
  if (!key || key.length > 1024) return false
  const tensor = parsed[key]
  if (!isRecord(tensor)) return false
  if (typeof tensor.dtype !== 'string' || !TENSOR_DTYPES.has(tensor.dtype)) return false
  if (!Array.isArray(tensor.shape) || tensor.shape.length > 32) return false
  let elements = 1n
  for (const dim of tensor.shape) {
   if (!Number.isSafeInteger(dim) || dim < 0) return false
   elements *= BigInt(dim)
  }
  const offsets = tensor.data_offsets
  if (!Array.isArray(offsets) || offsets.length !== 2) return false
  const [begin, end] = offsets
  if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end < begin || end > dataSize) return false
  const expectedBytes = elements * TENSOR_WIDTHS.get(tensor.dtype)
  if (expectedBytes !== BigInt(end - begin)) return false
  intervals.push([begin, end])
 }
 intervals.sort((left, right) => left[0] - right[0] || left[1] - right[1])
 let cursor = 0
 for (const [begin, end] of intervals) {
  if (begin !== cursor) return false
  cursor = end
 }
 return cursor === dataSize
}

async function validateSafetensors(file, size) {
 if (!Number.isSafeInteger(size) || size < 10) return false
 let handle
 try {
  handle = await fs.promises.open(file, 'r')
  const prefix = Buffer.alloc(8)
  if (!await readExactly(handle, prefix, 0)) return false
  const headerLengthBig = prefix.readBigUInt64LE(0)
  if (headerLengthBig <= 0n || headerLengthBig > BigInt(MAX_HEADER_BYTES)) return false
  const headerLength = Number(headerLengthBig)
  const dataSize = size - 8 - headerLength
  if (dataSize < 0 || dataSize > Number.MAX_SAFE_INTEGER) return false
  const headerBytes = Buffer.alloc(headerLength)
  if (!await readExactly(handle, headerBytes, 8)) return false
  let parsed
  try {
   const text = new TextDecoder('utf-8', { fatal: true }).decode(headerBytes)
   parsed = JSON.parse(text)
  } catch { return false }
  return validateHeader(parsed, dataSize)
 } catch {
  return false
 } finally {
  if (handle) try { await handle.close() } catch {}
 }
}

function processAlive(pid) {
 if (!Number.isInteger(pid) || pid <= 0) return false
 if (pid === process.pid) return true
 try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

export function createDiscovery({
 root,
 providers = {},
 policy = () => ({ offline: true }),
 local = async () => [],
 enqueue,
 now = Date.now
} = {}) {
 if (typeof root !== 'string' || !root.trim() || root.includes('\0')) throw TypeError('发现服务需要有效数据目录')
 if (!isRecord(providers) && (providers === null || (typeof providers !== 'object' && typeof providers !== 'function'))) throw TypeError('providers 必须是合成适配器映射')
 if (typeof policy !== 'function' || typeof local !== 'function') throw TypeError('发现服务缺少可信策略或本地检索函数')
 if (typeof now !== 'function') throw TypeError('now 必须是函数')
 if (enqueue !== undefined && enqueue !== null && typeof enqueue !== 'function') throw TypeError('enqueue 必须是可信注入函数')
 const directory = path.resolve(root)
 const tempDir = path.join(directory, 'p5-tmp')
 const blobDir = path.join(directory, 'p5-blobs')
 let store
 try {
  store = openStore({ root: directory, now })
 } catch { throw Error('发现存储不可用') }
 let closed = false
  const activeDownloads = new Map()
 const keyed = String(now() || 0)
 const enqueueGate = `${process.pid}:${keyed}`

 function clock() {
  try {
   const value = Number(now())
   return Number.isFinite(value) ? Math.trunc(value) : null
  } catch { return null }
 }

 function readPolicy(project) {
  let raw
  try {
   raw = policy(project)
  } catch { return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] } }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || isThenable(raw)) {
   return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] }
  }
  let offline
  try { offline = raw.offline } catch { return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] } }
  if (offline === true) return { ok: true, manual: false, offline: true, mode: 'offline', sites: [] }
  if (offline !== false) return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] }
  let mode, owner, sites, expiresAt, maxFiles, maxBytes, maxFileBytes, minFreeBytes, maxExperiments, approvedIds, grantId
  try {
   mode = raw.mode
   owner = raw.project
   sites = raw.sites
   expiresAt = raw.expiresAt
   maxFiles = raw.maxFiles
   maxBytes = raw.maxBytes
   maxFileBytes = raw.maxFileBytes
   minFreeBytes = raw.minFreeBytes
   maxExperiments = raw.maxExperiments
   approvedIds = raw.approvedIds
   grantId = raw.grantId
  } catch { return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] } }
  try {
   if (mode !== 'manual' || owner !== project || !Array.isArray(sites) || sites.length > 32) {
    return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] }
   }
   const cleanSites = []
   for (let index = 0; index < sites.length; index++) {
    const site = sites[index]
    if (!validSite(site)) return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] }
    if (!cleanSites.includes(site)) cleanSites.push(site)
   }
   if (!Array.isArray(approvedIds) || approvedIds.length > 4096) {
    return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] }
   }
   const cleanApproved = []
   for (let index = 0; index < approvedIds.length; index++) {
    const id = approvedIds[index]
    if (typeof id !== 'string' || !ID.test(id)) return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] }
    if (!cleanApproved.includes(id)) cleanApproved.push(id)
   }
   const current = clock()
   if (current === null || typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] }
   }
   for (const limit of [maxFiles, maxBytes, maxFileBytes, minFreeBytes, maxExperiments]) {
    if (!Number.isSafeInteger(limit) || limit < 0) return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] }
   }
   if (typeof grantId !== 'string' || !GRANT_ID.test(grantId)) return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] }
   if (current >= expiresAt) {
    return { ok: true, manual: false, offline: true, mode: 'offline', sites: [], reason: 'policy_revoked' }
   }
   return {
    ok: true, manual: true, offline: false, mode: 'manual', sites: cleanSites, project,
    expiresAt, maxFiles, maxBytes, maxFileBytes, minFreeBytes, maxExperiments,
    approvedIds: cleanApproved, grantId
   }
  } catch {
   return { ok: false, code: 'policy_invalid', mode: 'offline', sites: [] }
  }
 }

 function canUse(grant, site, candidateId) {
  if (!grant.manual) return false
  if (typeof site === 'string' && !grant.sites.includes(site)) return false
  if (typeof candidateId === 'string' && !grant.approvedIds.includes(candidateId)) return false
  return true
 }

 function audit(request, code, { grantId = null, site = null, candidateId = null, bytes = null } = {}) {
  if (closed || !request || !request.project || typeof request.project !== 'string' || request.project.length > 96) return
  try {
   store.appendAudit({
    at: clock() ?? 0, project: request.project, grantId, action: request.action,
    site: typeof site === 'string' && validSite(site) ? site : null,
    candidateId: typeof candidateId === 'string' && ID.test(candidateId) ? candidateId : null,
    code: typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? code : 'unknown',
    bytes: Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null
   })
  } catch {}
 }

 function installed(project) {
  try { return store.listInstalled(project) } catch { return [] }
 }

 async function readLocal(request) {
  if (typeof local !== 'function') return { ok: false }
  let value
  try { value = await local(structuredClone(request)) } catch { return { ok: false } }
  if (!Array.isArray(value)) return { ok: false }
  const result = []
  for (const raw of value) {
   const cleaned = normalizeCandidate(raw, own(raw, 'site'), request.architecture)
   if (cleaned) result.push(cleaned)
  }
  return { ok: true, items: result }
 }

 async function search(request) {
  const installedNow = installed(request.project)
  const localResult = await readLocal(request)
  if (!localResult.ok) return safeResult(fail('local_unavailable'), { installed: installedNow })
  const localItems = localResult.items
  let grant = readPolicy(request.project)
  const gap = !localItems.some(candidate => candidate.compatible === true)
  const wantsRemote = gap || request.explicit === true
  if (!wantsRemote) {
   return baseSuccess('local_results', '本地已有兼容候选；未显式请求远程搜索', grant.manual ? 'manual' : 'offline', [], {
    local: localItems, candidates: [], installed: installedNow
   })
  }
  if (!grant.ok) {
   if (grant.code === 'policy_invalid') return safeResult(fail('policy_invalid'), { local: localItems, candidates: [], installed: installedNow })
  }
  if (!grant.manual) {
   if (request.site !== undefined) {
    return baseSuccess('local_results', '当前无远程授权，仅返回本地结果', 'offline', [], {
     local: localItems, candidates: [], installed: installedNow
    })
   }
   return baseSuccess('local_results', '当前无远程授权，已降级为本地检索', 'offline', [], {
    local: localItems, candidates: [], installed: installedNow
   })
  }
  let targetSites
  if (request.site !== undefined) {
   if (!grant.sites.includes(request.site)) {
    return safeResult(fail('site_not_allowed'), { mode: grant.mode, local: localItems, candidates: [], installed: installedNow })
   }
   if (!ownProvider(providers, request.site) || typeof own(ownProvider(providers, request.site), 'search') !== 'function') {
    return safeResult(fail('site_unavailable'), { mode: grant.mode, local: localItems, candidates: [], installed: installedNow })
   }
   targetSites = [request.site]
  } else {
   targetSites = grant.sites.filter(site => {
    const provider = ownProvider(providers, site)
    return provider && typeof own(provider, 'search') === 'function'
   })
   if (!targetSites.length) {
    return safeResult(fail('site_unavailable'), { mode: grant.mode, local: localItems, candidates: [], installed: installedNow })
   }
  }
  const candidates = []
  const seen = new Set()
  const accessed = []
  let failedSites = 0
  let redirected = false
  for (const site of targetSites) {
   const before = readPolicy(request.project)
   if (!before.manual || before.grantId !== grant.grantId || !canUse(before, site)) break
   const provider = ownProvider(providers, site)
   if (!provider) continue
   const searchFn = own(provider, 'search')
   if (typeof searchFn !== 'function') continue
   const query = { site, keywords: request.keywords ? [...request.keywords] : [], architecture: request.architecture ?? null }
   let response
   try {
    response = await searchFn.call(provider, query)
   } catch (error) {
    if (redirectError(error)) redirected = true
    failedSites++
    continue
   }
   const after = readPolicy(request.project)
   if (!after.manual || after.grantId !== grant.grantId || !canUse(after, site)) break
   if (hasRedirect(response)) { redirected = true; failedSites++; continue }
   let rawItems = null
   if (Array.isArray(response)) rawItems = response
   else if (isRecord(response)) {
    const wrapped = own(response, 'items') !== undefined ? own(response, 'items') : own(response, 'candidates')
    if (Array.isArray(wrapped)) rawItems = wrapped
    else if (isRecord(wrapped)) rawItems = [wrapped]
    else if (isRecord(own(response, 'candidate'))) rawItems = [own(response, 'candidate')]
   }
   if (!rawItems) { failedSites++; continue }
   accessed.push(site)
   for (const raw of rawItems.slice(0, 512)) {
    const checked = normalizeCandidate(raw, site, request.architecture)
    if (!checked) continue
    if (checked.site !== site) continue
    if (checked.bytes > 1024 * 1024 * 1024 * 1024) continue
    if (!request.architecture && checked.compatible !== (own(raw, 'compatible') === true)) continue
    const key = `${site}\u0000${checked.id}`
    if (seen.has(key)) continue
    seen.add(key)
    candidates.push(checked)
    if (request.previewOnly !== true) {
     try { store.putCandidate(checked) } catch { return safeResult(fail('storage_failed'), { mode: grant.mode, local: localItems, candidates: [], installed: installedNow }) }
    }
   }
  }
  if (!accessed.length) {
   const finalGrant = readPolicy(request.project)
   if (grant.manual && !finalGrant.manual && finalGrant.code === 'policy_revoked') {
    return safeResult(fail('policy_revoked'), { local: localItems, candidates: [], installed: installedNow })
   }
   return safeResult(fail(redirected ? 'redirect_rejected' : 'search_failed'), {
    mode: finalGrant.manual ? 'manual' : 'offline', local: localItems, candidates: [], installed: installedNow
   })
  }
  const interrupted = accessed.length < targetSites.length && failedSites === 0
  if (interrupted) {
   return safeResult(fail('policy_revoked'), { local: localItems, candidates: [], installed: installedNow })
  }
  const code = failedSites > 0 ? 'partial' : 'searched'
  return baseSuccess(code, `已完成 ${accessed.length} 个已授权站点的合成检索`, grant.mode, accessed, {
   local: localItems, candidates, installed: installedNow
  })
 }

 function resolveCandidate(request, grant, installedList) {
  if (request.site === undefined || request.candidateId === undefined) return { code: 'invalid_input' }
  if (!grant.manual) return { code: 'offline' }
  if (!grant.sites.includes(request.site)) return { code: 'site_not_allowed' }
  if (!grant.approvedIds.includes(request.candidateId)) return { code: 'not_approved' }
  let candidate
  try { candidate = store.candidatesById(request.candidateId).find(item => item.site === request.site) } catch { return { code: 'storage_failed' } }
  if (!candidate) {
   const already = installedList.find(item => item.id === request.candidateId && item.site === request.site)
   if (already) candidate = already
  }
  if (!candidate) return { code: 'not_found' }
  if (candidate.site !== request.site || candidate.id !== request.candidateId) return { code: 'site_mismatch' }
  if (request.architecture && candidate.architecture !== request.architecture) return { code: 'incompatible' }
  if (unknownLicense(candidate.license)) return { code: 'unknown_license' }
  if (candidate.compatible !== true) return { code: 'incompatible' }
  if (candidate.bytes > grant.maxFileBytes) return { code: 'file_too_large' }
  return { candidate: publicCandidate(candidate) }
 }

 async function cleanupDeadTemp() {
  try {
   await fs.promises.mkdir(tempDir, { recursive: true })
   const names = await fs.promises.readdir(tempDir)
   for (const name of names) {
    const match = /^(\d+)-[0-9a-f-]+\.part$/.exec(name)
    if (!match) continue
    const pid = Number(match[1])
    if (pid === process.pid || processAlive(pid)) continue
    await fs.promises.unlink(path.join(tempDir, name)).catch(() => {})
   }
  } catch {}
 }

 async function removeFile(file) {
  if (!file) return
  try { await fs.promises.unlink(file) } catch {}
 }

 function streamChunk(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk)
  return null
}

 async function download(request) {
  const installedNow = installed(request.project)
  const grant = readPolicy(request.project)
  const denied = (code, extra = {}) => safeResult(fail(code), { mode: grant.manual ? grant.mode : 'offline', installed: installedNow, ...extra })
  if (request.site === undefined || request.candidateId === undefined) return denied('invalid_input')
  if (!grant.manual) return denied(grant.ok ? 'offline' : grant.code)
  if (!grant.sites.includes(request.site)) return denied('site_not_allowed')
  if (!grant.approvedIds.includes(request.candidateId)) return denied('not_approved')
  const resolved = resolveCandidate(request, grant, installedNow)
  if (resolved.code) return denied(resolved.code)
  const candidate = resolved.candidate
  const existing = installedNow.find(item => item.sha256 === candidate.sha256)
  if (existing) {
   if (request.previewOnly === true) return safeResult(baseSuccess('preview_only', '', 'manual', [request.site]), { installed: installedNow })
   return safeResult(baseSuccess('dedup', undefined, 'manual', [request.site]), { installed: [existing] })
  }
  const provider = ownProvider(providers, request.site)
  const downloader = provider ? own(provider, 'download') : undefined
  if (typeof downloader !== 'function') return denied('download_unavailable')
  if (request.previewOnly === true) {
   const fresh = readPolicy(request.project)
   if (!fresh.manual || fresh.grantId !== grant.grantId || !canUse(fresh, request.site, request.candidateId)) return denied('policy_revoked')
   return safeResult(baseSuccess('preview_only', undefined, 'manual', [request.site]), { installed: installedNow })
  }
  await cleanupDeadTemp()
  if (closed) return safeResult(fail('closed'), { installed: installed(request.project) })
  let reservation = null
  let activeId = null
  let tempFile = null
  let blobFile = null
  let createdBlob = false
  let finalized = false
  let lastGrant = grant
  let controller = null
  let iterator = null
  try {
   let reserved
   try {
    reserved = store.reserveDownload({
     project: request.project, grantId: grant.grantId, candidate,
     maxFiles: grant.maxFiles, maxBytes: grant.maxBytes,
     maxFileBytes: grant.maxFileBytes, minFreeBytes: grant.minFreeBytes
    })
   } catch { audit(request, 'storage_failed', { grantId: grant.grantId, site: request.site, candidateId: candidate.id, bytes: candidate.bytes }); return denied('storage_failed') }
   if (reserved.ok && reserved.dedup) return safeResult(baseSuccess('dedup', undefined, 'manual', [request.site]), { installed: reserved.installed ? [reserved.installed] : installed(request.project) })
   if (!reserved.ok) return denied(reserved.code)
   reservation = reserved.reservation
   activeId = reservation.id
   controller = new AbortController()
   let releaseActive
   const activeDone = new Promise(resolve => { releaseActive = resolve })
   activeDownloads.set(activeId, { controller, done: activeDone, release: releaseActive, tempFile: null })
   lastGrant = grant
   const checkFresh = (phase) => {
    if (closed) throw new Denied('closed')
    const fresh = readPolicy(request.project)
    if (!fresh.manual) {
     lastGrant = fresh
     throw new Denied(fresh.code === 'policy_invalid' ? 'policy_invalid' : 'policy_revoked')
    }
    lastGrant = fresh
    if (fresh.grantId !== reservation.grantId || !canUse(fresh, request.site, request.candidateId)
     || candidate.bytes > fresh.maxFileBytes || fresh.maxBytes < candidate.bytes || fresh.maxFiles < 1) {
     throw new Denied('policy_revoked')
    }
    return fresh
   }
   checkFresh('pre-call')
   const context = { signal: controller.signal, maxBytes: candidate.bytes }
   let outcome
   try {
    outcome = await downloader.call(provider, { ...candidate }, context)
   } catch (error) {
    if (closed) throw new Denied('closed')
    if (redirectError(error)) throw new Denied('redirect_rejected')
    if (error instanceof Denied) throw error
    throw new Denied('download_failed')
   }
   checkFresh('post-call')
   if (hasRedirect(outcome)) throw new Denied('redirect_rejected')
   let body = outcome
   const iterableOutcome = outcome && typeof outcome === 'object'
    && (typeof outcome[Symbol.asyncIterator] === 'function' || typeof outcome[Symbol.iterator] === 'function')
    && !Buffer.isBuffer(outcome) && !(outcome instanceof Uint8Array)
   if (isRecord(outcome) && !Buffer.isBuffer(outcome) && !(outcome instanceof Uint8Array) && !iterableOutcome) {
    if (own(outcome, 'bytes') !== undefined) body = own(outcome, 'bytes')
    else if (own(outcome, 'data') !== undefined) body = own(outcome, 'data')
    else if (own(outcome, 'stream') !== undefined) body = own(outcome, 'stream')
    else throw new Denied('download_failed')
   }
   const buffered = asBinary(body)
   if (buffered) {
    iterator = [buffered][Symbol.iterator]()
   } else if (body && typeof body === 'object' && typeof body[Symbol.asyncIterator] === 'function' && !Array.isArray(body)) {
    iterator = body[Symbol.asyncIterator]()
   } else if (body && typeof body === 'object' && typeof body[Symbol.iterator] === 'function' && !Array.isArray(body)) {
    iterator = body[Symbol.iterator]()
   } else {
    throw new Denied('download_failed')
   }
   await fs.promises.mkdir(tempDir, { recursive: true })
   tempFile = path.join(tempDir, `${process.pid}-${randomUUID()}.part`)
   const handle = await fs.promises.open(tempFile, 'wx', 0o600)
   const activeEntry = activeDownloads.get(activeId)
   if (activeEntry) activeEntry.tempFile = tempFile
   const hash = createHash('sha256')
   let received = 0
   let writeFailed = false
   try {
    checkFresh('pre-write')
    while (true) {
     let step
     try { step = await iterator.next() } catch (error) {
      if (closed) throw new Denied('closed')
      if (redirectError(error)) throw new Denied('redirect_rejected')
      throw new Denied('download_failed')
     }
     if (step === null || (typeof step !== 'object' && typeof step !== 'function')) throw new Denied('download_failed')
     let done, value
     try { done = step.done; value = step.value } catch { throw new Denied('download_failed') }
     if (done) break
     const chunk = streamChunk(value)
     if (!chunk) throw new Denied('download_failed')
     checkFresh('chunk')
     if (chunk.length === 0) continue
     received += chunk.length
     if (received > candidate.bytes) {
      controller.abort()
      throw new Denied('size_mismatch')
     }
     hash.update(chunk)
     let offset = 0
     while (offset < chunk.length) {
      const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
      if (!bytesWritten) throw new Denied('storage_failed')
      offset += bytesWritten
     }
    }
    checkFresh('post-stream')
    try { await handle.sync() } catch { writeFailed = true }
   } finally {
    if (writeFailed) controller.abort()
    try { await handle.close() } catch {}
   }
   if (writeFailed) throw new Denied('storage_failed')
   if (received !== candidate.bytes) throw new Denied('size_mismatch')
   const digest = hash.digest('hex')
   if (digest !== candidate.sha256) throw new Denied('digest_mismatch')
   let valid = false
   try { valid = await validateSafetensors(tempFile, received) } catch { valid = false }
   if (!valid) throw new Denied('format_invalid')
   checkFresh('pre-commit')
   try { await fs.promises.mkdir(blobDir, { recursive: true }); await fs.promises.chmod(blobDir, 0o700) } catch {}
   blobFile = path.join(blobDir, `${candidate.sha256}.safetensors`)
   try {
    await fs.promises.rename(tempFile, blobFile)
    createdBlob = true
    tempFile = null
   } catch (error) {
    let exists = false
    try { const stat = await fs.promises.stat(blobFile); exists = stat.isFile() && stat.size === candidate.bytes } catch {}
    if (!exists) throw new Denied('storage_failed')
    await removeFile(tempFile)
    tempFile = null
   }
   const fresh = checkFresh('pre-finalize')
   let result
   try {
    result = store.finalizeDownload({
     id: reservation.id, candidate,
     limits: { maxFiles: fresh.maxFiles, maxBytes: fresh.maxBytes, maxFileBytes: fresh.maxFileBytes, minFreeBytes: fresh.minFreeBytes }
    })
   } catch { result = { ok: false, code: 'storage_failed' } }
   if (result.reservationGone) reservation = null
   if (!result.ok) {
    if (createdBlob) {
     let referenced = true
     try { referenced = store.hasAnyInstalledSha(candidate.sha256) } catch {}
     if (!referenced) { await removeFile(blobFile); createdBlob = false }
    }
    if (result.reservationGone && result.code === 'storage_failed') return denied('storage_failed')
    return denied(result.code || 'storage_failed')
   }
   finalized = true
   const code = result.dedup ? 'dedup' : 'downloaded'
   if (result.reservationGone === undefined) reservation = null
   return safeResult(baseSuccess(code, undefined, 'manual', [request.site]), { installed: result.installed ? [result.installed] : installed(request.project) })
  } catch (error) {
   const code = errorCode(error) || 'storage_failed'
   try { controller?.abort() } catch {}
   if (iterator && typeof iterator.return === 'function') {
    try {
     const stopped = iterator.return()
     if (isThenable(stopped)) Promise.resolve(stopped).catch(() => {})
    } catch {}
   }
   if (createdBlob && blobFile) {
    let referenced = false
    try { referenced = store.hasAnyInstalledSha(candidate.sha256) } catch { referenced = true }
    if (!referenced) { await removeFile(blobFile); createdBlob = false }
   }
   if (reservation && !finalized) {
    try { store.releaseDownload(reservation.id) } catch {}
    reservation = null
   }
   return safeResult(fail(code), {
    mode: code === 'closed' ? 'offline' : lastGrant?.manual ? 'manual' : 'offline',
    installed: installed(request.project)
   })
  } finally {
   if (tempFile) await removeFile(tempFile)
   if (reservation && !finalized) { try { store.releaseDownload(reservation.id) } catch {} }
   if (activeId) { const entry = activeDownloads.get(activeId); activeDownloads.delete(activeId); try { entry?.release?.() } catch {} }
  }
 }

 async function enqueueCandidate(request) {
  const installedNow = installed(request.project)
  const grant = readPolicy(request.project)
  const denied = code => safeResult(fail(code), { mode: grant.manual ? grant.mode : 'offline', installed: installedNow })
  if (request.site === undefined || request.candidateId === undefined) return denied('invalid_input')
  if (!grant.manual) return denied(grant.ok ? 'offline' : grant.code)
  if (!grant.sites.includes(request.site)) return denied('site_not_allowed')
  if (!grant.approvedIds.includes(request.candidateId)) return denied('not_approved')
  const record = installedNow.find(item => item.site === request.site && item.id === request.candidateId)
  if (!record) return denied('not_installed')
  if (request.architecture && record.architecture !== request.architecture) return denied('incompatible')
  if (unknownLicense(record.license)) return denied('unknown_license')
  if (record.compatible !== true) return denied('incompatible')
  if (typeof enqueue !== 'function') return denied('enqueue_unavailable')
  if (request.previewOnly === true) {
   const fresh = readPolicy(request.project)
   if (!fresh.manual || fresh.grantId !== grant.grantId || !canUse(fresh, request.site, request.candidateId)) return denied('policy_revoked')
   return safeResult(baseSuccess('preview_only', '', 'manual', [request.site]), { installed: installedNow })
  }
  let reserved
  try {
   reserved = store.reserveExperiment({ project: request.project, grantId: grant.grantId, candidate: record, maxExperiments: grant.maxExperiments })
  } catch { return denied('storage_failed') }
  if (!reserved.ok) return denied(reserved.code)
  let leftPending = true
  try {
   const fresh = readPolicy(request.project)
   if (!fresh.manual || fresh.grantId !== grant.grantId || !canUse(fresh, request.site, request.candidateId)
    || fresh.maxExperiments < reserved.used || request.architecture && fresh.sites.length < 1) {
    try { store.abortExperiment(reserved.id) } catch {}
    leftPending = false
    return safeResult(fail('policy_revoked'), { mode: fresh.manual ? fresh.mode : 'offline', installed: installed(request.project) })
   }
   const verified = Object.freeze(publicCandidate(record))
   const sanitized = structuredClone(request)
   let answer
   try {
    answer = await enqueue(verified, sanitized)
   } catch {
    try { store.settleExperiment(reserved.id, 'uncertain') } catch {}
    leftPending = false
    return safeResult(fail('enqueue_failed'), { mode: 'manual', installed: installed(request.project) })
   }
   let settled = false
   try { settled = store.settleExperiment(reserved.id, 'enqueued') } catch {}
   leftPending = false
   if (!settled) return safeResult(fail('enqueue_failed'), { mode: 'manual', installed: installed(request.project) })
   return safeResult(baseSuccess('enqueued', undefined, 'manual', [request.site]), {
    installed: installed(request.project), enqueued: answer
   })
  } catch {
   if (leftPending) try { store.settleExperiment(reserved.id, 'uncertain') } catch {}
   return safeResult(fail('enqueue_failed'), { mode: 'manual', installed: installed(request.project) })
  }
 }

 async function run(input) {
  if (closed) return fail('closed')
   let request
   try { request = normalizeRequest(input) } catch { request = null }
  if (!request) return fail('invalid_input')
  try {
   if (request.action === 'status') {
    const grant = readPolicy(request.project)
    const mode = grant.manual ? 'manual' : 'offline'
    if (!grant.ok) return safeResult(fail('policy_invalid'), { installed: installed(request.project) })
    return baseSuccess('status', undefined, mode, grant.manual ? [...grant.sites] : [], { installed: installed(request.project) })
   }
   if (request.action === 'list') {
    const installedNow = installed(request.project)
    const localResult = await readLocal(request)
    if (!localResult.ok) return safeResult(fail('local_unavailable'), { mode: 'offline', local: [], installed: installedNow })
    return baseSuccess('listed', undefined, 'local', [], { local: localResult.items, installed: installedNow })
   }
   if (request.action === 'search') return await search(request)
   if (request.action === 'download') {
    const preview = request.previewOnly === true
    const result = await download(request)
    if (!preview) {
     const grantId = null
     audit(request, result.code, { grantId: grantId, site: request.site, candidateId: request.candidateId, bytes: null })
    }
    return result
   }
   const preview = request.previewOnly === true
   const result = await enqueueCandidate(request)
   if (!preview) audit(request, result.code, { site: request.site, candidateId: request.candidateId })
   return result
  } catch (error) {
   if (error instanceof Denied) return fail(error.code)
   return fail('storage_failed')
  }
}

 async function close() {
  if (closed) return { closed: true }
  closed = true
   for (const entry of activeDownloads.values()) {
    try { entry.controller?.abort() } catch {}
   }
   if (activeDownloads.size) {
    const pending = [...activeDownloads.values()].map(entry => entry.done)
    await Promise.race([
     Promise.all(pending),
     new Promise(resolve => { setTimeout(resolve, 1000) })
    ])
   }
   for (const [id, entry] of activeDownloads) {
    try { store.releaseDownload(id) } catch {}
    if (entry.tempFile) await removeFile(entry.tempFile)
   }
   activeDownloads.clear()
  await cleanupDeadTemp().catch(() => {})
  return store.close()
 }

 return { run, close }
}
