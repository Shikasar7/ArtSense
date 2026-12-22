const UNSAFE = /[\x00-\x1f\x7f]/
const URL_IN_TEXT = /\b(?:https?|ftp|file|data|javascript|vbscript):|\bwww\./i
const LOOP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const ACTION_KEYS = new Set(['plan', 'start', 'list', 'detail', 'pause', 'resume', 'cancel'])
const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'failed', 'stopped', 'uncertain'])
const PAUSABLE_STATUSES = new Set(['registered', 'queued', 'running', 'planning', 'iterating', 'active'])
const UNCONFIGURED_CODES = new Set(['not_configured', 'unconfigured', 'plan_unavailable', 'loop_unavailable', 'inspection_unavailable', 'dispatch_unavailable', 'evaluation_unavailable', 'unavailable', 'not_supported'])
const MISSING_CAPABILITY_REASONS = new Set(['plan_unavailable', 'inspection_unavailable', 'dispatch_unavailable', 'evaluation_unavailable', 'vision_missing'])

export const LOOP_STATUS_LABELS = Object.freeze({
 planned: '仅预览', registered: '已登记', queued: '已排队', running: '运行中', planning: '规划中', iterating: '迭代中', active: '进行中',
 paused: '已暂停', completed: '已完成', cancelled: '已取消', failed: '失败', stopped: '已停止', uncertain: '结果待核对',
})

const CODE_TEXT = Object.freeze({
 ok: '请求已完成', planned: '已完成计划预览，尚未采用或登记', plan_only: '仅预览 AI 建议，未登记或派发',
 registered: '已登记创作目标，尚未派发', started: '已登记创作目标，等待可信宿主推进', exists: '任务已登记，未重复创建', queued: '已登记排队',
 listed: '已读取历史记录', detail: '已读取记录详情', paused: '已暂停，后续推进需用户恢复', pause_requested: '已提交暂停请求，等待可信宿主确认',
 resume_requested: '已提交恢复请求，后续仍由可信宿主复核', resumed: '已恢复，后续仍由可信宿主复核', unchanged: '任务状态未变化', cancelled: '已取消，后续不再推进', cancel_requested: '已提交取消请求，等待可信宿主确认',
 invalid_input: '输入无效，请检查目标、项目和预算', invalid_response: '后端响应格式无效，未执行任何自动重试', request_failed: '请求未完成，请检查连接后手动刷新',
 invalid_budget: '预算参数无效，请检查七项上限', not_found: '未找到对应的创作记录，请刷新历史', conflict: '记录状态已变化或任务编号参数不同，请先刷新详情', busy: '当前已有请求正在处理，请稍后刷新',
 in_flight: '可信宿主正在执行该记录，请稍后刷新', not_active: '任务当前不可执行，请刷新详情核对状态', closed: '创作循环已关闭，未执行操作', storage_unavailable: '创作账本暂不可用，请稍后手动刷新',
 unauthorized: '当前调用未获可信宿主授权', not_ready: '生成环境尚未就绪，已暂停',
 not_configured: '当前宿主未配置多轮创作能力，预览与登记已停用', unconfigured: '当前宿主未配置多轮创作能力，预览与登记已停用',
 plan_unavailable: '当前宿主未配置目标规划或 AI 建议能力', plan_failed: '计划步骤失败，已暂停', plan_invalid: '计划结果无效，已停止', no_change: '没有可验证的修改，已停止',
 inspection_unavailable: '当前宿主未配置生成预检能力，已暂停', inspection_failed: '生成预检失败，已暂停', inspection_invalid: '生成预检结果无效，已暂停',
 dispatch_unavailable: '当前宿主未配置派发能力，已暂停', evaluation_unavailable: '当前宿主未配置评价能力，已暂停',
 vision_missing: '当前宿主未配置视觉评审能力，已暂停', vision_unavailable: '视觉评价缺失或不可用，已暂停等待恢复', inspect_rejected: '执行前核验未通过，本轮未派发',
 target_reached: '已达到目标分数，停止继续尝试', no_improvement: '未发现可验证改进，停止并保留最佳轮', budget_exceeded: '预算不足或已达到上限，停止继续尝试',
 max_rounds: '达到最大轮数上限', max_images: '达到最大图片数上限', max_seconds: '达到最大时间上限', max_bytes: '达到最大字节上限', max_cost: '达到最大费用上限', max_failures: '连续失败次数达到上限',
 dispatch_unknown: '派发结果未知，已保守停止且不自动重派，本轮保留预算占用', dispatch_failed: '派发失败，本轮未计入入选最佳',
 evaluation_missing: '评价未返回结果，本轮不计入最佳', evaluation_invalid: '评价结果无效，本轮不计入最佳', evaluation_failed: '评价步骤失败，本轮不计入最佳', evaluation_unknown: '评价过程中断，本轮结果未知，已停止',
 unknown_result: '上轮结果未知，已保守停止且不自动重派', evaluate_failed: '评价未完成，已按规则保守处理',
 not_supported: '当前宿主不支持该多轮操作', unavailable: '当前宿主能力暂不可用，请稍后手动重试',
})

export const LOOP_REASON_LABELS = Object.freeze({
 target_reached: '已达到目标分数', no_improvement: '没有可验证的进一步改进', max_rounds: '达到最大轮数',
 max_images: '达到最大图片数', max_seconds: '达到最大时间', max_bytes: '达到最大字节数', max_cost: '达到费用上限', max_failures: '连续失败次数达到上限',
 budget_exceeded: '预算不足或已达到上限', vision_unavailable: '视觉评价缺失或不可用，等待恢复', evaluate_unavailable: '评价能力不可用，已暂停',
 planned: '仅完成计划预览，尚未登记执行', registered: '已登记，等待可信宿主推进', no_change: '没有可验证的单项修改，已停止', plan_invalid: '计划结果无效，已停止',
 plan_failed: '计划步骤失败，已暂停', plan_unavailable: '未配置：可信宿主未注入计划回调，已暂停，注入后可恢复',
 unauthorized: '当前没有执行授权，已暂停', not_ready: '生成环境尚未就绪，已暂停', vision_missing: '未配置：可信宿主未注入视觉评审能力，已暂停，注入后可恢复',
 inspection_unavailable: '未配置：可信宿主未注入生成预检回调，已暂停，注入后可恢复', inspection_failed: '生成预检失败，已暂停', inspection_invalid: '生成预检结果无效，已暂停',
 dispatch_unavailable: '未配置：可信宿主未注入派发回调，已暂停，注入后可恢复', evaluation_unavailable: '未配置：可信宿主未注入评价回调，已暂停，注入后可恢复',
 dispatch_failed: '样本派发失败，本轮未入选最佳', dispatch_unknown: '派发结果未知，已保守停止且不会重派',
 evaluation_missing: '评价未返回结果，本轮不计入最佳', evaluation_invalid: '评价结果无效，本轮不计入最佳', evaluation_failed: '评价步骤失败，本轮不计入最佳', evaluation_unknown: '评价过程中断，本轮结果未知，已停止',
 plan_exhausted: '没有可验证的单项修改建议', plan_none: '没有可验证的单项修改建议', inspect_rejected: '执行前核验未通过',
 unknown_result: '派发结果未知，保守停止', cancelled: '用户已取消', cancelled_by_user: '用户已取消', cancel_requested: '用户已请求取消', paused: '用户已暂停', pause_requested: '用户已请求暂停',
 completed: '全部计划轮次已完成', failed: '执行失败', stopped: '已停止', manual: '人工停止', no_better_candidate: '没有更优候选',
 invalid_input: '请求参数无效', invalid_budget: '预算参数无效', not_found: '创作任务不存在', conflict: '任务参数冲突', closed: '创作循环已关闭', storage_unavailable: '创作账本暂不可用',
})

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const own = (value, key) => {
 try { return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined } catch { return undefined }
}

