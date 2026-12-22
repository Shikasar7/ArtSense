export const LAB_STATUS_LABELS = Object.freeze({
 awaiting_approval: '等待确认',
 approved: '已确认',
 pending: '待执行',
 queued: '已排队',
 checking: '检查中',
 dispatching: '派发中',
 running: '执行中',
 paused: '已暂停',
 completed: '已完成',
 skipped: '已跳过',
 stopped: '已停止',
 cancelled: '已取消',
 failed: '执行失败',
 uncertain: '结果待核对',
 unknown: '状态未确认',
})

export const LAB_MODE_LABELS = Object.freeze({
 iterate: '多轮创作',
 research: '对照实验',
 discover: '候选发现',
 review: '在线评价',
})

export const LAB_REASON_LABELS = Object.freeze({
 awaiting_approval: '草案尚未确认，未调用任何执行接口',
 approved: '预算已确认，等待下一步推进',
 running: '正在执行已批准步骤',
 resumed: '已恢复，等待继续推进',
 pause_requested: '已请求暂停',
 cancel_requested: '已由用户取消',
 online_queue_not_retractable: '后续不再检查，但已排队的在线评价请求无法撤回',
 review_pending: '净化 PNG 已进入在线评价队列，等待回执',
 review_not_authorized: '在线视觉评审未经用户明确授权，已拒绝派发',
 review_sanitize_failed: '待评价成片未通过 PNG 净化，未派发',
 review_receipt_invalid: '在线视觉评审回执无效或无法核验，不会自动重派',
 review_state_invalid: '在线评价记录状态无效，已保守停止且不会重派',
 no_artifact: '没有可用于在线评价的成片',
 completed: '所有已批准步骤已结束',
 target_reached: '已达到目标分数',
 no_improvement: '没有可验证提升，已停止并保留此前最佳',
 max_images: '达到最多图片数上限',
 max_rounds: '达到最多轮次上限',
 max_seconds: '达到最多秒数上限',
 max_bytes: '达到最多字节数上限',
 max_cost: '达到费用上限',
 max_failures: '连续失败次数达到上限',
 unauthorized: '当前未获执行授权，已暂停',
 not_ready: '执行环境未就绪，已暂停',
 vision_missing: '视觉评价能力缺失，已暂停',
 budget_exceeded: '估算超出已批准预算，已停止',
 dispatch_unknown: '派发结果未知，已保守停止且不会自动重派',
 evaluation_unknown: '评价过程中断，已停止且不会自动重试',
 local_results: '本地检索已完成，未访问远程站点',
 searched: '已授权站点检索已完成，未自动下载',
 offline: '当前为离线或未授权，未访问远程站点',
})

