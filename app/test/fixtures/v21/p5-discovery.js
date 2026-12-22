const SITE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/
const ARCH = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const SHA256 = /^[0-9a-f]{64}$/
const CODE = /^[a-z][a-z0-9_]{0,39}$/
const UNSAFE = /[\x00-\x1f\x7f]/
const URL_IN_TEXT = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|data:)/i
const MAX_LIST = 512

export const UNVERIFIED_DISCOVERY_SITE = 'civitai.red'
export const DISCOVERY_ARCHITECTURES = Object.freeze(['sdxl', 'sd15', 'flux', 'krea2', 'moss'])

const CODE_TEXT = Object.freeze({
 invalid_input: '请求包含无效或不允许的参数',
 invalid_response: '发现服务返回了无法识别的响应',
 closed: '发现服务已关闭',
 offline: '当前离线或无有效手动授权，仅允许本地检索',
 policy_invalid: '可信授权信息无效，已按离线处理',
 policy_revoked: '授权已撤销、变更或过期，操作已中止',
 site_not_allowed: '指定站点不在当前可信授权范围内',
 site_unavailable: '指定站点没有可用的检索适配器',
 search_failed: '远程检索未获得可信结果',
 redirect_rejected: '检测到重定向或跨域返回，已拒绝',
 local_unavailable: '本地模型检索暂不可用',
 not_found: '候选不在后端已核验的发现缓存中',
 not_approved: '后端未批准该候选在当前授权下使用',
 site_mismatch: '候选站点与后端核验记录不一致',
 unknown_license: '候选许可未知，下载与研究入队已拒绝',
 incompatible: '候选与目标架构不兼容',
 file_too_large: '候选超过当前授权的单件大小上限',
 limit_files: '当前授权的文件数额度已用尽',
 limit_bytes: '当前授权的总容量额度不足',
 disk_space: '磁盘余量不足以安全保留下载空间',
 disk_unavailable: '后端无法核验磁盘余量',
 download_unavailable: '该站点没有可用的下载适配器',
 download_failed: '下载数据不可信或传输失败，临时内容已清理',
 size_mismatch: '下载大小与已核验声明不一致',
 digest_mismatch: '下载内容 SHA-256 与已核验声明不一致',
 format_invalid: '下载内容不是有效的 Safetensors 文件',
 storage_failed: '发现存储写入失败，操作未完成',
 not_installed: '候选尚未安装到当前项目，不能入队',
 enqueue_unavailable: '受控研究入队未配置',
 limit_experiments: '当前授权的研究实验预算已用尽',
 enqueue_failed: '受控入队结果未知，已保留预算占用，不自动重试',
 status: '已读取可信授权状态',
 listed: '已读取本地候选与当前项目安装记录',
 local_results: '已完成本地范围检索，未访问远程站点',
 searched: '已完成后端核验的明确检索',
 partial: '仅获得部分结果，远程站点未提供可用结果',
 preview_only: '仅完成无副作用预检，未写入或预留',
 downloaded: '后端已完成校验并安装到当前项目',
 dedup: '后端核验内容一致，复用已安装内容',
 enqueued: '后端已验证并提交受控研究入队',
})

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const own = (value, key) => {
 try { return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined } catch { return undefined }
}