/** Single-line, path/URL-free text for any backend or error string rendered by the panel. */
export function safeLoopText(value, max = 400) {
 const limit = Number.isSafeInteger(max) && max > 0 ? max : 400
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

export function safeLoopError(value) {
 const message = typeof value === 'string' ? value : value?.message
 return safeLoopText(message, 400) || '请求未完成，请稍后重试'
}

function cleanCode(value) {
 const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
 return /^[a-z0-9_-]{1,64}$/.test(text) ? text : ''
}

export function describeLoopCode(code) {
 const key = cleanCode(code)
 return Object.hasOwn(CODE_TEXT, key) ? CODE_TEXT[key] : safeLoopText(key, 96) || '未知结果'
}

export function describeLoopStatus(status) {
 const key = cleanCode(status)
 return Object.hasOwn(LOOP_STATUS_LABELS, key) ? LOOP_STATUS_LABELS[key] : safeLoopText(key, 64) || '状态未确认'
}

export function describeLoopReason(reason) {
 const key = cleanCode(reason)
 if (Object.hasOwn(LOOP_REASON_LABELS, key)) return LOOP_REASON_LABELS[key]
 return safeLoopText(reason, 400) || '未记录停止原因'
}

/** Project a bounded JSON-like value into plain text. Nothing is ever inserted as markup. */
export function formatLoopValue(value, max = 1200) {
 const limit = Number.isSafeInteger(max) && max > 0 ? max : 1200
 const seen = new WeakSet()
 const project = (item, depth) => {
  if (item === null || typeof item === 'boolean' || typeof item === 'number') return item
  if (typeof item === 'string') return safeLoopText(item, Math.min(limit, 600))
  if (typeof item !== 'object') return item === undefined ? null : safeLoopText(String(item), 120)
  if (depth >= 4) return '［内容已截断］'
  if (seen.has(item)) return '［循环引用］'
  seen.add(item)
  try {
   if (Array.isArray(item)) return item.slice(0, 24).map(entry => project(entry, depth + 1))
   const out = {}
   for (const key of Object.keys(item).slice(0, 32)) {
    if (/^[A-Za-z0-9_.-]{1,48}$/.test(key)) out[key] = project(item[key], depth + 1)
   }
   return out
  } finally { seen.delete(item) }
 }
 try {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value === 'string') return safeLoopText(value, limit)
  if (typeof value !== 'object') return safeLoopText(String(value), limit)
  return safeLoopText(JSON.stringify(project(value, 0)), limit)
 } catch { return '' }
}

export function normalizeLoopProject(value) {
 if (typeof value !== 'string') throw Error('项目标识必须是文本')
 const text = value.trim()
 if (text.length < 1 || text.length > 96 || UNSAFE.test(text) || /[\\/]/.test(text) || URL_IN_TEXT.test(text) || text.includes('..')) {
  throw Error('项目标识需为 1 至 96 个字符，且不能包含路径、网址或控制字符')
 }
 const normalized = text.normalize('NFC')
 if (normalized.length > 96) throw Error('项目标识过长')
 return normalized
}

export function normalizeLoopId(value) {
 const text = typeof value === 'string' ? value.trim() : ''
 return LOOP_ID.test(text) && !text.includes('..') && !URL_IN_TEXT.test(text) ? text : ''
}

export function normalizeLoopGoal(value) {
 if (typeof value !== 'string') throw Error('创作目标必须是文本')
 const text = value.replace(/\r\n?/g, '\n').trim()
 if (!text) throw Error('请填写一句话创作目标')
 if (text.length > 2000) throw Error('创作目标不能超过 2000 个字符')
 if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw Error('创作目标不能包含危险控制字符')
 return text.normalize('NFC')
}

function parseNumber(raw, label, { integer, min, max }) {
 if (typeof raw === 'string' && (!raw.trim() || !(integer ? /^\d+$/ : /^(?:\d+(?:\.\d+)?|\.\d+)$/).test(raw.trim()))) {
  throw Error(label + '格式无效')
 }
 if (typeof raw !== 'number' && typeof raw !== 'string') throw Error(label + '必须是数字')
 const number = typeof raw === 'number' ? raw : Number(raw.trim())
 if (!Number.isFinite(number)) throw Error(label + '必须是有限数字')
 if (integer && !Number.isSafeInteger(number)) throw Error(label + '必须是安全整数')
 if (number < min || number > max) throw Error(label + '必须在 ' + min + ' 至 ' + max + ' 之间')
 return number
}

/** Strict budget whitelist. Cost defaults to zero micro-units when omitted. */
export function parseLoopBudget(input = {}) {
 if (!isRecord(input)) throw Error('预算必须是对象')
 const maxCostRaw = own(input, 'maxCost')
 return {
  maxImages: parseNumber(own(input, 'maxImages'), '最多图片数', { integer: true, min: 1, max: 1_000_000 }),
  maxRounds: parseNumber(own(input, 'maxRounds'), '最多轮数', { integer: true, min: 1, max: 1_000_000 }),
  maxSeconds: parseNumber(own(input, 'maxSeconds'), '最多秒数', { integer: true, min: 1, max: 1_000_000_000 }),
  maxBytes: parseNumber(own(input, 'maxBytes'), '最多字节数', { integer: true, min: 1, max: Number.MAX_SAFE_INTEGER }),
  maxCost: maxCostRaw === undefined || maxCostRaw === '' || maxCostRaw === null
   ? 0 : parseNumber(maxCostRaw, '费用上限（微单位）', { integer: true, min: 0, max: Number.MAX_SAFE_INTEGER }),
  targetScore: parseNumber(own(input, 'targetScore'), '目标分数', { integer: false, min: 0, max: 100 }),
  maxFailures: parseNumber(own(input, 'maxFailures'), '连续失败上限', { integer: true, min: 1, max: 1_000_000 }),
 }
}