export function safeLabText(value, max = 400) {
 const limit = Number.isSafeInteger(max) && max > 0 ? max : 400
 let text = String(value ?? '')
 text = text.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
 text = text.replace(/\b(?:https?|ftp|file|data|javascript|vbscript):(?:\/\/)?[^\s"'<>]+/gi, '［链接已隐藏］')
 text = text.replace(/\bwww\.[^\s"'<>]+/gi, '［链接已隐藏］')
 text = text.replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s"'<>|，。；;：:]*/g, '［路径已隐藏］')
 text = text.replace(/(^|[^A-Za-z0-9_.-])\/(?:[^\s"'<>/]+\/)+[^\s"'<>|，。；;：:]*/g, '$1［路径已隐藏］')
 text = text.replace(/\b(?:bearer|authorization)\b\s*[:=]?\s*(?:bearer\s+)?[^\s,;]+/gi, '［凭据已隐藏］')
 text = text.replace(/\b(?:token|secret|password|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '［凭据已隐藏］')
 text = text.replace(/\s+/g, ' ').trim()
 if (text.length > limit) text = text.slice(0, Math.max(0, limit - 1)) + '…'
 return text
}

export function describeLabStatus(value) {
 const key = typeof value === 'string' ? value.trim().toLowerCase() : ''
 return Object.hasOwn(LAB_STATUS_LABELS, key) ? LAB_STATUS_LABELS[key] : safeLabText(key, 60) || '状态未确认'
}

export function describeLabReason(value) {
 const key = typeof value === 'string' ? value.trim().toLowerCase() : ''
 if (Object.hasOwn(LAB_REASON_LABELS, key)) return LAB_REASON_LABELS[key]
 return safeLabText(key, 300) || '未记录原因'
}

export function formatLabBudget(budget) {
 if (!budget || typeof budget !== 'object') return '预算未提供'
 return [
  `图片 ${budget.maxImages}`,
  `轮次 ${budget.maxRounds}`,
  `时间 ${budget.maxSeconds} 秒`,
  `字节 ${budget.maxBytes}`,
  `费用上限 ${budget.maxCost} 微单位`,
  `目标分 ${budget.targetScore}`,
  `连续失败 ${budget.maxFailures}`,
 ].join(' · ')
}

function isRecord(value) {
 return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function list(value) {
 return Array.isArray(value) ? value : []
}

function clear(node) {
 if (!node) return
 if (typeof node.replaceChildren === 'function') node.replaceChildren()
 else if (Array.isArray(node.children)) node.children.length = 0
  else node.textContent = ''
}

export function init({api, button, catalog, submit, references} = {}) {
 if (typeof api !== 'function') throw TypeError('实验室面板需要 api 函数')
 if (typeof document === 'undefined' || !document.createElement) throw TypeError('实验室面板需要浏览器 DOM')
 if (document.head && typeof document.head.append === 'function' && typeof document.querySelector === 'function'
  && !document.querySelector('link[href="v2-lab.css"],link[href$="/v2-lab.css"]')) {
  const style = document.createElement('link')
  style.rel = 'stylesheet'
  style.href = 'v2-lab.css'
  document.head.append(style)
 }
 let destroyed = false
 let current = null
 let history = []
 let planBusy = false
 let planGeneration = 0

 function element(tag, className = '', text = '') {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
 }

 function buttonElement(label, className, handler) {
  const node = element('button', className, label)
  node.type = 'button'
  if (typeof handler === 'function') node.onclick = handler
  return node
 }

 function add(parent, ...children) {
  for (const child of children) if (child) parent.append(child)
  return parent
 }

 function section(title, className = '') {
  const node = element('section', 'v2lab-section ' + className)
  const heading = element('h3', 'v2lab-section-title', title)
  add(node, heading)
  return node
 }

 function field(label, control, hint = '') {
  const node = element('label', 'v2lab-field')
  add(node, element('span', 'v2lab-label', label), control)
  if (hint) add(node, element('small', 'v2lab-hint', hint))
  return node
 }

 function option(value, label) {
  const node = element('option', '', label)
  node.value = value
  return node
 }

 const dialog = element('dialog', 'v2lab-dialog')
 dialog.setAttribute('aria-labelledby', 'v2lab-title')

 const header = element('header', 'v2lab-header')
 const headingWrap = element('div', 'v2lab-heading')
 const title = element('h2', 'v2lab-title', 'AI 实验室')
 title.id = 'v2lab-title'
 add(
  headingWrap,
  title,
  element('p', 'v2lab-subtitle', '用一句话描述目标，先核对计划与预算，再显式确认执行。'),
 )
 const closeButton = buttonElement('关闭 ×', 'v2lab-close', () => close())
 add(header, headingWrap, closeButton)

 const advanced = element('div', 'v2lab-advanced')
 const advancedResearch = buttonElement('高级：研究室', 'v2lab-small', () => openExisting('openResearch'))
 const advancedDiscovery = buttonElement('高级：发现 LoRA', 'v2lab-small', () => openExisting('openDiscovery'))
 const advancedIterate = buttonElement('高级：多轮创作', 'v2lab-small', () => openExisting('openIterate'))
 add(advanced, element('span', 'v2lab-advanced-label', '保留高级入口'), advancedResearch, advancedDiscovery, advancedIterate)

 const form = element('form', 'v2lab-form')
 form.autocomplete = 'off'
 const projectInput = element('input', 'v2lab-input')
 projectInput.type = 'text'
 projectInput.maxLength = 96
 projectInput.placeholder = '例如 studio'
 projectInput.spellcheck = false
 const initialProjects = list(catalog?.projects).filter(item => typeof item === 'string' && item)
 projectInput.value = initialProjects[0] || 'studio'
 const projectList = element('datalist')
 projectList.id = 'v2lab-projects'
 for (const project of initialProjects.slice(0, 40)) {
  const item = element('option')
  item.value = project
  projectList.append(item)
 }
 projectInput.setAttribute('list', 'v2lab-projects')

 const promptInput = element('textarea', 'v2lab-textarea')
 promptInput.rows = 4
 promptInput.maxLength = 8000
 promptInput.placeholder = '例如：用两轮对照找出更干净的材质细节方案，最多两张图，固定种子，先不要联网。'

 const modeSelect = element('select', 'v2lab-select')
 const modes = [
  ['', '自动判断'],
  ['iterate', '多轮创作'],
  ['research', '对照实验'],
  ['discover', '候选发现'],
  ['review', '在线评价'],
 ]
 for (const [value, label] of modes) modeSelect.append(option(value, label))

 const networkInput = element('input')
 networkInput.type = 'checkbox'
 const reviewInput = element('input')
 reviewInput.type = 'checkbox'

 const answersInput = element('textarea', 'v2lab-textarea')
 answersInput.rows = 2
 answersInput.maxLength = 2000
 answersInput.placeholder = '可选：补充回答草案中的待确认问题'

 const budgetInputs = {
  maxImages: element('input', 'v2lab-mini-input'),
  maxRounds: element('input', 'v2lab-mini-input'),
  maxSeconds: element('input', 'v2lab-mini-input'),
  maxBytes: element('input', 'v2lab-mini-input'),
  maxCost: element('input', 'v2lab-mini-input'),
  targetScore: element('input', 'v2lab-mini-input'),
  maxFailures: element('input', 'v2lab-mini-input'),
 }
 for (const input of Object.values(budgetInputs)) {
  input.type = 'number'
  input.min = '0'
  input.step = '1'
 }
 budgetInputs.maxImages.placeholder = '默认 2'
 budgetInputs.maxRounds.placeholder = '默认 2'
 budgetInputs.maxSeconds.placeholder = '默认 120'
 budgetInputs.maxBytes.placeholder = '默认 128 MiB'
 budgetInputs.maxCost.placeholder = '默认 0'
 budgetInputs.targetScore.placeholder = '默认 80'
 budgetInputs.maxFailures.placeholder = '默认 1'

 const modelList = list(catalog?.models).filter(item => isRecord(item) && item.available !== false)
 const entryList = list(catalog?.entries).filter(item => isRecord(item) && item.ready === true)
 let modelChoicesLoaded = modelList.length > 0
 const baseSelect = element('select', 'v2lab-select')
 const loraSelect = element('select', 'v2lab-select')
 const workflowSelect = element('select', 'v2lab-select')
 baseSelect.append(option('', '由规则或受信计划选择'))
 for (const item of modelList.filter(item => item.kind === 'base')) {
  baseSelect.append(option(String(item.id || ''), safeLabText(item.name || item.id, 80)))
 }
 loraSelect.append(option('', '不锁定 LoRA'))
 for (const item of modelList.filter(item => item.kind === 'lora')) {
  loraSelect.append(option(String(item.id || ''), safeLabText(item.name || item.id, 80)))
 }
 workflowSelect.append(option('', '由规则或受信计划选择'))
 for (const item of entryList) {
  workflowSelect.append(option(String(item.id || ''), safeLabText(item.name || item.id, 80)))
 }

 const budgetGrid = element('div', 'v2lab-grid v2lab-budget-grid')
 add(
  budgetGrid,
  field('最多图片', budgetInputs.maxImages),
  field('最多轮次', budgetInputs.maxRounds),
  field('最多秒数', budgetInputs.maxSeconds),
  field('最多字节', budgetInputs.maxBytes),
  field('费用上限（微单位）', budgetInputs.maxCost),
  field('目标分数', budgetInputs.targetScore),
  field('连续失败上限', budgetInputs.maxFailures),
 )
 const seedsInput = element('input', 'v2lab-input')
 seedsInput.type = 'text'
 seedsInput.placeholder = '留空则由规则生成固定种子'
 const artifactIdInput = element('input', 'v2lab-input')
 artifactIdInput.id = 'v2lab-artifact'
 artifactIdInput.type = 'text'
 artifactIdInput.maxLength = 160
 artifactIdInput.placeholder = '仅在线评价时填写已有作品编号'
 artifactIdInput.spellcheck = false

 const details = element('details', 'v2lab-details')
 add(
  details,
  element('summary', 'v2lab-summary', '专业选项：预算、模型、对照与固定种子'),
  budgetGrid,
  field('模式', modeSelect, '自然语言与显式模式冲突时，以显式选择为准。'),
  field('固定种子', seedsInput, '只在需要时填写，最多 5 个非负整数，用逗号分隔。'),
 )
 add(
  details,
  field('底模', baseSelect),
  field('LoRA 对照', loraSelect),
  field('研究工作流', workflowSelect),
  field('已有作品编号', artifactIdInput, '仅“在线评价”模式使用；不会返回原始文件路径。'),
 )
 details.ontoggle = () => {
  if (details.open) void loadModelChoices()
 }

 const networkRow = element('label', 'v2lab-check')
 add(networkRow, networkInput, element('span', '', '允许联网检索已有授权站点的公开候选（不自动下载或安装）'))
 const reviewRow = element('label', 'v2lab-check')
 add(reviewRow, reviewInput, element('span', '', '允许将成片净化 PNG 提交到 DSH 无值守评审；未配置时保留在线评价队列'))

 const formNotice = element('div', 'v2lab-notice')
 formNotice.setAttribute('role', 'status')
 formNotice.hidden = true

 const formActions = element('div', 'v2lab-actions')
 const planButton = buttonElement('生成可核对草案', 'v2lab-primary', () => { void makePlan() })
 const resetButton = buttonElement('清空', 'v2lab-small', () => resetForm())
 add(formActions, planButton, resetButton)

 add(
  form,
  element('div', 'v2lab-form-head'),
  field('项目', projectInput, '沿用当前作品项目标识，数据保存在本地。'),
  field('一句话目标', promptInput, '原生 AI 缺失时会自动降级为本地规则草案，并明确提示。'),
  field('补充回答', answersInput),
  details,
  networkRow,
  reviewRow,
  formNotice,
  formActions,
 )
 form.onsubmit = event => {
  event?.preventDefault?.()
  void makePlan()
 }

 const planSection = section('草案预览与预算审批', 'v2lab-plan-section')
 planSection.hidden = true
 const planBody = element('div', 'v2lab-plan-body')
 add(planSection, planBody)

 const executionSection = section('执行进度与结果', 'v2lab-execution-section')
 executionSection.hidden = true
 const executionBody = element('div', 'v2lab-execution-body')
 add(executionSection, executionBody)

 const historySection = section('最近实验', 'v2lab-history-section')
 const historyHead = element('div', 'v2lab-row')
 const historyRefresh = buttonElement('刷新记录', 'v2lab-small', () => { void loadHistory() })
 add(historyHead, element('p', 'v2lab-hint', '按更新时间倒序显示当前项目的草案与结果。'), historyRefresh)
 const historyList = element('div', 'v2lab-history-list')
 add(historySection, historyHead, historyList)

 const globalNotice = element('div', 'v2lab-notice')
 globalNotice.setAttribute('role', 'alert')
 globalNotice.hidden = true

 add(dialog, header, advanced, globalNotice, form, planSection, executionSection, historySection)
 const mount = document.body || document.documentElement
 mount.append(dialog)
 if (projectList.parentNode === null && typeof projectList.id === 'string') mount.append(projectList)

 function showNotice(node, message, tone = 'info') {
  const text = safeLabText(message, 500)
  node.textContent = text
  node.hidden = !text
  node.setAttribute('data-tone', tone)
 }

 function safeError(error) {
  const message = typeof error === 'string' ? error : error?.message
  return safeLabText(message, 500) || '请求未完成，请检查本机服务后重试'
 }

 async function call(payload) {
  const result = await api('v2-lab', payload)
  if (!isRecord(result)) throw Error('实验室返回格式无效')
  return result
 }

 async function loadModelChoices() {
  if (modelChoicesLoaded) return
  modelChoicesLoaded = true
  try {
   const answer = await api('models')
   const items = list(answer?.models).filter(item => isRecord(item) && item.available !== false)
   if (!items.length) return
   const baseValue = baseSelect.value
   const loraValue = loraSelect.value
   clear(baseSelect)
   clear(loraSelect)
   baseSelect.append(option('', '由规则或受信计划选择'))
   loraSelect.append(option('', '不锁定 LoRA'))
   for (const item of items.filter(item => item.kind === 'base')) {
    baseSelect.append(option(String(item.id || ''), safeLabText(item.name || item.id, 80)))
   }
   for (const item of items.filter(item => item.kind === 'lora')) {
    loraSelect.append(option(String(item.id || ''), safeLabText(item.name || item.id, 80)))
   }
   baseSelect.value = baseValue
   loraSelect.value = loraValue
  } catch {
   modelChoicesLoaded = false
  }
 }

 function readBudget() {
  const budget = {}
  for (const [key, input] of Object.entries(budgetInputs)) {
   const raw = String(input.value ?? '').trim()
   if (!raw) continue
   if (!/^\d+(?:\.\d+)?$/.test(raw)) throw Error('预算必须是有限数字')
   const value = Number(raw)
   if (!Number.isFinite(value)) throw Error('预算必须是有限数字')
   budget[key] = value
  }
  return Object.keys(budget).length ? budget : undefined
 }

 function readSeeds() {
  const raw = String(seedsInput.value ?? '').trim()
  if (!raw) return undefined
  const values = raw.split(/[\s,，]+/).filter(Boolean)
  if (!values.length || values.length > 5 || values.some(item => !/^\d+$/.test(item))) {
   throw Error('固定种子需为 1 至 5 个非负整数')
  }
  return values.map(Number)
 }

 function buildPlanRequest() {
  const project = String(projectInput.value ?? '').trim()
  const prompt = String(promptInput.value ?? '').trim()
  if (!project) throw Error('请填写项目标识')
  if (!prompt) throw Error('请填写一句话目标')
  const payload = {
   action: 'plan',
   project,
   prompt,
   allowNetwork: networkInput.checked === true,
   onlineReview: reviewInput.checked === true,
  }
  if (modeSelect.value) payload.mode = modeSelect.value
  if (String(answersInput.value ?? '').trim()) payload.answers = String(answersInput.value).trim()
  if (current?.id && current.status === 'awaiting_approval') payload.planId = current.id
  const budget = readBudget()
  if (budget) payload.budget = budget
  const seeds = readSeeds()
  if (seeds) payload.seeds = seeds
  if (baseSelect.value) payload.baseId = baseSelect.value
  if (loraSelect.value) payload.loraId = loraSelect.value
  if (workflowSelect.value) payload.workflowId = workflowSelect.value
  if (artifactIdInput.value.trim()) payload.artifactId = artifactIdInput.value.trim()
  return payload
}

 async function makePlan() {
  if (planBusy) return
  const generation = ++planGeneration
  planBusy = true
  planButton.disabled = true
  showNotice(formNotice, '正在整理目标、模型、预算与停止条件…')
  try {
   const payload = buildPlanRequest()
   const result = await call(payload)
   if (generation !== planGeneration) return
   if (result.ok === false) {
    showNotice(formNotice, result.message || '草案生成失败', 'error')
    return
   }
   current = result
   renderAll(result)
   showNotice(formNotice, '草案已生成；请核对下方预算与操作，并显式勾选确认。')
  } catch (error) {
   if (generation !== planGeneration) return
   showNotice(formNotice, safeError(error), 'error')
  } finally {
   if (generation === planGeneration) {
    planBusy = false
    planButton.disabled = false
   }
  }
 }

 function definitionList(entries) {
  const dl = element('dl', 'v2lab-defs')
  for (const [label, value] of entries) {
   add(dl, element('dt', '', label), element('dd', '', safeLabText(value, 1200)))
  }
  return dl
 }

 function renderPlan(result) {
  clear(planBody)
  planSection.hidden = !result
  if (!result) return
  const plan = isRecord(result.plan) ? result.plan : {}
  const model = isRecord(plan.models) ? plan.models : {}
  const loras = list(model.loras)
  const modelText = [
   model.base?.name
    ? `底模：${safeLabText(model.base.name, 80)}（${safeLabText(model.base.family || '架构未知', 40)}）`
    : '底模：由受信计划选择',
   ...(plan.mode === 'research' ? [`基准权重：${plan.controls?.baselineWeight ?? 0}`] : []),
   loras.length
    ? `LoRA：${loras.map(item => `${safeLabText(item.name, 80)} @ ${item.strength}`).join('、')}`
    : model.note || 'LoRA：未锁定',
   plan.workflow?.name
    ? `工作流：${safeLabText(plan.workflow.name, 80)}`
    : plan.mode === 'research' ? '工作流：待研究预检确认' : '工作流：由对应受信步骤决定',
  ].join('；')
  const network = isRecord(plan.network) ? plan.network : {}
  const purposes = list(network.purposes).map(item => item === 'discovery' ? '公开候选检索' : item === 'online-review' ? '在线评价（优先 DSH）' : safeLabText(item, 60))
  const networkText = network.allowed
   ? `允许（${purposes.join('、') || '仅限已列明用途'}）`
   : '不允许，仅限本地步骤'
  add(planBody, definitionList([
   ['目标', plan.goal || result.goal],
   ['模式', plan.modeLabel || LAB_MODE_LABELS[plan.mode] || plan.mode],
   ['模型与对照', modelText],
   ['固定种子', list(plan.seeds).join('、') || '由规则固定'],
   ['联网范围', networkText],
   ['预算', formatLabBudget(result.budget)],
   ['停止条件', list(plan.stopping?.stopOn).join('；')],
  ]))

  const operations = section('批准后将执行的操作', 'v2lab-subsection')
  const operationList = element('ol', 'v2lab-operation-list')
  for (const item of list(plan.operations)) {
   const row = element('li')
   add(row, element('strong', '', safeLabText(item.label, 80) + '：'), element('span', '', safeLabText(item.description, 400)))
   operationList.append(row)
  }
  add(operations, operationList)
  planBody.append(operations)

  const ai = isRecord(plan.ai) ? plan.ai : {}
  const aiNote = ai.note ? safeLabText(ai.note, 400) : ''
  const aiNoteRaw = typeof ai.note === 'string' ? ai.note.trim() : ''
  const questions = list(plan.questions).filter(item => !(aiNoteRaw && typeof item === 'string' && item.trim() === aiNoteRaw))
  const issues = section('待确认问题与明确提示', 'v2lab-subsection')
  if (questions.length) {
   const questionList = element('ul', 'v2lab-question-list')
   for (const item of questions) questionList.append(element('li', '', safeLabText(item, 500)))
   issues.append(questionList)
  } else {
   issues.append(element('p', 'v2lab-ok', '没有额外待确认问题。'))
  }
  planBody.append(issues)

  if (aiNote) add(planBody, element('p', ai.fallback ? 'v2lab-warning' : 'v2lab-hint', aiNote))

  if (result.status === 'awaiting_approval') {
   const approval = section('预算审批', 'v2lab-subsection v2lab-approval')
   const checkLabel = element('label', 'v2lab-check')
   const approvalCheck = element('input')
   approvalCheck.type = 'checkbox'
   add(checkLabel, approvalCheck, element('span', '', '我已核对模型、对照、固定种子、联网范围、操作步骤和预算，确认后允许实际执行。'))
   const confirmButton = buttonElement('确认预算并开始执行', 'v2lab-primary', () => { void confirmPlan(approvalCheck.checked) })
    confirmButton.disabled = !(approvalCheck.checked && result.can?.confirm === true)
   approvalCheck.onchange = () => { confirmButton.disabled = !(approvalCheck.checked && result.can?.confirm === true) }
   add(approval, checkLabel, confirmButton)
   if (!result.can?.confirm) add(approval, element('p', 'v2lab-warning', '仍有阻塞问题，请补充回答后重新生成草案。'))
   planBody.append(approval)
  }
 }

 function usageText(result) {
  const used = isRecord(result.usage) ? result.usage : {}
  const cost = isRecord(result.cost) ? result.cost : {}
  let costText = cost.known
   ? `${used.cost || 0} / ${cost.limitMicros ?? '未设'} 微单位`
   : `未知（${safeLabText(cost.basis || '接口未返回实际费用', 120)}）`
  if (cost.known && cost.complete === false && cost.note) {
   costText += `（${safeLabText(cost.note, 160)}）`
  }
  return [
   `图片 ${used.images || 0}`,
   `轮次 ${used.rounds || 0}`,
   `在线评价 ${used.reviews || 0}`,
   `实际耗时 ${used.seconds || 0} 秒`,
   `实际字节 ${used.bytes || 0}`,
   `费用 ${costText}`,
  ].join(' · ')
}

 function renderResultLists(parent, result) {
  const results = list(result.results)
  for (const entry of results) {
   if (entry.type === 'iterate') {
    const box = section('多轮结果', 'v2lab-subsection')
    const rounds = list(entry.rounds)
    if (rounds.length) {
     const rows = element('div', 'v2lab-round-list')
     for (const round of rounds) {
      const row = element('div', 'v2lab-round')
      add(row,
       element('strong', '', `第 ${(round.index ?? 0) + 1} 轮`),
       element('span', '', `分数 ${round.score ?? '未评价'} · 硬条件 ${round.hardPass ? '通过' : '未通过'}`),
       element('span', '', safeLabText(round.change || '无修改说明', 400)),
       element('small', '', safeLabText(round.reason || '', 300)),
      )
      rows.append(row)
     }
     box.append(rows)
    } else {
     box.append(element('p', 'v2lab-hint', '尚未产生可展示轮次。'))
    }
    parent.append(box)
   } else if (entry.type === 'research') {
    const box = section('研究对照结果', 'v2lab-subsection')
    const steps = list(entry.steps)
    if (steps.length) {
     const rows = element('div', 'v2lab-round-list')
     for (const step of steps) {
      const scores = Object.values(isRecord(step.assessment?.scores) ? step.assessment.scores : {})
      const average = scores.length ? (scores.reduce((sum, value) => sum + Number(value || 0), 0) / scores.length).toFixed(3) : '待评'
      const row = element('div', 'v2lab-round')
      add(row,
       element('strong', '', `Seed ${step.seed ?? '?'} · 权重 ${step.weight ?? '?'}`),
       element('span', '', `${describeLabStatus(step.status)} · 机器评分 ${average}`),
       element('small', '', step.reason
        ? describeLabReason(step.reason)
        : safeLabText(step.assessment?.observations?.join('；') || '', 300)),
      )
      rows.append(row)
     }
     box.append(rows)
    } else box.append(element('p', 'v2lab-hint', '尚未产生研究样本。'))
    parent.append(box)
   } else if (entry.type === 'discover') {
    const box = section('候选发现结果', 'v2lab-subsection')
    const candidates = [...list(entry.local), ...list(entry.candidates), ...list(entry.installed)]
    const unique = []
    const seen = new Set()
    for (const item of candidates) {
     const key = `${item.site || ''}\0${item.id || item.name || ''}`
     if (seen.has(key)) continue
     seen.add(key)
     unique.push(item)
    }
    if (unique.length) {
     const rows = element('div', 'v2lab-round-list')
     for (const item of unique.slice(0, 16)) {
      rows.append(element('div', 'v2lab-round',
       `${safeLabText(item.name || item.id || '未命名候选', 100)} · ${safeLabText(item.site || '本机', 40)} · ${safeLabText(item.architecture || '架构未知', 40)} · ${item.compatible ? '兼容' : '待核对'}`))
     }
     box.append(rows)
    } else box.append(element('p', 'v2lab-hint', '没有可展示候选。'))
    parent.append(box)
   } else if (entry.type === 'online-review') {
    const box = section('在线评价结果', 'v2lab-subsection')
    if (entry.status === 'completed') {
     const source = entry.source === 'dsh' ? '来源 DSH 无值守评审' : entry.source === 'queue' ? '来源 在线评价队列' : ''
     box.append(element('p', 'v2lab-ok',
      `分数 ${entry.score ?? '未提供'} · 硬条件 ${entry.hardPass ? '通过' : '未通过'} · 曝光 ${safeLabText(entry.exposure || '未提供', 30)}${source ? ` · ${source}` : ''}`))
     if (entry.reason) box.append(element('p', '', safeLabText(entry.reason, 500)))
    } else {
     box.append(element('p', 'v2lab-hint', safeLabText(entry.reason || '尚未产生在线评价结果', 300)))
    }
    parent.append(box)
   }
  }
 }

 function renderExecution(result) {
  clear(executionBody)
  executionSection.hidden = !result || result.status === 'awaiting_approval'
  if (!result || result.status === 'awaiting_approval') return
  const progress = isRecord(result.progress) ? result.progress : {}
  const percent = Number.isFinite(progress.percent) ? Math.max(0, Math.min(100, progress.percent)) : 0
  const bar = element('div', 'v2lab-progress')
  const fill = element('div', 'v2lab-progress-fill')
  fill.style.width = percent + '%'
  add(bar, fill)
  add(executionBody,
   element('div', 'v2lab-status-line',
    `${describeLabStatus(result.status)} · ${describeLabReason(result.reason)} · ${percent}%`),
  )
  executionBody.append(bar)
  executionBody.append(element('p', 'v2lab-hint', safeLabText(progress.label || '执行进度', 240)))
  executionBody.append(element('p', 'v2lab-usage', usageText(result)))
  if (result.failure) {
   executionBody.append(element('p', 'v2lab-error', `${describeLabReason(result.failure.code)}：${safeLabText(result.failure.message, 400)}`))
  }
  const ops = list(result.operations)
  if (ops.length) {
   const opBox = section('步骤状态', 'v2lab-subsection')
   const rows = element('div', 'v2lab-operation-status')
   for (const item of ops) {
    const row = element('div', 'v2lab-round')
    add(row,
     element('strong', '', safeLabText(item.label, 80)),
     element('span', '', `${describeLabStatus(item.status)} · 尝试 ${item.attempts || 0} 次`),
     item.reason ? element('small', '', describeLabReason(item.reason)) : null,
    )
    rows.append(row)
   }
   add(opBox, rows)
   executionBody.append(opBox)
  }
  renderResultLists(executionBody, result)
  const actions = element('div', 'v2lab-actions v2lab-run-actions')
  let actionCount = 0
  if (result.can?.tick) {
   const tickLabel = result.next === 'poll' ? '检查在线回执' : '推进下一步'
   actions.append(buttonElement(tickLabel, 'v2lab-primary', () => { void advance(result.id, false) }))
   actionCount += 1
  }
  if (result.can?.pause) {
   actions.append(buttonElement('暂停', 'v2lab-small', () => { void changeRun('pause', result.id) }))
   actionCount += 1
  }
  if (result.can?.resume) {
   actions.append(buttonElement('恢复', 'v2lab-small', () => { void changeRun('resume', result.id) }))
   actionCount += 1
  }
  if (result.can?.cancel) {
   actions.append(buttonElement('取消', 'v2lab-small', () => { void changeRun('cancel', result.id) }))
   actionCount += 1
  }
  if (actionCount) executionBody.append(actions)
 }

 function renderAll(result) {
  renderPlan(result)
  renderExecution(result)
 }

 async function confirmPlan(checked) {
  if (!current || current.status !== 'awaiting_approval') return
  if (checked !== true) {
   showNotice(globalNotice, '必须先勾选确认，才能执行。', 'error')
   return
  }
  showNotice(globalNotice, '预算已提交，正在执行已批准的第一步…')
  try {
   const result = await call({
    action: 'confirm',
    planId: current.id,
    nonce: current.approvalToken,
    approved: true,
   })
   if (result.ok === false) {
    showNotice(globalNotice, result.message || '确认失败', 'error')
    return
   }
   current = result
   renderAll(result)
   await autoAdvance(result)
  } catch (error) {
   showNotice(globalNotice, safeError(error), 'error')
  }
 }

 async function advance(planId, auto = true) {
  if (!planId) return
  showNotice(globalNotice, '正在推进已批准的下一步…')
  try {
   const result = await call({action: 'tick', planId})
   if (result.status) {
    current = result
    renderAll(result)
   }
   if (result.ok === false && result.code !== 'paused' && result.code !== 'completed' && result.code !== 'cancelled') {
    showNotice(globalNotice, result.message || '推进未完成', 'error')
   } else {
    showNotice(globalNotice, result.next === 'poll' ? '已进入评价队列，等待回执后可再次检查。' : '状态已刷新。')
   }
   if (auto) await autoAdvance(result)
  } catch (error) {
   showNotice(globalNotice, safeError(error), 'error')
  }
 }

 async function autoAdvance(result) {
  let latest = result
  let guard = 0
  while (!destroyed && latest?.status === 'running' && latest?.next === 'tick' && guard < 30) {
   guard += 1
   showNotice(globalNotice, `正在执行已批准步骤（${guard}）…`)
   const next = await call({action: 'tick', planId: latest.id})
   latest = next
   current = next
   renderAll(next)
   if (next.ok === false) break
  }
  if (latest?.next === 'poll') {
   showNotice(globalNotice, '在线评价已排队，等待回执；不会重复提交。')
  } else if (latest?.status === 'paused') {
   showNotice(globalNotice, '实验已暂停，请检查原因后再恢复。', 'warning')
  } else if (['completed', 'cancelled', 'failed', 'uncertain'].includes(latest?.status)) {
   showNotice(globalNotice, `实验${describeLabStatus(latest.status)}：${describeLabReason(latest.reason)}`)
  } else if (latest?.status === 'running') {
   showNotice(globalNotice, '已推进 30 步；预算仍有余量，可继续手动推进。')
  } else {
   showNotice(globalNotice, '状态已刷新。')
  }
  void loadHistory()
 }

 async function changeRun(action, planId) {
  try {
   const result = await call({action, planId})
   if (result.ok === false) {
    showNotice(globalNotice, result.message || '操作失败', 'error')
    return
   }
   current = result
   renderAll(result)
   showNotice(globalNotice, action === 'pause' ? '已请求暂停。' : action === 'resume' ? '已恢复，可继续推进。' : '已取消后续步骤。')
   void loadHistory()
  } catch (error) {
   showNotice(globalNotice, safeError(error), 'error')
  }
 }

 async function loadHistory() {
  const project = String(projectInput.value ?? '').trim()
  if (!project) return
  try {
   const result = await call({action: 'list', project})
   if (result.ok === false) return
   history = list(result.items)
   clear(historyList)
   if (!history.length) {
    historyList.append(element('p', 'v2lab-hint', '当前项目还没有实验室记录。'))
    return
   }
   for (const item of history.slice(0, 20)) {
    const row = buttonElement('', 'v2lab-history-item', () => { void openHistory(item.id) })
    add(row,
     element('strong', '', safeLabText(item.goal || '未命名实验', 100)),
     element('span', '', `${LAB_MODE_LABELS[item.mode] || safeLabText(item.mode, 40)} · ${describeLabStatus(item.status)}`),
     element('small', '', `${safeLabText(item.project, 60)} · ${new Date(item.updatedAt || 0).toLocaleString('zh-CN')}`),
    )
    historyList.append(row)
   }
  } catch {}
 }

 async function openHistory(id) {
  try {
   const result = await call({action: 'detail', planId: id})
   if (result.ok === false) {
    showNotice(globalNotice, result.message || '读取实验记录失败', 'error')
    return
   }
   current = result
   renderAll(result)
   showNotice(globalNotice, '已载入历史记录；历史不会自动重派。')
   if (typeof executionSection.scrollIntoView === 'function') executionSection.scrollIntoView({block: 'start'})
  } catch (error) {
   showNotice(globalNotice, safeError(error), 'error')
  }
 }

 function resetForm() {
  planGeneration += 1
  planBusy = false
  planButton.disabled = false
  promptInput.value = ''
  answersInput.value = ''
  networkInput.checked = false
  reviewInput.checked = false
  modeSelect.value = ''
  for (const input of Object.values(budgetInputs)) input.value = ''
  seedsInput.value = ''
  artifactIdInput.value = ''
  baseSelect.value = ''
  loraSelect.value = ''
  workflowSelect.value = ''
  current = null
  planSection.hidden = true
  executionSection.hidden = true
  showNotice(formNotice, '')
  showNotice(globalNotice, '')
 }

 function openExisting(id) {
  const target = document.getElementById?.(id)
  if (target && typeof target.click === 'function') {
   if (typeof dialog.close === 'function' || 'open' in dialog) close()
   target.click()
   return
  }
  showNotice(globalNotice, '当前页面未加载该高级入口。', 'warning')
 }

 function open() {
  if (destroyed) return false
  if (!dialog.open) {
   try {
    if (typeof dialog.showModal === 'function') dialog.showModal()
    else dialog.open = true
   } catch { dialog.open = true }
  }
  void loadHistory()
  if (typeof promptInput.focus === 'function') promptInput.focus()
  return true
 }

 function close() {
  if (dialog.open) {
   try {
    if (typeof dialog.close === 'function') dialog.close()
    else dialog.open = false
   } catch { dialog.open = false }
  }
  return true
 }

 if (button) button.onclick = open
 for (const item of [advancedResearch, advancedDiscovery, advancedIterate]) item.disabled = false

 function destroy() {
  if (destroyed) return
  destroyed = true
  if (button) button.onclick = null
  form.onsubmit = null
  if (typeof dialog.remove === 'function') dialog.remove()
  else dialog.parentNode?.removeChild?.(dialog)
  if (projectList.parentNode && typeof projectList.remove === 'function') projectList.remove()
 }

 return {
  open,
  close,
  destroy,
  reloadHistory: loadHistory,
  renderPlanForTest: renderPlan,
  renderExecutionForTest: renderExecution,
 }
}