/** Single-line, path/URL-free text for any backend or error string rendered by the panel. */
export function safeDiscoveryText(value, max = 240) {
 const limit = Number.isSafeInteger(max) && max > 0 ? max : 240
 let text = String(value ?? '')
 text = text.replace(/[\x00-\x1f\x7f]+/g, ' ')
 text = text.replace(/\b(?:https?|ftp|file|data|javascript|vbscript):(?:\/\/)?[^\s"'<>]+/gi, '［链接已隐藏］')
 text = text.replace(/\bwww\.[^\s"'<>]+/gi, '［链接已隐藏］')
 text = text.replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s"'<>|，。；;：:]*/g, '［路径已隐藏］')
 text = text.replace(/(^|[^A-Za-z0-9_.-])\/(?:[^\s"'<>/]+\/)+[^\s"'<>|，。；;：:]*/g, '$1［路径已隐藏］')
 text = text.replace(/\s+/g, ' ').trim()
 if (text.length > limit) text = text.slice(0, Math.max(0, limit - 1)) + '…'
 return text
}

export function safeDiscoveryError(value) {
 const message = typeof value === 'string' ? value : value?.message
 return safeDiscoveryText(message, 280) || '请求未完成，请稍后重试'
}

export function describeDiscoveryCode(code) {
 const key = typeof code === 'string' ? code : ''
 return Object.hasOwn(CODE_TEXT, key) ? CODE_TEXT[key] : safeDiscoveryText(key, 80) || '未知结果'
}

export function validDiscoverySite(value) {
 return typeof value === 'string' && value.length >= 1 && value.length <= 253 && SITE.test(value)
}

export function normalizeDiscoverySite(value) {
 return validDiscoverySite(value) ? value : ''
}

export function normalizeDiscoveryProject(value) {
 if (typeof value !== 'string') throw Error('项目标识必须是文本')
 const text = value.trim()
 if (text.length < 1 || text.length > 96 || UNSAFE.test(text) || /[\\/]/.test(text) || URL_IN_TEXT.test(text) || text.includes('..')) {
  throw Error('项目标识需为 1 至 96 个字符，且不能包含路径、网址或控制字符')
 }
 const normalized = text.normalize('NFC')
 if (normalized.length > 96) throw Error('项目标识过长')
 return normalized
}

export function normalizeCandidateId(value) {
 const text = typeof value === 'string' ? value : ''
 return ID.test(text) ? text : ''
}

export function normalizeDiscoveryArchitecture(value) {
 if (value === undefined || value === null || value === '') return ''
 if (typeof value !== 'string') throw Error('架构筛选必须是文本')
 const text = value.trim().toLowerCase()
 if (!text) return ''
 if (!ARCH.test(text)) throw Error('架构筛选格式无效')
 return text
}

export function normalizeDiscoveryKeywords(value) {
 if (value === undefined || value === null || value === '') return []
 let items
 if (typeof value === 'string') items = value.split(/[,，]/)
 else if (Array.isArray(value)) items = value
 else throw Error('关键词必须是文本或文本数组')
 const output = [], seen = new Set()
 for (const raw of items) {
  if (typeof raw !== 'string') throw Error('每个关键词都必须是文本')
  const item = raw.trim()
  if (!item) continue
  if (item.length > 64 || UNSAFE.test(item)) throw Error('每个关键词需为 1 至 64 个单行字符')
  if (!seen.has(item)) { seen.add(item); output.push(item) }
 }
 if (output.length > 12) throw Error('关键词最多 12 个')
 return output
}

export function isKnownLicense(value) {
 if (typeof value !== 'string') return false
 const normalized = value.toLowerCase().replace(/\s+/g, ' ').trim()
 if (!normalized) return false
 return !/^(?:unknown(?:\b|[-_].*)?|unlicensed|none|n\/?a|noassertion|not specified)$/.test(normalized)
}

export function normalizeDiscoveryCandidate(raw) {
 if (!isRecord(raw)) return null
 const id = normalizeCandidateId(raw.id)
 if (!id) return null
 const site = normalizeDiscoverySite(raw.site)
 if (!site) return null
 const name = typeof raw.name === 'string' ? raw.name.trim() : ''
 if (name.length < 1 || name.length > 160 || UNSAFE.test(name) || /[\\/]/.test(name) || URL_IN_TEXT.test(name)) return null
 if (typeof raw.architecture !== 'string' || !ARCH.test(raw.architecture)) return null
 const architecture = raw.architecture.toLowerCase()
 let license = 'unknown'
 if (raw.license !== undefined && raw.license !== null) {
  if (typeof raw.license !== 'string') return null
  license = raw.license.trim()
  if (license.length < 1 || license.length > 80 || UNSAFE.test(license) || /[\\/]/.test(license) || URL_IN_TEXT.test(license)) return null
 }
 const bytes = raw.bytes
 if (!Number.isSafeInteger(bytes) || bytes <= 0) return null
 if (typeof raw.compatible !== 'boolean') return null
 let version = null
 if (raw.version !== undefined && raw.version !== null) {
  if (typeof raw.version !== 'string') return null
  version = raw.version.trim()
  if (version.length < 1 || version.length > 64 || UNSAFE.test(version) || /[\\/]/.test(version) || URL_IN_TEXT.test(version)) return null
 }
 const sha256 = typeof raw.sha256 === 'string' && SHA256.test(raw.sha256) ? raw.sha256 : ''
 if (!sha256) return null
 const compatible = raw.compatible === true
 return { id, name, site, architecture, license: license || 'unknown', bytes, compatible, version, sha256 }
}

export function normalizeDiscoveryList(value) {
 if (!Array.isArray(value)) return []
 const output = [], seen = new Set()
 for (const raw of value.slice(0, MAX_LIST)) {
  const item = normalizeDiscoveryCandidate(raw)
  if (!item) continue
  const key = item.site + '\u0000' + item.id
  if (seen.has(key)) continue
  seen.add(key)
  output.push(item)
 }
 return output
}

export function normalizeEnqueuedSummary(value) {
 if (!isRecord(value)) return {}
 const output = {}
 const id = typeof value.id === 'string' ? safeDiscoveryText(value.id, 128) : ''
 const status = typeof value.status === 'string' ? safeDiscoveryText(value.status, 64) : ''
 if (id) output.id = id
 if (status) output.status = status
 return output
}

function unwrapDiscoveryReply(raw) {
 if (!isRecord(raw)) return raw
 if (typeof raw.ok === 'boolean' || typeof raw.code === 'string') return raw
 for (const key of ['result', 'data']) {
  const inner = own(raw, key)
  if (isRecord(inner) && (typeof inner.ok === 'boolean' || typeof inner.code === 'string')) return inner
 }
 return raw
}

export function normalizeDiscoveryReply(raw) {
 const value = unwrapDiscoveryReply(raw)
 if (!isRecord(value)) {
  return { ok: false, code: 'invalid_response', message: describeDiscoveryCode('invalid_response'), mode: 'offline', sites: [], local: [], candidates: [], installed: [] }
 }
 const ok = value.ok === true
 const mode = ok && (value.mode === 'manual' || value.mode === 'offline' || value.mode === 'local') ? value.mode : 'offline'
 const sites = ok && Array.isArray(value.sites)
  ? [...new Set(value.sites.filter(site => validDiscoverySite(site)))].slice(0, 32)
  : []
 const code = typeof value.code === 'string' && CODE.test(value.code) ? value.code : 'invalid_response'
 const result = {
  ok, code,
  message: safeDiscoveryText(value.message, 280),
  mode, sites,
  local: normalizeDiscoveryList(value.local),
  candidates: normalizeDiscoveryList(value.candidates),
  installed: normalizeDiscoveryList(value.installed),
 }
 if (Object.hasOwn(value, 'enqueued')) {
  const summary = normalizeEnqueuedSummary(value.enqueued)
  if (Object.keys(summary).length) result.enqueued = summary
 }
 return result
}

const SUCCESS = Object.freeze({
 status: new Set(['status']),
 list: new Set(['listed']),
 search: new Set(['local_results', 'searched', 'partial']),
 download: new Set(['downloaded', 'dedup', 'preview_only']),
 enqueue: new Set(['enqueued', 'preview_only']),
})

export function discoverySuccess(action, reply) {
 const normalized = normalizeDiscoveryReply(reply)
 return normalized.ok === true && Boolean(SUCCESS[action]?.has(normalized.code))
}

export function buildDiscoveryRequest(action, values = {}) {
 if (!['status', 'list', 'search', 'download', 'enqueue'].includes(action)) throw Error('不支持的发现请求动作')
 if (!isRecord(values)) throw Error('发现请求参数无效')
 const project = normalizeDiscoveryProject(values.project)
 if (action === 'status' || action === 'list') return { action, project }
 if (action === 'search') {
  const request = { action, project }
  const keywords = normalizeDiscoveryKeywords(values.keywords)
  if (keywords.length) request.keywords = keywords
  const architecture = normalizeDiscoveryArchitecture(values.architecture)
  if (architecture) request.architecture = architecture
  if (values.site !== undefined && values.site !== null && values.site !== '') {
   const site = normalizeDiscoverySite(values.site)
   if (!site) throw Error('站点必须是精确小写的主机名')
   if (site === UNVERIFIED_DISCOVERY_SITE) throw Error('civitai.red 仍待核验，未接通远程搜索')
   request.site = site
  }
  if (values.explicit !== undefined) {
   if (typeof values.explicit !== 'boolean') throw Error('explicit 必须是布尔值')
   if (values.explicit) request.explicit = true
  }
  if (values.previewOnly !== undefined) {
   if (typeof values.previewOnly !== 'boolean') throw Error('previewOnly 必须是布尔值')
   if (values.previewOnly) request.previewOnly = true
  }
  return request
 }
 const site = normalizeDiscoverySite(values.site)
 if (!site) throw Error('下载或入队必须指定可信站点')
 if (site === UNVERIFIED_DISCOVERY_SITE) throw Error('civitai.red 仍待核验，未接通下载或入队')
 const candidateId = normalizeCandidateId(values.candidateId)
 if (!candidateId) throw Error('候选标识格式无效')
 return { action, project, site, candidateId }
}

export function formatDiscoveryBytes(value) {
 if (!Number.isSafeInteger(value) || value < 0) return '未知'
 if (value < 1024) return value + ' B'
 const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB']
 let scaled = value, unit = 'B'
 for (const next of units) {
  if (scaled < 1024) break
  scaled /= 1024
  unit = next
 }
 const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2
 return scaled.toFixed(digits) + ' ' + unit
}

export function discoveryCandidateKey(candidate) {
 return candidate && typeof candidate.site === 'string' && typeof candidate.id === 'string' ? candidate.site + '\u0000' + candidate.id : ''
}

export function discoveryLocalGap(local) {
 const list = Array.isArray(local) ? local : []
 const compatible = list.some(item => item && item.compatible === true)
 const ready = list.some(item => item && item.compatible === true && isKnownLicense(item.license))
 return { gap: !ready, compatible, licenseOnly: compatible && !ready }
}

function trustedManual(authorization) {
 return Boolean(authorization && authorization.trusted === true && authorization.mode === 'manual' && Array.isArray(authorization.sites))
}

export function discoveryDownloadAvailability(candidate, authorization, { installed = false, busy = false } = {}) {
 if (busy) return { ok: false, reason: '下载请求正在处理中，请勿重复提交' }
 if (!candidate) return { ok: false, reason: '候选信息无效' }
 if (!trustedManual(authorization)) return { ok: false, reason: '尚未取得可信手动授权，不能下载' }
 if (!validDiscoverySite(candidate.site)) return { ok: false, reason: '候选站点格式无效' }
 if (candidate.site === UNVERIFIED_DISCOVERY_SITE) return { ok: false, reason: 'civitai.red 待核验，尚未接通' }
 if (!authorization.sites.includes(candidate.site)) return { ok: false, reason: '站点不在当前可信授权范围内' }
 if (!isKnownLicense(candidate.license)) return { ok: false, reason: '许可未知，不能下载或安装' }
 if (candidate.compatible !== true) return { ok: false, reason: '与目标架构不兼容，不能下载' }
 if (installed) return { ok: false, reason: '已安装到当前项目，不显示重复下载' }
 return { ok: true, reason: '将提交下载请求，后端会逐次核验逐候选批准、期限、容量与磁盘余量' }
}

export function discoveryEnqueueAvailability(candidate, authorization, { installed = false, busy = false, uncertain = false } = {}) {
 if (busy) return { ok: false, reason: '研究入队请求正在处理中，请勿重复提交' }
 if (!candidate) return { ok: false, reason: '候选信息无效' }
 if (uncertain) return { ok: false, reason: '上次入队结果未知，已保留预算占用，不自动重试；请核对研究队列后刷新' }
 if (!installed) return { ok: false, reason: '需先安装到当前项目，才能申请研究入队' }
 if (!trustedManual(authorization)) return { ok: false, reason: '尚未取得可信手动授权，不能申请研究入队' }
 if (!validDiscoverySite(candidate.site)) return { ok: false, reason: '候选站点格式无效' }
 if (candidate.site === UNVERIFIED_DISCOVERY_SITE) return { ok: false, reason: 'civitai.red 待核验，尚未接通' }
 if (!authorization.sites.includes(candidate.site)) return { ok: false, reason: '站点不在当前可信授权范围内' }
 if (!isKnownLicense(candidate.license)) return { ok: false, reason: '许可未知，不能申请研究入队' }
 if (candidate.compatible !== true) return { ok: false, reason: '与目标架构不兼容，不能申请研究入队' }
 return { ok: true, reason: '仅提交研究入队，不触发 GPU、生成或自动推进；后端另核逐候选批准与实验预算' }
}

const REQUIRED_IDS = [
 'openDiscovery', 'discoveryDialog', 'p5Close', 'p5Refresh', 'p5AuthMode', 'p5AuthSites', 'p5AuthNote',
 'p5SearchForm', 'p5Keywords', 'p5Architecture', 'p5Site', 'p5OnlyCompatible', 'p5OnlyInstalled',
 'p5Search', 'p5SearchRemote', 'p5SearchHint', 'p5Notice', 'p5CompareSection', 'p5CompareCount', 'p5CompareClear',
 'p5Compare', 'p5LocalCount', 'p5Gap', 'p5LocalList', 'p5RemoteCount', 'p5RemoteHint', 'p5RemoteList',
 'p5InstalledCount', 'p5InstalledList',
]

/**
 * Mount the local-first discovery workbench. Only the injected API helper is used.
 * Every backend string is projected into text nodes, never parsed as markup.
 */
export function initDiscovery(api, { getProject = () => '', endpoint = '/api/discover' } = {}) {
 if (typeof api !== 'function') throw Error('LoRA 发现面板缺少请求接口')
 if (typeof document === 'undefined') throw Error('LoRA 发现面板只能在浏览器中初始化')
 if (typeof endpoint !== 'string' || !endpoint.trim()) throw Error('LoRA 发现面板缺少请求路由')
 const doc = document
 const nodes = Object.fromEntries(REQUIRED_IDS.map(id => [id, doc.getElementById(id)]))
 const missing = REQUIRED_IDS.filter(id => !nodes[id])
 if (missing.length) throw Error('LoRA 发现面板界面不完整：' + missing.join('、'))

 const make = (tag, className = '', text = '') => {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== '') node.textContent = String(text)
  return node
 }
 const button = (text, className, handler) => {
  const node = make('button', className, text)
  node.type = 'button'
  node.onclick = () => Promise.resolve().then(handler).catch(error => {
   if (!destroyed) setNotice(safeDiscoveryError(error), 'error')
  })
  return node
 }
 const clearNode = node => {
  if (typeof node.replaceChildren === 'function') node.replaceChildren()
  else node.textContent = ''
  return node
 }

 const authSnapshot = () => ({ trusted: state.auth.trusted, mode: state.auth.mode, sites: [...state.auth.sites] })
 const compare = new Map()
 const controllers = new Set()
 const busyDownloads = new Map()
 const busyEnqueues = new Map()
 const uncertainEnqueues = new Set()
 let destroyed = false, opened = false, currentNotice = ''
 let refreshPromise = null, sessionToken = 0
 const state = {
  epoch: 0,
  project: '',
  auth: { trusted: false, mode: 'offline', sites: [] },
  authLoading: false,
  listLoaded: false,
  remoteSearched: false,
  local: [], remote: [], installed: [],
  busySearch: false, busyRefresh: false,
 }

 function setNotice(message, tone = 'info') {
  currentNotice = safeDiscoveryText(message, 640)
  nodes.p5Notice.textContent = currentNotice
  nodes.p5Notice.dataset.tone = tone
 }

 function abortControllers() {
  for (const controller of controllers) {
   try { controller.abort() } catch {}
  }
  controllers.clear()
 }

 function mutationBusy() {
  return busyDownloads.size > 0 || busyEnqueues.size > 0
 }

 function sourceLabel(source) {
  return source === 'installed' ? '已安装' : source === 'remote' ? '授权站点候选' : '本地模型'
 }

 function isInstalled(candidate) {
  if (!candidate) return false
  return state.installed.some(item => item.sha256 === candidate.sha256 || (item.site === candidate.site && item.id === candidate.id))
 }

 function reconcileCompare() {
  const current = new Map()
  for (const item of state.local) current.set(discoveryCandidateKey(item), item)
  for (const item of state.remote) current.set(discoveryCandidateKey(item), item)
  for (const item of state.installed) current.set(discoveryCandidateKey(item), item)
  for (const [key, entry] of compare) {
   if (!current.has(key)) compare.delete(key)
   else entry.candidate = current.get(key)
  }
 }

 function addCompare(candidate, source) {
  const key = discoveryCandidateKey(candidate)
  if (!key || compare.has(key) || compare.size >= 3) return
  compare.set(key, { candidate, source: source || 'local' })
  renderCompare()
  renderLists()
 }

 function removeCompare(key) {
  if (compare.delete(key)) { renderCompare(); renderLists() }
 }

 function clearCompare() {
  if (!compare.size) return
  compare.clear(); renderCompare(); renderLists()
 }

 function renderAuthorization() {
  if (state.authLoading) nodes.p5AuthMode.textContent = '正在核验可信授权状态…'
  else if (!state.auth.trusted) nodes.p5AuthMode.textContent = '未取得可信手动授权（远程操作禁用）'
  else if (state.auth.mode === 'manual') nodes.p5AuthMode.textContent = '可信手动授权可用（仅限后端核验范围）'
  else nodes.p5AuthMode.textContent = '离线 / 无有效手动授权（仅本地）'
  const sites = state.auth.trusted && state.auth.mode === 'manual' ? state.auth.sites : []
  nodes.p5AuthSites.textContent = sites.length
   ? '可信授权站点：' + sites.map(site => site === UNVERIFIED_DISCOVERY_SITE ? site + '（待核验，未接通）' : site).join('、')
   : '可信授权站点：无'
  nodes.p5AuthNote.textContent = '页面不能授权或扩权。下载与研究入队由后端重新核验站点、逐候选批准、期限、容量、磁盘余量及实验预算；civitai.red 始终待核验，未接通。'
 }

 function renderSiteOptions() {
  const previous = nodes.p5Site.value || ''
  const options = []
  const placeholder = make('option', '', '不指定（仅按后端可信名单）')
  placeholder.value = ''
  options.push(placeholder)
  const allowed = state.auth.trusted && state.auth.mode === 'manual' ? state.auth.sites : []
  for (const site of allowed) {
   if (site === UNVERIFIED_DISCOVERY_SITE) continue
   const option = make('option', '', site + '（可信授权站点）')
   option.value = site
   options.push(option)
  }
  const unverified = make('option', '', UNVERIFIED_DISCOVERY_SITE + ' · 待核验 / 未接通')
  unverified.value = UNVERIFIED_DISCOVERY_SITE
  unverified.disabled = true
  options.push(unverified)
  nodes.p5Site.replaceChildren(...options)
  nodes.p5Site.value = previous !== UNVERIFIED_DISCOVERY_SITE && allowed.includes(previous) ? previous : ''
 }

 function renderCompare() {
  nodes.p5CompareCount.textContent = compare.size + ' / 3'
  nodes.p5CompareClear.disabled = destroyed || compare.size === 0
  nodes.p5CompareSection.hidden = compare.size === 0
  clearNode(nodes.p5Compare)
  if (!compare.size) return
  const table = make('table', 'p5dCompareTable')
  const head = make('thead'), headRow = make('tr')
  const corner = make('th', '', '字段'); corner.scope = 'col'; headRow.append(corner)
  for (const [key, entry] of compare) {
   const cell = make('th'); cell.scope = 'col'
   const name = make('span', 'p5dCompareName', safeDiscoveryText(entry.candidate.name, 80))
   const remove = button('移除', 'p5dTiny', () => removeCompare(key))
   remove.setAttribute?.('aria-label', '从比较中移除 ' + safeDiscoveryText(entry.candidate.name, 60))
   cell.append(name, remove)
   headRow.append(cell)
  }
  head.append(headRow); table.append(head)
  const body = make('tbody')
  const rows = [
   ['名称', entry => entry.candidate.name],
   ['来源', entry => sourceLabel(entry.source)],
   ['站点', entry => entry.candidate.site],
   ['架构', entry => entry.candidate.architecture],
   ['许可', entry => entry.candidate.license],
   ['大小', entry => formatDiscoveryBytes(entry.candidate.bytes)],
   ['兼容', entry => entry.candidate.compatible ? '兼容' : '不兼容'],
   ['版本', entry => entry.candidate.version || '未声明'],
   ['SHA-256', entry => entry.candidate.sha256, true],
  ]
  for (const [label, pick, code] of rows) {
   const row = make('tr'), labelCell = make('th', '', label); labelCell.scope = 'row'; row.append(labelCell)
   for (const entry of compare.values()) {
    const cell = make('td')
    if (code) cell.append(make('code', 'p5dCode', pick(entry)))
    else cell.textContent = safeDiscoveryText(pick(entry), 200)
    row.append(cell)
   }
   body.append(row)
  }
  table.append(body); nodes.p5Compare.append(table)
 }

 function visibleCandidates(list, section) {
  const compatibleOnly = nodes.p5OnlyCompatible.checked === true
  const installedOnly = nodes.p5OnlyInstalled.checked === true
  return list.filter(candidate => {
   if (compatibleOnly && candidate.compatible !== true) return false
   if (installedOnly && section !== 'installed' && !isInstalled(candidate)) return false
   return true
  })
 }

 function metaLine(label, value, code = false) {
  const line = make('div', 'p5dMetaLine')
  line.append(make('span', 'p5dMetaKey', label))
  if (code) line.append(make('code', 'p5dCode', safeDiscoveryText(value, 256)))
  else line.append(make('span', 'p5dMetaValue', safeDiscoveryText(value, 240)))
  return line
 }

 function addCompareControl(parent, candidate, source) {
  const key = discoveryCandidateKey(candidate)
  const already = compare.has(key), full = !already && compare.size >= 3
  const control = button(already ? '已加入比较' : full ? '比较已满' : '加入比较', 'p5dSmall', () => addCompare(candidate, source))
  control.disabled = already || full || destroyed
  control.title = already ? '该候选已在比较区' : full ? '最多同时比较 3 个候选，请先移除一个' : '加入候选比较'
  parent.append(control)
 }

 function candidateCard(candidate, section) {
  const card = make('article', 'p5dCard')
  card.dataset.candidate = discoveryCandidateKey(candidate)
  card.dataset.section = section
  const head = make('div', 'p5dCardHead')
  head.append(make('h4', 'p5dName', safeDiscoveryText(candidate.name, 160)))
  const badges = make('div', 'p5dBadges')
  badges.append(make('span', 'p5dBadge ' + (candidate.compatible ? 'ok' : 'bad'), candidate.compatible ? '兼容' : '不兼容'))
  badges.append(make('span', 'p5dBadge ' + (isKnownLicense(candidate.license) ? 'ok' : 'bad'), isKnownLicense(candidate.license) ? '许可明确' : '许可未知'))
  if (isInstalled(candidate)) badges.append(make('span', 'p5dBadge ok', '已安装'))
  head.append(badges); card.append(head)
  const facts = make('div', 'p5dFacts')
  facts.append(metaLine('候选', candidate.id, true))
  facts.append(metaLine('站点', candidate.site))
  facts.append(metaLine('架构', candidate.architecture))
  facts.append(metaLine('许可', candidate.license))
  facts.append(metaLine('大小', formatDiscoveryBytes(candidate.bytes)))
  facts.append(metaLine('版本', candidate.version || '未声明'))
  facts.append(metaLine('SHA-256', candidate.sha256, true))
  card.append(facts)
  const actions = make('div', 'p5dCardActions')
  addCompareControl(actions, candidate, section)
  const details = make('div', 'p5dActionDetails')
  if (section === 'remote') {
   const installed = isInstalled(candidate)
   if (installed) {
    actions.append(make('span', 'p5dInstalledTag', '已安装 · 不显示重复下载'))
    details.append(make('p', 'p5dReason', '该候选项已安装到当前项目，可在下方已安装区申请研究入队。'))
   } else {
    const busy = busyDownloads.has(discoveryCandidateKey(candidate)) || mutationBusy()
    const availability = discoveryDownloadAvailability(candidate, authSnapshot(), { installed: false, busy })
    const pending = busyDownloads.has(discoveryCandidateKey(candidate))
    const action = button(pending ? '下载校验中…' : '下载并安装', 'p5dPrimary', () => downloadCandidate(candidate))
    action.disabled = destroyed || !availability.ok
    action.title = availability.reason
    actions.append(action)
    details.append(make('p', 'p5dReason' + (availability.ok ? '' : ' bad'), availability.reason))
   }
  } else if (section === 'installed') {
   const busy = busyEnqueues.has(discoveryCandidateKey(candidate)) || mutationBusy()
   const uncertain = uncertainEnqueues.has(discoveryCandidateKey(candidate))
   const availability = discoveryEnqueueAvailability(candidate, authSnapshot(), { installed: true, busy, uncertain })
   const pending = busyEnqueues.has(discoveryCandidateKey(candidate))
   const action = button(pending ? '入队校验中…' : uncertain ? '结果待核对' : '申请研究入队', 'p5dPrimary', () => enqueueCandidate(candidate))
   action.disabled = destroyed || !availability.ok
   action.title = availability.reason
   actions.append(action)
   details.append(make('p', 'p5dReason' + (availability.ok ? '' : ' bad'), availability.reason))
  } else {
   details.append(make('p', 'p5dReason', '本地模型只用于本地检索和比较，不显示远程下载。'))
  }
  card.append(actions, details)
  return card
 }

 function renderList(section, list, countNode, listNode, emptyText) {
  const shown = visibleCandidates(list, section)
  countNode.textContent = (section === 'local' ? '本地候选 ' : section === 'remote' ? '授权站点候选 ' : '已安装 ')
   + list.length + ' 个' + (shown.length !== list.length ? '，当前显示 ' + shown.length + ' 个' : '')
  const content = []
  if (!shown.length) content.push(make('p', 'p5dEmpty', emptyText))
  else for (const candidate of shown) content.push(candidateCard(candidate, section))
  listNode.replaceChildren(...content)
 }

 function renderLists() {
  const filtersActive = nodes.p5OnlyCompatible.checked === true || nodes.p5OnlyInstalled.checked === true
  let localEmpty
  if (!state.listLoaded && !state.local.length) localEmpty = state.busyRefresh ? '正在读取本地模型档案…' : '尚未读取本地模型档案。'
  else if (!state.local.length) localEmpty = '暂无本地候选。'
  else localEmpty = filtersActive ? '当前筛选下没有匹配的本地候选。' : '暂无本地候选。'
  renderList('local', state.local, nodes.p5LocalCount, nodes.p5LocalList, localEmpty)
  let remoteEmpty
  if (state.busySearch) remoteEmpty = '正在执行后端核验的检索…'
  else if (state.authLoading) remoteEmpty = '正在核验可信授权状态，远程操作暂不可用。'
  else if (!state.auth.trusted) remoteEmpty = '尚未取得可信手动授权，未访问远程站点。'
  else if (state.auth.mode !== 'manual') remoteEmpty = '当前为离线或无有效手动授权，仅完成本地检索。'
  else if (!state.remoteSearched) remoteEmpty = '尚未执行明确远程搜索；本地优先搜索默认不自动访问远程。'
  else if (!state.remote.length) remoteEmpty = '本次未返回远程候选。'
  else remoteEmpty = filtersActive ? '当前筛选下没有匹配的远程候选。' : '本次未返回远程候选。'
  renderList('remote', state.remote, nodes.p5RemoteCount, nodes.p5RemoteList, remoteEmpty)
  let installedEmpty
  if (!state.listLoaded && !state.installed.length) installedEmpty = state.busyRefresh ? '正在读取当前项目安装记录…' : '尚未读取当前项目安装记录。'
  else installedEmpty = '当前项目暂无已安装候选。'
  renderList('installed', state.installed, nodes.p5InstalledCount, nodes.p5InstalledList, installedEmpty)

  const gap = discoveryLocalGap(state.local)
  if (!state.listLoaded && !state.local.length) nodes.p5Gap.textContent = '本地缺口：等待本地检索结果。'
  else if (gap.licenseOnly) nodes.p5Gap.textContent = '存在许可缺口：本地有兼容候选，但许可未知，尚无兼容且许可明确的本地候选。'
  else if (gap.gap) nodes.p5Gap.textContent = '存在本地缺口：没有兼容且许可明确的本地候选。'
  else nodes.p5Gap.textContent = '本地已有兼容且许可明确的候选，默认优先使用本地，不自动访问远程。'

  const usableSites = state.auth.trusted && state.auth.mode === 'manual'
   ? state.auth.sites.filter(site => site !== UNVERIFIED_DISCOVERY_SITE)
   : []
  if (state.authLoading) nodes.p5RemoteHint.textContent = '正在读取后端可信授权状态；完成前禁用明确远程搜索、下载与研究入队。'
  else if (!state.auth.trusted) nodes.p5RemoteHint.textContent = '未取得可信授权状态，远程操作全部禁用。仍可本地搜索，civitai.red 未接通。'
  else if (state.auth.mode !== 'manual' || !usableSites.length) nodes.p5RemoteHint.textContent = '当前没有已核验的手动授权站点，仅可本地检索。civitai.red 始终待核验，未接通。'
  else nodes.p5RemoteHint.textContent = '可信授权站点：' + usableSites.join('、') + '。明确搜索只向后端提交已授权站点，下载与入队由后端逐次复核逐候选批准、期限、容量与实验预算。civitai.red 始终待核验，未接通。'
 }

 function hasUsableAuthorization() {
  return state.auth.trusted === true && state.auth.mode === 'manual' && state.auth.sites.some(site => site !== UNVERIFIED_DISCOVERY_SITE)
 }

 function canExplicitSearch() {
  if (!hasUsableAuthorization()) return false
  const selected = nodes.p5Site.value || ''
  if (!selected) return true
  return selected !== UNVERIFIED_DISCOVERY_SITE && state.auth.sites.includes(selected)
 }

 function currentProject() {
  return normalizeDiscoveryProject(getProject?.())
 }

 function syncControls() {
  const locked = destroyed || mutationBusy()
  const formLocked = locked || state.busySearch || state.busyRefresh
  nodes.p5Refresh.disabled = locked || state.busyRefresh || state.busySearch
  nodes.p5Keywords.disabled = formLocked
  nodes.p5Architecture.disabled = formLocked
  nodes.p5OnlyCompatible.disabled = formLocked
  nodes.p5OnlyInstalled.disabled = formLocked
  let projectValid = true
  try { currentProject() } catch { projectValid = false }
  nodes.p5Search.disabled = locked || state.busySearch || !projectValid
  nodes.p5Site.disabled = formLocked || !hasUsableAuthorization()
  const remoteAllowed = canExplicitSearch() && projectValid && !state.busyRefresh
  nodes.p5SearchRemote.disabled = destroyed || locked || state.busySearch || !remoteAllowed
  if (!state.auth.trusted) nodes.p5SearchRemote.title = '需要后端先返回可信手动授权状态'
  else if (!hasUsableAuthorization()) nodes.p5SearchRemote.title = '没有已核验的可选授权站点，civitai.red 未接通'
  else if (!remoteAllowed) nodes.p5SearchRemote.title = '当前项目或所选站点未通过可信授权范围检查'
  else nodes.p5SearchRemote.title = '明确要求后端仅检索所选或全部可信授权站点'
  nodes.p5SearchHint.textContent = '本地优先搜索默认不发 explicit，后端先查本地并按规则决定是否降级。明确远程搜索只在可信手动授权下可用。'
 }

 function renderAll() {
  renderAuthorization()
  renderSiteOptions()
  renderCompare()
  renderLists()
  syncControls()
 }

  const AUTH_CLEAR_CODES = new Set(['offline', 'policy_revoked', 'policy_invalid', 'site_not_allowed', 'invalid_response'])

  function invalidateAuthorization() {
   state.auth = { trusted: false, mode: 'offline', sites: [] }
   state.remote = []
   state.remoteSearched = false
  }

  function stillCurrent(epoch, project) {
   if (destroyed || state.epoch !== epoch) return false
   try { return currentProject() === project } catch { return false }
  }

  function beginRequest(body) {
   let controller = null
   if (typeof AbortController === 'function') {
    controller = new AbortController()
    controllers.add(controller)
   }
   let promise
   try {
    promise = Promise.resolve(api(endpoint, body, controller?.signal))
   } catch (error) {
    if (controller) controllers.delete(controller)
    promise = Promise.reject(error)
   }
   return {
    promise,
    finish() { if (controller) controllers.delete(controller) },
   }
  }

  async function refresh() {
   if (destroyed || !opened || state.busyRefresh || mutationBusy()) return
   state.busyRefresh = true
   state.authLoading = true
   state.epoch += 1
   const epoch = state.epoch
   abortControllers()
   state.busySearch = false
   state.auth = { trusted: false, mode: 'offline', sites: [] }
   state.remote = []
   state.remoteSearched = false
   let project
   try {
    project = currentProject()
   } catch (error) {
    state.authLoading = false; state.busyRefresh = false
    reconcileCompare(); renderAll()
    setNotice(safeDiscoveryError(error), 'error')
    return
   }
   if (project !== state.project) {
    state.project = project
    state.local = []; state.installed = []; state.listLoaded = false
    compare.clear(); uncertainEnqueues.clear()
   }
   reconcileCompare(); renderAll()
   const task = (async () => {
    const statusCall = beginRequest({ action: 'status', project })
    const listCall = beginRequest({ action: 'list', project })
    const [statusSettled, listSettled] = await Promise.allSettled([statusCall.promise, listCall.promise])
    statusCall.finish(); listCall.finish()
    if (!stillCurrent(epoch, project)) {
     if (!destroyed && state.epoch === epoch) {
      state.authLoading = false; state.busyRefresh = false
      state.project = ''; state.local = []; state.installed = []; state.listLoaded = false
      state.auth = { trusted: false, mode: 'offline', sites: [] }
      state.remote = []; state.remoteSearched = false
      compare.clear(); uncertainEnqueues.clear()
      renderAll()
      setNotice('当前项目在读取过程中发生变化，已中止本次状态读取。请刷新后重试。', 'warn')
     }
     return
    }
    let statusGood = false, listGood = false
    const problems = []
    if (statusSettled.status === 'fulfilled') {
     const reply = normalizeDiscoveryReply(statusSettled.value)
     if (reply.ok && reply.code === 'status' && (reply.mode === 'manual' || reply.mode === 'offline')) {
      statusGood = true
      state.auth = { trusted: true, mode: reply.mode, sites: reply.mode === 'manual' ? [...reply.sites] : [] }
     } else {
      state.auth = { trusted: false, mode: 'offline', sites: [] }
      state.remote = []
      problems.push('可信授权状态无效（' + reply.code + ' · ' + describeDiscoveryCode(reply.code) + '）')
     }
    } else {
     state.auth = { trusted: false, mode: 'offline', sites: [] }
     state.remote = []
     problems.push('可信授权状态读取失败：' + safeDiscoveryError(statusSettled.reason))
    }
    if (listSettled.status === 'fulfilled') {
     const raw = unwrapDiscoveryReply(listSettled.value)
     const reply = normalizeDiscoveryReply(listSettled.value)
     state.listLoaded = true
     if (reply.ok && reply.code === 'listed') {
      listGood = true
      state.local = reply.local
      state.installed = reply.installed
     } else {
      state.local = []
      if (Array.isArray(raw?.installed)) state.installed = reply.installed
      problems.push('本地列表读取未完成（' + reply.code + ' · ' + describeDiscoveryCode(reply.code) + '）')
     }
    } else {
     state.listLoaded = true; state.local = []
     problems.push('本地列表读取失败：' + safeDiscoveryError(listSettled.reason))
    }
    state.authLoading = false; state.busyRefresh = false
    reconcileCompare(); renderAll()
    if (statusGood && listGood) {
     setNotice('已读取可信授权状态与本地档案。本地候选 ' + state.local.length + ' 个，已安装 ' + state.installed.length + ' 个。未自动访问任何远程站点。', state.auth.mode === 'manual' ? 'ok' : 'info')
    } else {
     if (!state.auth.trusted && state.auth.mode === 'offline') state.remote = []
     renderAll()
     setNotice(problems.join('；') + '。远程操作保持禁用，仍可尝试本地检索。', 'error')
    }
   })()
   refreshPromise = task
   try { await task } finally { if (refreshPromise === task) refreshPromise = null }
  }

  async function runSearch(explicit) {
   if (destroyed || state.busySearch || mutationBusy()) return
   if (refreshPromise) { try { await refreshPromise } catch {} }
   if (destroyed || state.busySearch || mutationBusy()) return
   const token = sessionToken
   let activeEpoch = state.epoch
   state.busySearch = true
   renderLists()
   syncControls()
   try {
    let project
    try { project = currentProject() } catch (error) { setNotice(safeDiscoveryError(error), 'error'); return }
    if (project !== state.project || !state.listLoaded) {
     state.busySearch = false
     await refresh()
     if (destroyed || !opened || sessionToken !== token) return
     activeEpoch = state.epoch
     state.busySearch = true
     project = currentProject()
     renderLists(); syncControls()
    }
    if (explicit && !canExplicitSearch()) {
     setNotice(!state.auth.trusted ? '未取得可信手动授权，不能明确搜索远程站点。' : '所选站点不在可信授权范围内，或只有待核验的 civitai.red，不能发起远程搜索。', 'warn')
     return
    }
    const rawSite = nodes.p5Site.value || ''
    let site = ''
    if (rawSite && rawSite !== UNVERIFIED_DISCOVERY_SITE && state.auth.trusted && state.auth.mode === 'manual' && state.auth.sites.includes(rawSite)) site = rawSite
    const body = buildDiscoveryRequest('search', {
     project,
     keywords: nodes.p5Keywords.value,
     architecture: nodes.p5Architecture.value,
     ...(site ? { site } : {}),
     explicit: explicit === true,
    })
    const epoch = activeEpoch
    const call = beginRequest(body)
    try {
     const raw = await call.promise
     if (!stillCurrent(epoch, project)) return
     const rawValue = unwrapDiscoveryReply(raw)
     const reply = normalizeDiscoveryReply(raw)
     if (discoverySuccess('search', raw)) {
      if (reply.mode === 'offline') {
       state.auth = { trusted: true, mode: 'offline', sites: [] }
       state.remote = []
      }
      state.local = reply.local
      state.remote = reply.code === 'local_results' ? [] : reply.candidates
      if (Array.isArray(rawValue?.installed)) state.installed = reply.installed
      state.listLoaded = true
      state.remoteSearched = explicit || reply.sites.length > 0 || reply.code === 'searched' || reply.code === 'partial'
      reconcileCompare(); renderAll()
      if (reply.code === 'searched' || reply.code === 'partial') {
       setNotice(reply.code + ' · ' + describeDiscoveryCode(reply.code) + '。后端实际访问 ' + (reply.sites.length ? reply.sites.join('、') : '无远程站点')
        + '，远程候选 ' + state.remote.length + ' 个，本地 ' + state.local.length + ' 个，已安装 ' + state.installed.length + ' 个。', reply.code === 'searched' ? 'ok' : 'warn')
      } else {
       const tail = reply.mode === 'offline'
        ? '当前为离线或无有效授权，未访问远程站点。'
        : explicit ? '后端未返回远程结果。' : '未明确要求远程搜索，本地已有兼容结果时不会自动访问远程。'
       setNotice(reply.code + ' · ' + describeDiscoveryCode(reply.code) + '。本地 ' + state.local.length + ' 个，远程 0 个，已安装 ' + state.installed.length + ' 个。' + tail,
        reply.mode === 'offline' ? 'warn' : 'info')
      }
     } else {
      if (AUTH_CLEAR_CODES.has(reply.code)) invalidateAuthorization()
      else state.remote = []
      if (Array.isArray(rawValue?.local)) state.local = reply.local
      if (Array.isArray(rawValue?.installed)) state.installed = reply.installed
      state.listLoaded = true
      reconcileCompare(); renderAll()
      setNotice('检索未完成（' + reply.code + ' · ' + describeDiscoveryCode(reply.code) + '）' + (reply.message ? ' · ' + reply.message : '') + '。未自动重试。', reply.code === 'site_not_allowed' || reply.code === 'policy_revoked' || reply.code === 'policy_invalid' || reply.code === 'offline' ? 'error' : 'warn')
     }
    } catch (error) {
     if (!stillCurrent(epoch, project)) return
     state.remote = []
     reconcileCompare(); renderAll()
     setNotice('检索未完成：' + safeDiscoveryError(error) + '。未自动重试，也未访问其他站点。', 'error')
    } finally {
     call.finish()
    }
   } catch (error) {
    if (!destroyed && sessionToken === token && state.epoch === activeEpoch) setNotice(safeDiscoveryError(error), 'error')
   } finally {
    if (!destroyed && sessionToken === token && state.epoch === activeEpoch) {
     state.busySearch = false
     renderAll()
    }
   }
  }

  async function downloadCandidate(candidate) {
   const key = discoveryCandidateKey(candidate)
   if (destroyed || state.busyRefresh || state.busySearch || mutationBusy()) return
   let project
   try { project = currentProject() } catch (error) { setNotice(safeDiscoveryError(error), 'error'); return }
   if (project !== state.project) {
    setNotice('当前项目已变化，未提交下载请求。请刷新可信授权与本地列表后重试。', 'warn')
    return
   }
   const installed = isInstalled(candidate)
   const availability = discoveryDownloadAvailability(candidate, authSnapshot(), { installed, busy: busyDownloads.has(key) })
   if (!availability.ok) { setNotice(availability.reason, 'warn'); return }
   const body = buildDiscoveryRequest('download', { project, site: candidate.site, candidateId: candidate.id })
   busyDownloads.set(key, true)
   renderAll()
   const epoch = state.epoch
   const call = beginRequest(body)
   try {
    const raw = await call.promise
    if (!stillCurrent(epoch, project)) return
    const rawValue = unwrapDiscoveryReply(raw)
    const reply = normalizeDiscoveryReply(raw)
    if (reply.ok && (reply.code === 'downloaded' || reply.code === 'dedup')) {
     if (Array.isArray(rawValue?.installed)) state.installed = reply.installed
     else if (!isInstalled(candidate)) state.installed = [...state.installed, { ...candidate }]
     state.listLoaded = true
     reconcileCompare(); renderAll()
     const backend = reply.message ? ' · 后端：' + reply.message : ''
     setNotice(reply.code + ' · ' + describeDiscoveryCode(reply.code) + '。候选 ' + candidate.id + ' · ' + candidate.name + ' · ' + candidate.site
      + ' · ' + formatDiscoveryBytes(candidate.bytes) + ' · 已安装 ' + state.installed.length + ' 项' + backend, 'ok')
    } else {
     if (AUTH_CLEAR_CODES.has(reply.code)) invalidateAuthorization()
     if (Array.isArray(rawValue?.installed)) state.installed = reply.installed
     reconcileCompare(); renderAll()
     if (reply.code === 'preview_only') setNotice('下载仅返回 preview_only，未安装。请重新发起正式下载请求。', 'warn')
     else {
      const extra = reply.code === 'not_approved' ? ' · 页面未提交任何批准信息，逐候选批准仅由后端核验' : ''
      setNotice('下载未完成（' + reply.code + ' · ' + describeDiscoveryCode(reply.code) + '）' + (reply.message ? ' · ' + reply.message : '') + extra + '。未自动重试。', 'error')
     }
    }
   } catch (error) {
    if (!stillCurrent(epoch, project)) return
    invalidateAuthorization()
    reconcileCompare(); renderAll()
    setNotice('下载请求未完成，结果未知：' + safeDiscoveryError(error) + '。不会自动重试，请刷新可信状态并核对已安装列表。', 'error')
   } finally {
    call.finish()
    if (!destroyed && state.epoch === epoch) {
     busyDownloads.delete(key)
     renderAll()
    }
   }
  }

  async function enqueueCandidate(candidate) {
   const key = discoveryCandidateKey(candidate)
   if (destroyed || state.busyRefresh || state.busySearch || mutationBusy()) return
   let project
   try { project = currentProject() } catch (error) { setNotice(safeDiscoveryError(error), 'error'); return }
   if (project !== state.project) {
    setNotice('当前项目已变化，未提交研究入队请求。请刷新可信授权与已安装列表后重试。', 'warn')
    return
   }
   const installed = isInstalled(candidate)
   const availability = discoveryEnqueueAvailability(candidate, authSnapshot(), { installed, busy: busyEnqueues.has(key), uncertain: uncertainEnqueues.has(key) })
   if (!availability.ok) { setNotice(availability.reason, 'warn'); return }
   const body = buildDiscoveryRequest('enqueue', { project, site: candidate.site, candidateId: candidate.id })
   busyEnqueues.set(key, true)
   renderAll()
   const epoch = state.epoch
   const call = beginRequest(body)
   try {
    const raw = await call.promise
    if (!stillCurrent(epoch, project)) return
    const reply = normalizeDiscoveryReply(raw)
    if (reply.ok && reply.code === 'enqueued') {
     reconcileCompare(); renderAll()
     const summary = reply.enqueued
     const bits = []
     if (summary?.id) bits.push('实验 ID ' + summary.id)
     if (summary?.status) bits.push('状态 ' + summary.status)
     setNotice('enqueued · ' + describeDiscoveryCode('enqueued') + (bits.length ? ' · ' + bits.join(' · ') : ' · 后端未返回可展示的入队摘要')
      + '。仅入队，不触发 GPU、生成或自动推进。', 'ok')
    } else if (reply.code === 'enqueue_failed') {
     uncertainEnqueues.add(key)
     reconcileCompare(); renderAll()
     setNotice('enqueue_failed · 受控入队结果未知，已保留预算占用，不自动重试。请核对研究队列与可信状态。', 'error')
    } else {
     if (AUTH_CLEAR_CODES.has(reply.code)) invalidateAuthorization()
     reconcileCompare(); renderAll()
     const extra = reply.code === 'not_approved' ? ' · 后端未把该候选列入当前授权的逐候选批准' : ''
     setNotice('研究入队未完成（' + reply.code + ' · ' + describeDiscoveryCode(reply.code) + '）' + (reply.message ? ' · ' + reply.message : '') + extra + '。未自动重试。',
      reply.code === 'enqueue_failed' ? 'error' : 'warn')
    }
   } catch (error) {
    if (!stillCurrent(epoch, project)) return
    uncertainEnqueues.add(key)
    invalidateAuthorization()
    reconcileCompare(); renderAll()
    setNotice('研究入队请求未完成，结果未知，不自动重试；预算占用以后端记录为准，请核验研究队列与可信状态。' + safeDiscoveryError(error), 'error')
   } finally {
    call.finish()
    if (!destroyed && state.epoch === epoch) {
     busyEnqueues.delete(key)
     renderAll()
    }
   }
  }

  function resetSession(clearProject = false) {
   sessionToken += 1
   state.epoch += 1
   abortControllers()
   refreshPromise = null
   busyDownloads.clear(); busyEnqueues.clear(); uncertainEnqueues.clear()
   compare.clear()
   state.auth = { trusted: false, mode: 'offline', sites: [] }
   state.authLoading = false
   state.listLoaded = false
   state.remoteSearched = false
   state.local = []; state.remote = []; state.installed = []
   state.busySearch = false; state.busyRefresh = false
   if (clearProject) state.project = ''
   nodes.p5Keywords.value = ''
   nodes.p5Architecture.value = ''
   nodes.p5OnlyCompatible.checked = false
   nodes.p5OnlyInstalled.checked = false
   currentNotice = ''
   nodes.p5Notice.textContent = ''
   nodes.p5Notice.dataset.tone = 'info'
   renderAll()
  }

  function open() {
   if (destroyed || opened || nodes.discoveryDialog.open) return Promise.resolve()
   opened = true
   resetSession(true)
   try {
    if (typeof nodes.discoveryDialog.showModal === 'function') {
     if (!nodes.discoveryDialog.open) nodes.discoveryDialog.showModal()
     else nodes.discoveryDialog.open = true
    } else nodes.discoveryDialog.open = true
   } catch { nodes.discoveryDialog.open = true }
   return refresh()
  }

  function close() {
   if (!opened && !nodes.discoveryDialog.open) return
   opened = false
   try {
    if (typeof nodes.discoveryDialog.close === 'function') nodes.discoveryDialog.close()
    else nodes.discoveryDialog.open = false
   } catch { nodes.discoveryDialog.open = false }
   resetSession(false)
  }

  function destroy() {
   if (destroyed) return
   destroyed = true
   opened = false
   if (nodes.discoveryDialog.open) {
    try { nodes.discoveryDialog.close() } catch { nodes.discoveryDialog.open = false }
   }
   resetSession(false)
   nodes.openDiscovery.onclick = null
   nodes.p5Close.onclick = null
   nodes.p5Refresh.onclick = null
   nodes.p5Search.onclick = null
   nodes.p5SearchRemote.onclick = null
   nodes.p5SearchForm.onsubmit = null
   nodes.p5OnlyCompatible.onchange = null
   nodes.p5OnlyInstalled.onchange = null
   nodes.p5Site.onchange = null
   nodes.p5CompareClear.onclick = null
   nodes.discoveryDialog.onclose = null
  }

  nodes.openDiscovery.onclick = () => { void open() }
  nodes.p5Close.onclick = () => close()
  nodes.p5Refresh.onclick = () => { void refresh() }
  nodes.p5Search.onclick = () => { void runSearch(false) }
  nodes.p5SearchForm.onsubmit = event => { event?.preventDefault?.(); void runSearch(false) }
  nodes.p5SearchRemote.onclick = () => { void runSearch(true) }
  nodes.p5OnlyCompatible.onchange = () => { if (!destroyed) { reconcileCompare(); renderLists() } }
  nodes.p5OnlyInstalled.onchange = () => { if (!destroyed) { reconcileCompare(); renderLists() } }
  nodes.p5Site.onchange = () => { if (!destroyed) syncControls() }
  nodes.p5CompareClear.onclick = () => clearCompare()
  nodes.discoveryDialog.onclose = () => {
   if (!opened) return
   opened = false
   if (!destroyed) resetSession(false)
  }
  renderAll()

  const projectNow = () => state.project || (() => { try { return currentProject() } catch { return '' } })()
  return {
   open, close, refresh, destroy,
   opened: () => opened,
   notice: () => currentNotice,
   state: () => ({
    opened, project: projectNow(), auth: authSnapshot(), authLoading: state.authLoading, listLoaded: state.listLoaded,
    local: state.local.map(item => ({ ...item })), remote: state.remote.map(item => ({ ...item })), installed: state.installed.map(item => ({ ...item })),
    remoteSearched: state.remoteSearched,
    compare: [...compare].map(([key, entry]) => ({ key, source: entry.source, candidate: { ...entry.candidate } })),
    busySearch: state.busySearch, busyRefresh: state.busyRefresh,
    busyDownloads: [...busyDownloads.keys()], busyEnqueues: [...busyEnqueues.keys()], uncertainEnqueues: [...uncertainEnqueues],
   }),
  }
}