function budgetView(raw) {
 if (!isRecord(raw)) return null
 try { return parseLoopBudget(raw) } catch { return null }
}

function usageView(raw) {
 if (!isRecord(raw)) return null
 const out = {}
 for (const key of ['images', 'rounds', 'seconds', 'bytes', 'cost', 'failures']) {
  const value = own(raw, key)
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
  if (key !== 'seconds' && !Number.isSafeInteger(value)) continue
  out[key] = value
 }
 return Object.keys(out).length ? out : null
}

export function normalizeLoopRound(raw, fallback = null) {
 if (!isRecord(raw)) return null
 const indexRaw = own(raw, 'index')
 const index = Number.isSafeInteger(indexRaw) && indexRaw >= 0 ? indexRaw : fallback
 if (!Number.isSafeInteger(index) || index < 0) return null
 const artifactRaw = own(raw, 'artifactId')
 const parentRaw = own(raw, 'parentId')
 const scoreRaw = own(raw, 'score')
 const passRaw = own(raw, 'hardPass')
 return {
  index,
  artifactId: normalizeLoopId(artifactRaw) || safeLoopText(artifactRaw, 128),
  parentId: parentRaw === null || parentRaw === undefined || parentRaw === '' ? '' : normalizeLoopId(parentRaw) || safeLoopText(parentRaw, 128),
  score: typeof scoreRaw === 'number' && Number.isFinite(scoreRaw) && scoreRaw >= 0 && scoreRaw <= 100 ? scoreRaw : null,
  hardPass: passRaw === true ? true : passRaw === false ? false : null,
  change: formatLoopValue(own(raw, 'change'), 800),
  reason: safeLoopText(own(raw, 'reason'), 600),
 }
}

export function normalizeLoopRecord(raw) {
 if (!isRecord(raw)) return null
 const id = normalizeLoopId(own(raw, 'id'))
 if (!id) return null
 const inputRounds = Array.isArray(own(raw, 'rounds')) ? own(raw, 'rounds') : []
 const rounds = []
 for (let position = 0; position < inputRounds.length && rounds.length < 256; position += 1) {
  const round = normalizeLoopRound(inputRounds[position], position)
  if (round && !rounds.some(item => item.index === round.index)) rounds.push(round)
 }
 let best = normalizeLoopRound(own(raw, 'best'))
 if (best && !rounds.some(item => item.index === best.index)) {
  const same = rounds.find(item => item.index === best.index)
  if (same) best = same
 }
 return {
  id,
  goal: safeLoopText(own(raw, 'goal'), 1200),
  status: cleanCode(own(raw, 'status')),
  reason: safeLoopText(own(raw, 'reason'), 400),
  budget: budgetView(own(raw, 'budget')),
  used: usageView(own(raw, 'used')),
  best,
  rounds,
 }
}

function unwrap(raw) {
 let value = raw
 for (let depth = 0; depth < 2 && isRecord(value); depth += 1) {
  const hasLoopFields = ['ok', 'code', 'id', 'status', 'rounds', 'items', 'best', 'recipe'].some(key => Object.hasOwn(value, key))
  if (hasLoopFields) break
  if (isRecord(value.result)) value = value.result
  else if (isRecord(value.data)) value = value.data
  else break
 }
 return value
}

/** Whitelist projection shared by direct D/A results and result/data API wrappers. */
export function normalizeLoopReply(raw) {
 const value = unwrap(raw)
 if (!isRecord(value)) {
  return { ok: false, code: 'invalid_response', message: desresponse(), id: '', status: '', reason: '', budget: null, used: null, best: null, rounds: [], items: [], recipe: '', change: '' }
 }
 const ok = own(value, 'ok') === true
 const code = cleanCode(own(value, 'code')) || (ok ? 'ok' : 'failed')
 if (!ok) {
  return { ok: false, code, message: safeLoopText(own(value, 'message'), 400), id: '', status: '', reason: '', budget: null, used: null, best: null, rounds: [], items: [], recipe: '', change: '' }
 }
 const inputRounds = Array.isArray(own(value, 'rounds')) ? own(value, 'rounds') : []
 const rounds = []
 for (let position = 0; position < inputRounds.length && rounds.length < 256; position += 1) {
  const round = normalizeLoopRound(inputRounds[position], position)
  if (round && !rounds.some(item => item.index === round.index)) rounds.push(round)
 }
 const rawItems = Array.isArray(own(value, 'items')) ? own(value, 'items') : []
 const items = []
 for (const entry of rawItems.slice(0, 256)) {
  const item = normalizeLoopRecord(entry)
  if (item && !items.some(existing => existing.id === item.id)) items.push(item)
 }
 return {
  ok, code,
  message: safeLoopText(own(value, 'message'), 400),
  id: normalizeLoopId(own(value, 'id')),
  status: cleanCode(own(value, 'status')),
  reason: safeLoopText(own(value, 'reason'), 400),
  budget: budgetView(own(value, 'budget')),
  used: usageView(own(value, 'used')),
  best: normalizeLoopRound(own(value, 'best')),
  rounds,
  items,
  recipe: formatLoopValue(own(value, 'recipe'), 1800),
  change: formatLoopValue(own(value, 'change'), 800),
 }
}

function desresponse() { return '响应格式无效，未执行任何操作' }

export function isLoopUnconfigured(replyOrCode) {
 const code = typeof replyOrCode === 'string' ? cleanCode(replyOrCode) : cleanCode(own(replyOrCode, 'code'))
 if (code === 'vision_unavailable') return false
 if (UNCONFIGURED_CODES.has(code)) return true
 const message = typeof replyOrCode === 'string' ? replyOrCode : String(own(replyOrCode, 'message') || '')
 return /宿主未配置|未配置多轮|未接入多轮|not\s*configured|unconfigured/i.test(message)
}

export function buildLoopRequest(action, values = {}) {
 if (!ACTION_KEYS.has(action)) throw Error('不支持的多轮操作')
 const project = normalizeLoopProject(values.project)
 if (action === 'list') return { action, project }
 if (action === 'detail' || action === 'pause' || action === 'resume' || action === 'cancel') {
  const id = normalizeLoopId(values.id)
  if (!id) throw Error('缺少或无效的创作记录 ID')
  return { action, project, id }
 }
 return { action, project, goal: normalizeLoopGoal(values.goal), budget: parseLoopBudget(values.budget) }
}

export function formatLoopBytes(value) {
 if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '未记录'
 if (value < 1024) return Math.floor(value) + ' B'
 const units = ['KiB', 'MiB', 'GiB', 'TiB']
 let number = value / 1024, unit = 0
 while (number >= 1024 && unit < units.length - 1) { number /= 1024; unit += 1 }
 return number.toFixed(number >= 100 ? 0 : number >= 10 ? 1 : 2) + ' ' + units[unit]
}

export function formatLoopScore(value) {
 if (typeof value !== 'number' || !Number.isFinite(value)) return '未评分'
 return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)))
}

export const LOOP_REQUIRED_IDS = Object.freeze([
 'openIterate', 'iterateDialog', 'p6Close', 'p6Refresh', 'p6Project', 'p6ConfigBanner', 'p6Notice',
 'p6Form', 'p6Goal', 'p6MaxImages', 'p6MaxRounds', 'p6MaxSeconds', 'p6MaxBytes', 'p6MaxCost', 'p6TargetScore', 'p6MaxFailures',
 'p6Plan', 'p6Start', 'p6Preview', 'p6PreviewBody', 'p6HistoryList', 'p6Detail', 'p6DetailSummary',
 'p6Pause', 'p6Resume', 'p6Cancel', 'p6Stop', 'p6Adoption', 'p6RoundPicker', 'p6Compare', 'p6Rounds',
])

const BUDGET_FIELDS = Object.freeze({
 maxImages: 'p6MaxImages', maxRounds: 'p6MaxRounds', maxSeconds: 'p6MaxSeconds', maxBytes: 'p6MaxBytes',
 maxCost: 'p6MaxCost', targetScore: 'p6TargetScore', maxFailures: 'p6MaxFailures',
})

function roundLabel(index) { return '第 ' + (index + 1) + ' 轮' }

function previewSuggestionReason(reply) {
 const key = cleanCode(reply?.reason)
 return ['planned', 'ok', 'plan_only'].includes(key) ? '' : safeLoopText(reply?.reason, 400)
}

export function initLoop(api, { getProject = () => '', endpoint = '/api/iterate' } = {}) {
 if (typeof api !== 'function') throw Error('多轮创作面板缺少请求接口')
 if (typeof document === 'undefined') throw Error('多轮创作面板只能在浏览器中初始化')
 if (typeof endpoint !== 'string' || endpoint !== '/api/iterate') throw Error('多轮创作面板缺少受控请求路由')
 const doc = document
 const nodes = Object.fromEntries(LOOP_REQUIRED_IDS.map(id => [id, doc.getElementById(id)]))
 const missing = LOOP_REQUIRED_IDS.filter(id => !nodes[id])
 if (missing.length) throw Error('多轮创作面板界面不完整：' + missing.join('、'))

 const make = (tag, className = '', text = '') => {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== '') node.textContent = String(text)
  return node
 }
 const clearNode = node => {
  if (typeof node.replaceChildren === 'function') node.replaceChildren()
  else node.textContent = ''
  return node
 }
 const button = (text, className, handler) => {
  const node = make('button', className, text)
  node.type = 'button'
  node.onclick = event => Promise.resolve().then(() => handler(event)).catch(error => {
   if (!destroyed) setNotice(safeLoopError(error), 'error')
  })
  return node
 }
 const appendText = (parent, tag, className, text) => {
  const node = make(tag, className, text)
  parent.append(node)
  return node
 }

 const controllers = new Set()
 const state = {
  project: '', busy: '', unconfigured: false, configMessage: '',
  preview: null, items: [], listLoaded: false, listError: '', detail: null,
  selected: new Set(), intent: null,
 }
 let destroyed = false, opened = false, session = 1, currentNotice = ''

 function setNotice(message = '', tone = 'info') {
  currentNotice = safeLoopText(message, 640)
  nodes.p6Notice.textContent = currentNotice
  nodes.p6Notice.dataset.tone = tone
 }

 function abortControllers() {
  for (const controller of controllers) { try { controller.abort() } catch {} }
  controllers.clear()
 }

 function resetSession() {
  session += 1
  abortControllers()
  state.busy = ''
 }

 function clearProjectState() {
  state.preview = null
  state.items = []
  state.listLoaded = false
  state.listError = ''
  state.detail = null
  state.selected = new Set()
  state.intent = null
 }

 function rawProject() {
  try { return getProject?.() ?? '' } catch { return '' }
 }

 function projectLabel() {
  try { return normalizeLoopProject(rawProject()) } catch { return safeLoopText(rawProject(), 96) || '未设置' }
 }

 function beginProject(project) {
  if (state.project && state.project !== project) {
   clearProjectState()
   setNotice('项目已切换，已清空旧项目的预览与详情。', 'info')
  }
  state.project = project
  nodes.p6Project.textContent = project
 }

 function projectUnchanged(project) {
  try { return normalizeLoopProject(rawProject()) === project } catch { return false }
 }

 function discardIfProjectChanged(project, token) {
  if (destroyed || token !== session) return true
  if (projectUnchanged(project)) return false
  state.project = ''
  clearProjectState()
  state.busy = ''
  setNotice('当前项目已变化，已丢弃旧项目的迟到响应。请刷新。', 'info')
  renderAll()
  return true
 }

 function flagUnconfigured(reply) {
  if (!isLoopUnconfigured(reply)) return false
  state.unconfigured = true
  state.configMessage = reply.message || describeLoopCode(reply.code)
  state.busy = ''
  renderAll()
  return true
 }

 async function send(payload, token) {
  const controller = new AbortController()
  controllers.add(controller)
  try {
   const raw = await api(endpoint, payload, controller.signal)
   if (destroyed || token !== session) return null
   return normalizeLoopReply(raw)
  } catch (error) {
   if (destroyed || token !== session || controller.signal?.aborted) return null
   return normalizeLoopReply({ ok: false, code: 'request_failed', message: safeLoopError(error) })
  } finally { controllers.delete(controller) }
 }

 function replyMessage(reply, fallback = '') {
  return reply.message || safeLoopText(fallback, 400) || describeLoopCode(reply.code)
 }

 function budgetDraft() {
  const raw = Object.fromEntries(Object.entries(BUDGET_FIELDS).map(([key, id]) => [key, nodes[id].value]))
  return buildLoopRequest('start', { project: rawProject(), goal: nodes.p6Goal.value, budget: raw })
 }

 function applyDetail(record, { preserveSelection = false } = {}) {
  if (!record) return
  const changed = state.detail?.id !== record.id
  state.detail = record
  if (!preserveSelection || changed) state.selected = new Set(record.rounds.map(round => round.index))
  else state.selected = new Set([...state.selected].filter(index => record.rounds.some(round => round.index === index)))
  if (state.intent && (state.intent.id !== record.id || !record.rounds.some(round => round.index === state.intent.index))) state.intent = null
 }

 function renderConfigBanner() {
  const missingDetail = state.detail?.status === 'paused' && MISSING_CAPABILITY_REASONS.has(cleanCode(state.detail.reason))
  const blocked = state.unconfigured || missingDetail
  nodes.p6ConfigBanner.dataset.tone = blocked ? 'blocked' : 'info'
  nodes.p6ConfigBanner.textContent = state.unconfigured
   ? '未配置：' + (state.configMessage || '当前宿主未接入多轮创作所需能力') + ' 可继续查看已有历史；预览与启动登记已停用。'
   : missingDetail
    ? describeLoopReason(state.detail.reason) + ' 可继续查看已有历史；需由可信宿主注入相应能力后恢复，本面板不能注入回调。'
    : '多轮创作由可信宿主推进。本面板只做预览、登记与控制，不执行 tick、不调用模型、不伪造出图。未接入可信宿主时，预览或登记会得到明确提示。'
 }

 function metricEntries(detail) {
  const { budget, used, rounds, best } = detail
  if (!budget && !used) return []
  const usedOf = key => used && typeof used[key] === 'number' ? used[key] : null
  const entries = []
  entries.push(['图片', (usedOf('images') ?? 0) + ' / ' + (budget ? budget.maxImages : '未提供') + ' 张'])
  entries.push(['轮次', (usedOf('rounds') ?? rounds.length) + ' / ' + (budget ? budget.maxRounds : '未提供') + ' 轮'])
  entries.push(['时间', (usedOf('seconds') ?? 0) + ' / ' + (budget ? budget.maxSeconds : '未提供') + ' 秒'])
  entries.push(['字节', formatLoopBytes(usedOf('bytes') ?? 0) + ' / ' + (budget ? formatLoopBytes(budget.maxBytes) : '未提供')])
  entries.push(['费用', (usedOf('cost') ?? 0) + ' / ' + (budget ? budget.maxCost : '未提供') + ' 微单位'])
  const failures = usedOf('failures')
  entries.push(['连续失败', (failures !== null ? String(failures) : rounds.length ? '后端未提供' : '0') + ' / ' + (budget ? budget.maxFailures : '未提供')])
  if (budget) entries.push(['目标分数', formatLoopScore(budget.targetScore) + ' · 最佳 ' + formatLoopScore(best?.score)])
  return entries
 }

 function renderPreview() {
  const container = clearNode(nodes.p6PreviewBody)
  nodes.p6Preview.hidden = !state.preview
  if (!state.preview) return
  const reply = state.preview
  const suggestionReason = previewSuggestionReason(reply)
  appendText(container, 'p', 'p6SuggestionTag', 'AI 建议 · 仅预览，尚未采用')
  if (reply.recipe) {
   appendText(container, 'strong', '', '建议配方')
   container.append(make('pre', 'p6Recipe', reply.recipe))
  } else if (!reply.change && !suggestionReason) {
   appendText(container, 'p', 'p6Muted', '后端未返回可展示的 AI 单项修改建议。本次预览只确认目标与预算，未登记、未派发，也不代表任务已判定无可验证修改。')
  }
  const grid = make('dl', 'p6PreviewMeta')
  if (reply.change) { appendText(grid, 'dt', '', '拟修改'); appendText(grid, 'dd', '', reply.change) }
  if (suggestionReason) { appendText(grid, 'dt', '', '修改依据'); appendText(grid, 'dd', '', suggestionReason) }
  if (reply.budget) { appendText(grid, 'dt', '', '预算确认'); appendText(grid, 'dd', '', '图片 ' + reply.budget.maxImages + ' · 轮数 ' + reply.budget.maxRounds + ' · 秒数 ' + reply.budget.maxSeconds + ' · 字节 ' + formatLoopBytes(reply.budget.maxBytes) + ' · 费用 ' + reply.budget.maxCost + ' 微单位 · 目标分 ' + formatLoopScore(reply.budget.targetScore) + ' · 连续失败 ' + reply.budget.maxFailures) }
  if (grid.children?.length) container.append(grid)
  appendText(container, 'p', 'p6Hint', '预览只表达 AI 建议。采用由用户独立决定；登记也只是保存目标与预算，不会自动应用建议、派发、使用 GPU 或伪造出图。')
 }

 function renderHistory() {
  const list = clearNode(nodes.p6HistoryList)
  if (state.busy === 'list' && !state.listLoaded) { appendText(list, 'p', 'p6Empty', '正在读取当前项目的历史记录…'); return }
  if (state.listError && !state.items.length) { appendText(list, 'p', 'p6Empty p6ErrorText', state.listError); return }
  if (!state.items.length) { appendText(list, 'p', 'p6Empty', '当前项目暂无多轮创作记录。登记后只保存目标与预算，等待可信宿主推进。'); return }
  for (const item of state.items) {
   const card = button('', 'p6HistoryItem', () => selectItem(item.id))
   card.disabled = Boolean(state.busy)
   if (state.detail?.id === item.id) card.className += ' on'
   card.setAttribute('aria-pressed', state.detail?.id === item.id ? 'true' : 'false')
   const head = make('span', 'p6HistoryHead')
   appendText(head, 'strong', '', '记录 ' + item.id)
   appendText(head, 'span', 'p6Badge', describeLoopStatus(item.status))
   card.append(head)
   appendText(card, 'span', 'p6HistoryGoal', item.goal || '目标未提供')
   const meta = make('span', 'p6HistoryMeta')
   appendText(meta, 'span', '', '轮次 ' + item.rounds.length)
   appendText(meta, 'span', '', '最佳 ' + formatLoopScore(item.best?.score))
   if (item.reason) appendText(meta, 'span', '', describeLoopReason(item.reason))
   card.append(meta)
   list.append(card)
  }
 }

 function markAdopt(id, index) {
  if (destroyed || !state.detail || state.detail.id !== id) return
  if (!state.detail.rounds.some(round => round.index === index)) return
  state.intent = { id, index }
  renderDetail()
 }

 function rollbackRecommended(detail) {
  const best = detail.best
  const rounds = detail.rounds
  const latest = rounds.length ? rounds[rounds.length - 1] : null
  if (!best || !latest || latest.index === best.index || latest.index < best.index) return null
  const hardRegression = best.hardPass === true && latest.hardPass !== true
  const scoreRegression = typeof best.score === 'number' && typeof latest.score === 'number' && best.score >= latest.score
  const missingEvidence = best.hardPass === true && latest.hardPass === null && (typeof latest.score !== 'number' || typeof best.score !== 'number' || best.score >= latest.score)
  return hardRegression || scoreRegression || missingEvidence ? { best, latest } : null
 }

 function renderAdoption(detail) {
  const box = clearNode(nodes.p6Adoption)
  appendText(box, 'h4', '', '最佳建议、回退与用户采用')
  appendText(box, 'p', 'p6Tag', '系统建议（只读评估）')
  if (detail.best) appendText(box, 'p', '', '当前最佳：' + roundLabel(detail.best.index) + '，评分 ' + formatLoopScore(detail.best.score) + '，硬性条件' + (detail.best.hardPass === true ? '通过' : detail.best.hardPass === false ? '未通过（不能入选）' : '未记录') + '。')
  else appendText(box, 'p', 'p6Muted', '尚无满足条件的入选最佳轮。')
  const rollback = rollbackRecommended(detail)
  if (rollback) appendText(box, 'p', 'p6Warn', '回退建议：最新' + roundLabel(rollback.latest.index) + '未优于最佳' + roundLabel(rollback.best.index) + '，可回退采用' + roundLabel(rollback.best.index) + '配置。后续轮次作为新证据继续保留。')
  appendText(box, 'p', 'p6Tag', '用户采用意向（仅本面板标记）')
  const chosen = state.intent?.id === detail.id ? detail.rounds.find(round => round.index === state.intent.index) : null
  if (chosen) appendText(box, 'p', 'p6Chosen', (rollback && rollback.best.index === chosen.index ? '用户已标记回退至' : '用户已标记采用') + roundLabel(chosen.index) + '。')
  else appendText(box, 'p', 'p6Muted', '尚未选择。AI 建议与系统最佳不会自动成为用户采用意向。')
  if (detail.best) {
   const label = rollback && rollback.best.index === detail.best.index ? '回退并采用' + roundLabel(detail.best.index) + '（仅标记）' : '采用最佳' + roundLabel(detail.best.index) + '（仅标记）'
   const adopt = button(label, 'p6Small', () => markAdopt(detail.id, detail.best.index))
   adopt.disabled = state.intent?.id === detail.id && state.intent.index === detail.best.index
   box.append(adopt)
  }
  appendText(box, 'p', 'p6Hint', '采用与回退在此仅记录用户意向，不写回创作参数、不更改后端最佳、不删除新证据，也不触发提交、GPU 或出图。')
 }

 function comparisonColumns(detail) {
  const columns = []
  if (detail.best) columns.push(detail.best)
  for (const round of detail.rounds) {
   if (state.selected.has(round.index) && !columns.some(item => item.index === round.index)) columns.push(round)
  }
  return columns
 }

 function renderComparison(detail) {
  const box = clearNode(nodes.p6Compare)
  if (!detail.rounds.length && !detail.best) { appendText(box, 'p', 'p6Empty', '尚无轮次证据可供批量对比。'); return }
  const columns = comparisonColumns(detail)
  if (!columns.length) { appendText(box, 'p', 'p6Empty', '请在轮次选择中至少勾选一轮，最佳轮会固定保留。'); return }
  const scroll = make('div', 'p6CompareScroll')
  scroll.setAttribute('tabindex', '0')
  scroll.setAttribute('aria-label', '最佳与各轮批量对比，可横向滚动')
  const table = make('table', 'p6CompareTable')
  appendText(table, 'caption', '', '最佳与所选轮次批量对比')
  const head = make('thead'), headRow = make('tr')
  appendText(headRow, 'th', '', '维度').setAttribute('scope', 'col')
  for (const round of columns) {
   const cell = appendText(headRow, 'th', detail.best?.index === round.index ? 'best' : '', roundLabel(round.index) + (detail.best?.index === round.index ? ' · 最佳' : ''))
   cell.setAttribute('scope', 'col')
  }
  head.append(headRow); table.append(head)
  const body = make('tbody')
  const rows = [
   ['评分', round => formatLoopScore(round.score)],
   ['硬性条件', round => round.hardPass === true ? '通过' : round.hardPass === false ? '未通过' : '未记录'],
   ['父证据 ID', round => round.parentId || '无（起始轮）'],
   ['修改依据', round => round.change || '未提供'],
   ['轮次原因', round => round.reason || '未提供'],
   ['作品证据 ID', round => round.artifactId || '未记录'],
  ]
  for (const [label, value] of rows) {
   const row = make('tr')
   appendText(row, 'th', '', label).setAttribute('scope', 'row')
   for (const round of columns) appendText(row, 'td', detail.best?.index === round.index ? 'best' : '', value(round))
   body.append(row)
  }
  table.append(body); scroll.append(table); box.append(scroll)
 }

 function renderRounds(detail) {
  const box = clearNode(nodes.p6Rounds)
  if (!detail.rounds.length) { appendText(box, 'p', 'p6Empty', '尚无轮次。可信宿主每次 tick 至多产生一个样本；本面板不能推进或生成。'); return }
  for (const round of detail.rounds) {
   const card = make('article', 'p6Round' + (detail.best?.index === round.index ? ' p6Best' : ''))
   card.dataset.round = String(round.index)
   const head = make('div', 'p6RoundHead')
   appendText(head, 'strong', '', roundLabel(round.index))
   if (detail.best?.index === round.index) appendText(head, 'span', 'p6Badge best', '最佳')
   appendText(head, 'span', 'p6Badge', '评分 ' + formatLoopScore(round.score))
   appendText(head, 'span', 'p6Badge ' + (round.hardPass === true ? 'ok' : round.hardPass === false ? 'bad' : ''), round.hardPass === true ? '硬性通过' : round.hardPass === false ? '硬性未通过' : '硬性条件未记录')
   card.append(head)
   const dl = make('dl', 'p6RoundMeta')
   appendText(dl, 'dt', '', '父证据 ID'); appendText(dl, 'dd', '', round.parentId || '无（起始轮）')
   appendText(dl, 'dt', '', '修改依据'); appendText(dl, 'dd', '', round.change || '未提供')
   appendText(dl, 'dt', '', '轮次原因'); appendText(dl, 'dd', '', round.reason || '未提供')
   appendText(dl, 'dt', '', '作品证据 ID'); appendText(dl, 'dd', '', round.artifactId || '未记录')
   card.append(dl)
   const chosen = state.intent?.id === detail.id && state.intent.index === round.index
   const adopt = button(chosen ? '已标记采用此轮' : '标记采用' + roundLabel(round.index) + '（仅标记）', 'p6Small', () => markAdopt(detail.id, round.index))
   adopt.disabled = chosen
   card.append(adopt)
   box.append(card)
  }
 }

 function renderDetail() {
  const detail = state.detail
  nodes.p6Detail.hidden = !detail
  const summary = clearNode(nodes.p6DetailSummary)
  clearNode(nodes.p6RoundPicker); clearNode(nodes.p6Compare); clearNode(nodes.p6Rounds); clearNode(nodes.p6Adoption); clearNode(nodes.p6Stop)
  if (!detail) return
  const top = make('div', 'p6DetailTop')
  appendText(top, 'h3', '', '记录详情')
  appendText(top, 'span', 'p6Badge', describeLoopStatus(detail.status))
  appendText(top, 'code', 'p6Code', detail.id)
  summary.append(top)
  appendText(summary, 'p', 'p6DetailGoal', '创作目标：' + (detail.goal || '后端未返回目标文本'))
  const metrics = metricEntries(detail)
  if (metrics.length) {
   const dl = make('dl', 'p6Metrics')
   for (const [label, value] of metrics) { appendText(dl, 'dt', '', label); appendText(dl, 'dd', '', value) }
   summary.append(dl)
  } else appendText(summary, 'p', 'p6Muted', '预算与用量尚未返回，可稍后刷新详情。')
  appendText(nodes.p6Stop, 'strong', '', '停止 / 暂停原因')
  appendText(nodes.p6Stop, 'p', detail.reason ? 'p6StopReason' : 'p6Muted', detail.reason ? describeLoopReason(detail.reason) : '尚未记录停止或暂停原因。')
  renderAdoption(detail)
  const picker = nodes.p6RoundPicker
  if (detail.rounds.length) {
   appendText(picker, 'span', 'p6PickerLabel', '对比选择')
   for (const round of detail.rounds) {
    const label = make('label', 'p6RoundChoice')
    const input = make('input')
    input.type = 'checkbox'; input.checked = state.selected.has(round.index)
    input.setAttribute('aria-label', '对比' + roundLabel(round.index))
    input.onchange = () => { if (input.checked) state.selected.add(round.index); else state.selected.delete(round.index); renderComparison(detail) }
    label.append(input, roundLabel(round.index))
    picker.append(label)
   }
  }
  renderComparison(detail)
  renderRounds(detail)
 }

 function syncControls() {
  const locked = Boolean(state.busy) || destroyed
  nodes.p6Goal.disabled = locked
  for (const id of Object.values(BUDGET_FIELDS)) nodes[id].disabled = locked
  nodes.p6Refresh.disabled = locked
  nodes.p6Plan.disabled = locked || state.unconfigured
  nodes.p6Start.disabled = locked || state.unconfigured
  const status = state.detail?.status || ''
  nodes.p6Pause.disabled = locked || !state.detail || !PAUSABLE_STATUSES.has(status)
  nodes.p6Resume.disabled = locked || !state.detail || status !== 'paused'
  nodes.p6Cancel.disabled = locked || !state.detail || TERMINAL_STATUSES.has(status)
 }

 function renderAll() {
  if (destroyed) return
  nodes.p6Project.textContent = projectLabel()
  renderConfigBanner(); renderPreview(); renderHistory(); renderDetail(); syncControls()
 }

 async function refresh(manual = false) {
  if (state.busy || destroyed) return
  let request
  try { request = buildLoopRequest('list', { project: rawProject() }); beginProject(request.project) } catch (error) { setNotice(safeLoopError(error), 'error'); return }
  const token = session
  state.busy = 'list'; state.listError = ''; renderAll()
  const reply = await send(request, token)
  if (!reply || discardIfProjectChanged(request.project, token)) return
  if (reply.ok) {
   state.items = reply.items
   state.listLoaded = true; state.listError = ''
   if (manual) setNotice(reply.message || '历史已刷新。', 'ok')
  } else {
   state.listError = replyMessage(reply)
   if (!flagUnconfigured(reply)) setNotice(state.listError, 'error')
  }
  state.busy = ''
  renderAll()
 }

 async function plan() {
  if (state.busy || destroyed || state.unconfigured) return
  let request
  try { request = budgetDraft() } catch (error) { setNotice(safeLoopError(error), 'error'); return }
  beginProject(request.project)
  const token = session
  state.busy = 'plan'; state.preview = null; renderAll()
  const reply = await send({ action: 'plan', project: request.project, goal: request.goal, budget: request.budget }, token)
  if (!reply || discardIfProjectChanged(request.project, token)) return
  state.busy = ''
  if (reply.ok) {
   state.unconfigured = false; state.configMessage = ''; state.preview = reply
   const hasSuggestion = Boolean(reply.recipe || reply.change || previewSuggestionReason(reply))
   setNotice(reply.message || (hasSuggestion ? '预览已返回 AI 修改建议；尚未采用，也未登记。' : '预览完成；后端未返回修改建议内容，未登记或派发。'), 'ok')
  } else {
   state.preview = null
   if (!flagUnconfigured(reply)) setNotice(replyMessage(reply), 'error')
  }
  renderAll()
 }

 async function start() {
  if (state.busy || destroyed || state.unconfigured) return
  let request
  try { request = budgetDraft(); request.action = 'start' } catch (error) { setNotice(safeLoopError(error), 'error'); return }
  beginProject(request.project)
  const token = session
  state.busy = 'start'; renderAll()
  const reply = await send(request, token)
  if (!reply || discardIfProjectChanged(request.project, token)) return
  if (!reply.ok) {
   state.busy = ''
   if (!flagUnconfigured(reply)) setNotice(replyMessage(reply), 'error')
   renderAll(); return
  }
  state.unconfigured = false; state.configMessage = ''
  if (!reply.id) { state.busy = ''; setNotice('登记回执缺少有效记录 ID，未自动重试；请手动刷新历史核对。', 'error'); renderAll(); return }
  const initial = normalizeLoopRecord(reply)
  if (initial) applyDetail(initial)
  setNotice('已登记创作记录 ' + reply.id + '（' + describeLoopStatus(reply.status || 'registered') + '）。仅登记，未派发任务、GPU 或出图；等待可信宿主推进。', 'ok')
  const listed = await send({ action: 'list', project: request.project }, token)
  if (!listed || destroyed || token !== session) return
  if (!projectUnchanged(request.project)) { discardIfProjectChanged(request.project, token); return }
  if (listed.ok) { state.items = listed.items; state.listLoaded = true; state.listError = '' }
  const detailed = await send({ action: 'detail', project: request.project, id: reply.id }, token)
  if (!detailed || destroyed || token !== session) return
  if (!projectUnchanged(request.project)) { discardIfProjectChanged(request.project, token); return }
  if (detailed.ok) {
   const record = normalizeLoopRecord({ ...detailed, id: detailed.id || reply.id })
   if (record) applyDetail(record)
  }
  state.busy = ''
  renderAll()
 }

 async function selectItem(rawId) {
  if (state.busy || destroyed) return
  let request
  try { request = buildLoopRequest('detail', { project: rawProject(), id: rawId }); beginProject(request.project) } catch (error) { setNotice(safeLoopError(error), 'error'); return }
  const token = session
  state.busy = 'detail'; renderAll()
  const reply = await send(request, token)
  if (!reply || discardIfProjectChanged(request.project, token)) return
  state.busy = ''
  if (reply.ok) {
   const record = normalizeLoopRecord({ ...reply, id: reply.id || request.id })
   if (!record) setNotice('详情回执缺少有效记录 ID，未自动重试；请刷新历史。', 'error')
   else { applyDetail(record); setNotice(reply.message || '已读取第 ' + record.id + ' 条记录详情。', 'ok') }
  } else if (!flagUnconfigured(reply)) setNotice(replyMessage(reply), 'error')
  renderAll()
 }

 const CONTROL_STATUS = Object.freeze({ paused: 'paused', resumed: 'running', running: 'running', cancelled: 'cancelled', completed: 'completed', pause_requested: '', paused_requested: '', resume_requested: '', cancel_requested: '' })

 async function control(action) {
  if (state.busy || destroyed || !['pause', 'resume', 'cancel'].includes(action)) return
  if (!state.detail) { setNotice('请先从历史中选择一条创作记录。', 'error'); return }
  let request
  try { request = buildLoopRequest(action, { project: rawProject(), id: state.detail.id }) } catch (error) { setNotice(safeLoopError(error), 'error'); return }
  if (state.project && state.project !== request.project) { setNotice('当前项目已变化，请刷新历史后再操作。', 'error'); return }
  const token = session, id = request.id
  state.busy = action; renderAll()
  const reply = await send(request, token)
  if (!reply || discardIfProjectChanged(request.project, token)) return
  if (!reply.ok) { state.busy = ''; if (!flagUnconfigured(reply)) setNotice(replyMessage(reply), 'error'); renderAll(); return }
  setNotice(replyMessage(reply) || describeLoopCode(reply.code), 'ok')
  if (state.detail?.id === id) {
   const merged = { ...state.detail }
   const nextStatus = reply.status || CONTROL_STATUS[reply.code] || ''
   if (nextStatus) merged.status = nextStatus
   if (reply.status || reply.reason) merged.reason = reply.reason
   if (reply.budget) merged.budget = reply.budget
   if (reply.used) merged.used = reply.used
   if (reply.best) merged.best = reply.best
   if (reply.rounds.length) merged.rounds = reply.rounds
   const record = normalizeLoopRecord(merged)
   if (record) applyDetail(record, { preserveSelection: true })
  }
  renderAll()
  const listed = await send({ action: 'list', project: request.project }, token)
  if (!listed || destroyed || token !== session) return
  if (!projectUnchanged(request.project)) { discardIfProjectChanged(request.project, token); return }
  if (listed.ok) { state.items = listed.items; state.listLoaded = true; state.listError = '' }
  const detailed = await send({ action: 'detail', project: request.project, id }, token)
  if (!detailed || destroyed || token !== session) return
  if (!projectUnchanged(request.project)) { discardIfProjectChanged(request.project, token); return }
  if (detailed.ok) {
   const record = normalizeLoopRecord({ ...detailed, id: detailed.id || id })
   if (record) applyDetail(record)
  }
  state.busy = ''
  renderAll()
 }

 function open() {
  if (destroyed || opened || nodes.iterateDialog.open) return Promise.resolve()
  opened = true
  resetSession()
  try {
   if (typeof nodes.iterateDialog.showModal === 'function') nodes.iterateDialog.showModal()
   else nodes.iterateDialog.open = true
  } catch { nodes.iterateDialog.open = true }
  state.project = ''
  clearProjectState(); setNotice('', 'info'); renderAll()
  return refresh(false)
 }

 function close() {
  if (!opened && !nodes.iterateDialog.open) return
  opened = false
  try {
   if (typeof nodes.iterateDialog.close === 'function') nodes.iterateDialog.close()
   else nodes.iterateDialog.open = false
  } catch { nodes.iterateDialog.open = false }
  resetSession(); renderAll()
 }

 function destroy() {
  if (destroyed) return
  destroyed = true; opened = false
  if (nodes.iterateDialog.open) { try { nodes.iterateDialog.close() } catch { nodes.iterateDialog.open = false } }
  resetSession()
  for (const node of Object.values(nodes)) if (node) { node.onclick = null; node.onchange = null }
  nodes.p6Form.onsubmit = null
  nodes.iterateDialog.onclose = null
  for (const id of ['p6PreviewBody', 'p6HistoryList', 'p6DetailSummary', 'p6Stop', 'p6Adoption', 'p6RoundPicker', 'p6Compare', 'p6Rounds']) clearNode(nodes[id])
 }

 const safely = action => () => Promise.resolve().then(action).catch(error => { if (!destroyed) setNotice(safeLoopError(error), 'error') })
 nodes.openIterate.onclick = safely(open)
 nodes.p6Close.onclick = () => close()
 nodes.p6Refresh.onclick = safely(() => refresh(true))
 nodes.p6Plan.onclick = safely(plan)
 nodes.p6Start.onclick = safely(start)
 nodes.p6Pause.onclick = safely(() => control('pause'))
 nodes.p6Resume.onclick = safely(() => control('resume'))
 nodes.p6Cancel.onclick = safely(() => control('cancel'))
 nodes.p6Form.onsubmit = event => { event?.preventDefault?.() }
 nodes.iterateDialog.onclose = () => { if (!opened) return; opened = false; resetSession(); if (!destroyed) renderAll() }
 nodes.p6MaxCost.value = nodes.p6MaxCost.value || '0'
 renderAll()

 return {
  open, close, destroy,
  refresh: () => refresh(true),
  plan, start, selectItem, pause: () => control('pause'), resume: () => control('resume'), cancel: () => control('cancel'),
  opened: () => opened,
  notice: () => currentNotice,
  state: () => ({
   opened, project: state.project, busy: state.busy, unconfigured: state.unconfigured,
   preview: state.preview ? { ...state.preview } : null, items: state.items.map(item => ({ ...item })),
   listLoaded: state.listLoaded, detail: state.detail ? { ...state.detail, rounds: state.detail.rounds.map(round => ({ ...round })) } : null,
   selected: [...state.selected], intent: state.intent ? { ...state.intent } : null,
  }),
 }
}
