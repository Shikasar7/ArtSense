import { candidateOf, compatibility, modelProfile } from './p2-models.js'

export const CREATE_RENDER_LIMITS = Object.freeze({
  width: Object.freeze({ min: 64, max: 8192, step: 8, label: '宽度' }),
  height: Object.freeze({ min: 64, max: 8192, step: 8, label: '高度' }),
  steps: Object.freeze({ min: 1, max: 200, step: 1, label: '步数' }),
})

export const CANVAS_PRESETS = Object.freeze([
  Object.freeze({ id: 'square', label: '1:1 · 1024 × 1024', width: 1024, height: 1024 }),
  Object.freeze({ id: 'landscape-4-3', label: '4:3 · 1152 × 864', width: 1152, height: 864 }),
  Object.freeze({ id: 'portrait-3-4', label: '3:4 · 864 × 1152', width: 864, height: 1152 }),
  Object.freeze({ id: 'landscape-16-9', label: '16:9 · 1280 × 720', width: 1280, height: 720 }),
  Object.freeze({ id: 'portrait-9-16', label: '9:16 · 720 × 1280', width: 720, height: 1280 }),
  Object.freeze({ id: 'landscape-3-2', label: '3:2 · 1216 × 832', width: 1216, height: 832 }),
  Object.freeze({ id: 'portrait-2-3', label: '2:3 · 832 × 1216', width: 832, height: 1216 }),
])

const instances = new WeakMap()
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const INLINE_LORA_WEIGHT_LIMITS = Object.freeze({ min: -20, max: 20 })

export function safeCreateMessage(value, max = 520) {
  let text = String(value ?? '').normalize('NFC')
  text = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
  text = text.replace(/(?:[a-zA-Z]:[\\/]|\\\\|\/)[^\s"'<>|，。；;：:]*/g, '［路径已隐藏］')
  text = text.replace(/\b(?:[^\s\\/]+[\\/])+(?:[^\s\\/]+)?\.(?:safetensors|ckpt|pt|pth|bin)\b/gi, '［模型路径已隐藏］')
  text = text.replace(/\s+/g, ' ').trim()
  if (text.length > max) text = text.slice(0, Math.max(0, max - 1)) + '…'
  return text
}

export function normalizeRenderValues(input = {}) {
  const result = {}
  for (const key of ['width', 'height', 'steps']) {
    const raw = input?.[key]
    if (raw === undefined || raw === null) continue
    const text = typeof raw === 'string' ? raw.trim() : raw
    if (text === '') continue
    const value = typeof text === 'number' ? text : Number(text)
    const limits = CREATE_RENDER_LIMITS[key]
    if (!Number.isFinite(value)) throw Error(`${limits.label}必须是有限数字`)
    if (!Number.isInteger(value)) throw Error(`${limits.label}必须是整数`)
    if (value < limits.min || value > limits.max || limits.step > 1 && value % limits.step !== 0) {
      throw Error(key === 'steps'
        ? `${limits.label}必须是 ${limits.min} 至 ${limits.max} 之间的整数`
        : `${limits.label}必须是 ${limits.min} 至 ${limits.max} 之间的整数，且为 ${limits.step} 的倍数`)
    }
    result[key] = value === 0 ? 0 : value
  }
  return result
}

export function pixelBudget(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return ''
  const pixels = Math.round(width * height)
  return `${pixels.toLocaleString('zh-CN')} 像素（${(pixels / 1_000_000).toFixed(2)} MP）`
}

export function workflowCapabilities(entry) {
  if (!entry || entry.ready !== true) {
    const reason = '当前未选择可用工作流'
    return {
      width: { supported: false, reason },
      height: { supported: false, reason },
      steps: { supported: false, reason },
    }
  }
  if (!entry.parameters || typeof entry.parameters !== 'object') {
    return {
      width: { supported: true, reason: '', unverified: true },
      height: { supported: true, reason: '', unverified: true },
      steps: { supported: true, reason: '', unverified: true },
    }
  }
  const result = {}
  for (const key of ['width', 'height', 'steps']) {
    const item = entry.parameters[key]
    const label = CREATE_RENDER_LIMITS[key].label
    if (!item || typeof item !== 'object') {
      result[key] = { supported: false, reason: `模板参数能力缺少${label}信息` }
      continue
    }
    const supported = item.supported === true
    const reason = supported ? '' : (typeof item.reason === 'string' && item.reason.trim()
      ? item.reason.trim()
      : `模板不支持${label}参数`)
    result[key] = { supported, reason }
  }
  return result
}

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

function optionElement(value, label) {
  const node = element('option', '', label)
  node.value = value
  return node
}

function add(parent, ...children) {
  for (const child of children) if (child) parent.append(child)
  return parent
}

/**
 * Create the create-group panel. Calling init again for the same document is
 * idempotent so the main assistant can add a second wiring line safely.
 */
export function init(options = {}) {
  if (typeof options.api !== 'function') throw TypeError('创作面板需要 api 函数')
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    throw TypeError('创作面板需要浏览器 DOM')
  }
  const existing = instances.get(document)
  if (existing) {
    existing.update(options)
    return existing
  }
  if (document.head && typeof document.head.append === 'function' && typeof document.querySelector === 'function'
    && !document.querySelector('link[href="v2-create.css"],link[href$="/v2-create.css"]')) {
    const style = element('link')
    style.rel = 'stylesheet'
    style.href = 'v2-create.css'
    document.head.append(style)
  }

  let currentOptions = { ...options }
  let destroyed = false
  let saving = false
  let checking = false
  let createdButton = null
  let lastRender = {}
  let inlineRoot = null
  let inlinePanel = null
  let inlineSummaryState = null
  let inlineNotice = null
  let inlineArchive = null
  let inlineUnsubscribe = null
  let inlineMode = 'auto'
  let inlineFamily = 'all'
  let inlineMessage = ''
  let inlineMessageTone = ''
  let inlineStrengthEditing = false
  let inlineCreated = false

  function getWorkflowId() {
    if (typeof currentOptions.getWorkflowId === 'function') return String(currentOptions.getWorkflowId() || '')
    return String(document.getElementById?.('model')?.value || '')
  }

  function findEntry() {
    const id = getWorkflowId()
    const entries = Array.isArray(currentOptions.catalog?.entries) ? currentOptions.catalog.entries : []
    return entries.find(entry => entry?.id === id) || null
  }

  function getPrompt() {
    if (typeof currentOptions.getPrompt === 'function') return String(currentOptions.getPrompt() || '')
    return String(document.getElementById?.('prompt')?.value || '')
  }

  function getNegative() {
    if (typeof currentOptions.getNegative === 'function') return String(currentOptions.getNegative() || '')
    return String(document.getElementById?.('negative')?.value || '')
  }

  function getSelection() {
    if (typeof currentOptions.getSelection !== 'function') return undefined
    const selection = currentOptions.getSelection()
    return selection === null ? null : selection
  }

  function getManualLoras() {
    if (typeof currentOptions.getManualLoras !== 'function') return undefined
    const value = currentOptions.getManualLoras()
    return Array.isArray(value) ? value : undefined
  }

  const dialog = element('dialog', 'v2c-dialog')
  dialog.setAttribute('aria-labelledby', 'v2c-title')
  const header = element('header', 'v2c-header')
  const headingWrap = element('div', 'v2c-heading')
  const title = element('h2', 'v2c-title', '画幅、提示检查与另存工作流')
  title.id = 'v2c-title'
  const subtitle = element('p', 'v2c-subtitle', '画幅与步数会写入预检、生成、预设和历史复用；不适用的模板会显示原因。')
  add(headingWrap, title, subtitle)
  const closeButton = buttonElement('关闭 ×', 'v2c-close', () => close())
  add(header, headingWrap, closeButton)

  const body = element('div', 'v2c-body')

  const canvasSection = element('section', 'v2c-section')
  add(canvasSection, element('h3', 'v2c-section-title', '画幅与步数'))
  const capabilityBox = element('div', 'v2c-capability')
  capabilityBox.setAttribute('role', 'status')
  const presetSelect = element('select', 'v2c-select')
  presetSelect.setAttribute('aria-label', '画幅预设')
  presetSelect.append(optionElement('custom', '自定义画幅'))
  for (const preset of CANVAS_PRESETS) presetSelect.append(optionElement(preset.id, preset.label))
  const widthInput = element('input', 'v2c-input')
  widthInput.id = 'v2c-panel-width'
  widthInput.type = 'number'; widthInput.min = '64'; widthInput.max = '8192'; widthInput.step = '8'
  widthInput.placeholder = '模板默认'; widthInput.inputMode = 'numeric'
  widthInput.setAttribute('aria-label', '新宽度')
  const heightInput = element('input', 'v2c-input')
  heightInput.id = 'v2c-panel-height'
  heightInput.type = 'number'; heightInput.min = '64'; heightInput.max = '8192'; heightInput.step = '8'
  heightInput.placeholder = '模板默认'; heightInput.inputMode = 'numeric'
  heightInput.setAttribute('aria-label', '新高度')
  const swapButton = buttonElement('交换宽高', 'v2c-small', () => {
    const value = widthInput.value
    widthInput.value = heightInput.value
    heightInput.value = value
    updateLocalView()
  })
  const stepsInput = element('input', 'v2c-input')
  stepsInput.id = 'v2c-panel-steps'
  stepsInput.type = 'number'; stepsInput.min = '1'; stepsInput.max = '200'; stepsInput.step = '1'
  stepsInput.placeholder = '模板默认'; stepsInput.inputMode = 'numeric'
  stepsInput.setAttribute('aria-label', '采样步数')
  const budgetLine = element('small', 'v2c-hint', '尚未填写画幅')
  const grid = element('div', 'v2c-grid')
  const field = (label, control) => {
    const wrap = element('label', 'v2c-field')
    add(wrap, element('span', 'v2c-label', label), control)
    return wrap
  }
  add(
    grid,
    field('画幅预设', presetSelect),
    field('宽度（64–8192，8 的倍数）', widthInput),
    field('高度（64–8192，8 的倍数）', heightInput),
    field('步数（1–200）', stepsInput),
  )
  const canvasActions = element('div', 'v2c-actions')
  const applyButton = buttonElement('应用到创作参数', 'v2c-primary', () => {
    try {
      applyToWorkflow()
      showNotice(configStatus, '画幅与步数已应用；将随预检、生成、预设与历史复用一起提交。')
    } catch (error) {
      showNotice(configStatus, safeCreateMessage(error?.message || error), 'error')
    }
  })
  add(canvasActions, swapButton, applyButton)
  const configStatus = element('div', 'v2c-notice')
  configStatus.setAttribute('role', 'status')
  configStatus.hidden = true
  add(canvasSection, capabilityBox, grid, budgetLine, canvasActions, configStatus)

  const promptSection = element('section', 'v2c-section')
  add(
    promptSection,
    element('h3', 'v2c-section-title', '提示词检查'),
    element('p', 'v2c-hint', '检查重复片段、提示冲突、作者或档案建议范围与触发词。只给建议，不自动改写提示词或强度。'),
  )
  const promptActions = element('div', 'v2c-actions')
  const promptButton = buttonElement('检查当前提示词', 'v2c-small', () => { void checkPrompt() })
  add(promptActions, promptButton)
  const promptResult = element('div', 'v2c-result')
  promptResult.dataset.role = 'promptResult'
  promptResult.setAttribute('role', 'status')
  promptResult.hidden = true
  add(promptSection, promptActions, promptResult)

  const saveSection = element('section', 'v2c-section')
  add(
    saveSection,
    element('h3', 'v2c-section-title', '另存可复用工作流'),
    element('p', 'v2c-hint', '新工作流会固化当前画幅、步数、负面词、模型锁定或手动 LoRA 配置。源模板保持不变，重名不会覆盖。'),
  )
  const nameInput = element('input', 'v2c-input')
  nameInput.id = 'v2c-save-name'
  nameInput.type = 'text'; nameInput.maxLength = 64
  nameInput.placeholder = '例如 sdxl-双LoRA-竖版-30步'
  nameInput.autocomplete = 'off'
  nameInput.setAttribute('aria-label', '新工作流名称')
  const descriptionInput = element('textarea', 'v2c-textarea')
  descriptionInput.rows = 2; descriptionInput.maxLength = 400
  descriptionInput.placeholder = '可选：说明该工作流的用途'
  descriptionInput.setAttribute('aria-label', '工作流说明')
  const sourceInfo = element('small', 'v2c-hint', '')
  sourceInfo.dataset.role = 'sourceInfo'
  const saveActions = element('div', 'v2c-actions')
  const saveButton = buttonElement('另存为新工作流（保留原件）', 'v2c-primary', () => { void saveWorkflow() })
  add(saveActions, saveButton)
  const saveStatus = element('div', 'v2c-notice')
  saveStatus.setAttribute('role', 'status')
  saveStatus.hidden = true
  add(
    saveSection,
    field('新工作流名称', nameInput),
    field('说明（可选）', descriptionInput),
    sourceInfo,
    saveActions,
    saveStatus,
  )
  add(body, canvasSection, promptSection, saveSection)
  const footer = element('footer', 'v2c-footer')
  add(footer, element('small', '', '所有操作仅使用本机已配置的工作流、模型档案与 LoRA 列表。'))
  add(dialog, header, body, footer)

  function showNotice(node, message, tone = 'info') {
    const text = safeCreateMessage(message, 520)
    node.textContent = text
    node.hidden = !text
    node.dataset.tone = tone
  }

  function setCapability(input, capability) {
    // Keep the control editable so a value carried over from another template
    // can always be cleared. Applying an unsupported value still fails loudly.
    input.disabled = false
    input.dataset.capability = capability?.supported === true || capability?.unverified === true ? 'supported' : 'unsupported'
  }

  function rawAppValues() {
    const width = document.getElementById?.('v2c-width')?.value
    const height = document.getElementById?.('v2c-height')?.value
    const steps = document.getElementById?.('v2c-steps')?.value
    if (width !== undefined || height !== undefined || steps !== undefined) {
      return { width, height, steps }
    }
    if (typeof currentOptions.getRenderParameters === 'function') {
      try { return currentOptions.getRenderParameters() || {} } catch { return {} }
    }
    return lastRender
  }

  function localRender() {
    return normalizeRenderValues({
      width: widthInput.value,
      height: heightInput.value,
      steps: stepsInput.value,
    })
  }

  function updateLocalView() {
    let values = null
    try { values = localRender() } catch {}
    const budget = values?.width && values?.height ? pixelBudget(values.width, values.height) : ''
    budgetLine.textContent = budget || '尚未填写完整画幅，沿用模板默认值。'
    if (values?.width && values?.height) {
      const match = CANVAS_PRESETS.find(item => item.width === values.width && item.height === values.height)
      presetSelect.value = match ? match.id : 'custom'
    } else presetSelect.value = 'custom'
  }

  function syncFromApp() {
    if (destroyed) return
    const entry = findEntry()
    const capabilities = workflowCapabilities(entry)
    setCapability(widthInput, capabilities.width)
    setCapability(heightInput, capabilities.height)
    setCapability(stepsInput, capabilities.steps)
    capabilityBox.replaceChildren()
    if (!entry) {
      capabilityBox.append(element('p', 'v2c-error', '未找到当前工作流，请先在主界面选择可用模板。'))
    } else {
      const summary = element('p', 'v2c-capability-title', `当前工作流：${entry.title || entry.id}${entry.ready ? '' : '（暂不支持）'}`)
      capabilityBox.append(summary)
      for (const key of ['width', 'height', 'steps']) {
        const cap = capabilities[key]
        const label = CREATE_RENDER_LIMITS[key].label
        capabilityBox.append(element(
          'p',
          cap.supported ? 'v2c-ok' : 'v2c-error',
          cap.supported
            ? `${label}：可写入${cap.unverified ? '（需由预检最终确认）' : ''}`
            : `${label}：不适用 · ${cap.reason}`,
        ))
      }
    }
    const raw = rawAppValues()
    widthInput.value = raw.width === undefined || raw.width === null ? '' : String(raw.width)
    heightInput.value = raw.height === undefined || raw.height === null ? '' : String(raw.height)
    stepsInput.value = raw.steps === undefined || raw.steps === null ? '' : String(raw.steps)
    updateLocalView()
    let manual = ''
    try {
      const selection = getSelection()
      manual = selection ? `模型锁定：底模 + ${selection.loras?.length || 0} 个 LoRA` : '模型锁定：未锁定'
    } catch (error) {
      manual = '模型锁定：未完整（' + safeCreateMessage(error?.message || error, 100) + '）'
    }
    try {
      if (getManualLoras() !== undefined) manual = '手动 LoRA 已修改（与模型锁定不能同时另存）'
    } catch {}
    const values = (() => { try { return localRender() } catch { return {} } })()
    const renderText = [
      values.width ? `宽度 ${values.width}` : '',
      values.height ? `高度 ${values.height}` : '',
      values.steps ? `步数 ${values.steps}` : '',
    ].filter(Boolean).join(' · ') || '沿用模板默认画幅与步数'
    sourceInfo.textContent = `源工作流：${entry?.title || getWorkflowId() || '未选择'} · ${renderText} · ${manual}`
  }

  function applyToWorkflow() {
    const entry = findEntry()
    if (!entry || entry.ready !== true) throw Error('当前工作流不可用，不能应用画幅或步数')
    const values = localRender()
    const capabilities = workflowCapabilities(entry)
    for (const key of ['width', 'height', 'steps']) {
      if (values[key] === undefined) continue
      if (capabilities[key].supported !== true && capabilities[key].unverified !== true) {
        throw Error(`当前工作流不能写入${CREATE_RENDER_LIMITS[key].label}：${capabilities[key].reason}`)
      }
    }
    if (typeof currentOptions.setRenderParameters === 'function') currentOptions.setRenderParameters(values)
    else {
      for (const key of ['width', 'height', 'steps']) {
        const input = document.getElementById?.('v2c-' + key)
        if (input) input.value = values[key] === undefined ? '' : String(values[key])
      }
    }
    lastRender = { ...values }
    return values
  }

  function renderPromptResult(result) {
    promptResult.replaceChildren()
    const warnings = Array.isArray(result?.warnings) ? result.warnings : []
    const ranges = Array.isArray(result?.authorRanges) ? result.authorRanges : []
    promptResult.append(element(
      'p',
      warnings.length ? 'v2c-warning-summary' : 'v2c-ok',
      warnings.length
        ? `发现 ${warnings.length} 条提示，仅供核对，未改写提示词。`
        : '未发现重复片段、提示冲突或作者范围问题。未改写提示词。',
    ))
    for (const warning of warnings) {
      const severity = warning?.severity === 'info' ? 'info' : 'warn'
      promptResult.append(element('p', `v2c-warning v2c-warning--${severity}`, safeCreateMessage(warning?.message || '', 500)))
    }
    if (ranges.length) {
      promptResult.append(element('strong', 'v2c-result-title', '作者 / 档案建议范围'))
      for (const range of ranges) {
        const name = safeCreateMessage(range?.name || range?.id || 'LoRA', 100)
        const suggestion = range?.min !== null && range?.min !== undefined && range?.max !== null && range?.max !== undefined
          ? `${range.min} 至 ${range.max}`
          : range?.min !== null && range?.min !== undefined
            ? `不低于 ${range.min}`
            : `不高于 ${range?.max}`
        promptResult.append(element(
          'p',
          range?.inRange ? 'v2c-ok' : 'v2c-warning',
          `${name}：当前强度 ${range?.strength}，建议 ${suggestion}（${range?.inRange ? '范围内' : '超出范围'}）`,
        ))
      }
    }
    promptResult.hidden = false
  }

  async function checkPrompt() {
    if (checking || destroyed) return false
    checking = true
    promptButton.disabled = true
    try {
      const prompt = getPrompt()
      if (!prompt.trim()) throw Error('请先在主界面填写提示词')
      let selection
      try { selection = getSelection() } catch (error) {
        throw Error('模型锁定尚未完整，无法检查提示词：' + (error?.message || error))
      }
      const request = { action: 'prompt-check', prompt }
      if (selection !== undefined) request.selection = selection
      const result = await currentOptions.api('v2-create', request)
      if (!result || typeof result !== 'object' || !Array.isArray(result.warnings)) {
        throw Error('提示检查返回格式无效')
      }
      renderPromptResult(result)
      return true
    } catch (error) {
      promptResult.replaceChildren(element('p', 'v2c-error', safeCreateMessage(error?.message || error)))
      promptResult.hidden = false
      return false
    } finally {
      checking = false
      promptButton.disabled = false
    }
  }

  async function availableLoras() {
    const list = await currentOptions.api('loras')
    if (!Array.isArray(list)) throw Error('无法读取本机可用 LoRA 列表')
    return list
  }

  async function saveWorkflow() {
    if (saving || destroyed) return false
    saving = true
    saveButton.disabled = true
    showNotice(saveStatus, '')
    try {
      const entry = findEntry()
      if (!entry || entry.ready !== true) throw Error('当前工作流不可用，不能另存')
      const name = String(nameInput.value || '').trim().normalize('NFC')
      if (!name) throw Error('请输入新的工作流名称')
      if (name.length > 64 || CONTROL.test(name) || /[\\/:*?"<>|]/.test(name) || name.startsWith('.') || name.includes('..')) {
        throw Error('工作流名称不能包含路径、盘符、控制字符或 ..，且最多 64 个字符')
      }
      const description = String(descriptionInput.value || '').trim()
      if (description.length > 400 || CONTROL.test(description)) throw Error('工作流说明最多 400 字且不能包含控制字符')
      const values = applyToWorkflow()
      let selection
      try { selection = getSelection() } catch (error) {
        throw Error('无法确认模型锁定：' + (error?.message || error))
      }
      const manualLoras = getManualLoras()
      if (selection !== undefined && manualLoras !== undefined) {
        throw Error('手动 LoRA 已修改，与模型档案锁定不能同时另存。请恢复手动 LoRA 默认值，或解除模型锁定。')
      }
      const negative = getNegative()
      if (negative.trim() && !entry.negative) throw Error('当前工作流没有可写的负面提示词参数')
      const request = {
        action: 'save-workflow',
        name,
        sourceId: entry.id,
        hash: entry.hash,
      }
      if (description) request.description = description
      for (const key of ['width', 'height', 'steps']) {
        if (values[key] !== undefined) request[key] = values[key]
      }
      if (negative.trim()) request.negative = negative
      if (selection !== undefined) request.modelSelection = selection
      if (manualLoras !== undefined) {
        request.loras = manualLoras
        request.availableLoras = await availableLoras()
      }
      const result = await currentOptions.api('v2-create', request)
      if (result?.ok === false) throw Error(result.message || '另存工作流失败')
      showNotice(saveStatus, `已另存为「${name}」；原工作流保持不变。请从工作流列表选择新模板。`)
      nameInput.value = ''
      if (typeof currentOptions.onSaved === 'function') {
        try { await currentOptions.onSaved(result) } catch {
          showNotice(saveStatus, `已另存为「${name}」，但刷新工作流列表失败，请手动刷新页面。`, 'warning')
        }
      }
      try { syncFromApp() } catch {}
      return true
    } catch (error) {
      showNotice(saveStatus, safeCreateMessage(error?.message || error), 'error')
      return false
    } finally {
      saving = false
      saveButton.disabled = false
    }
  }

  function inlineText(value, max = 180) {
    return safeCreateMessage(value, max)
  }

  function inlineClean(value, max = 180) {
    const text = String(value ?? '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim()
    return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
  }

  function inlineModelDisplay(record, index = 0) {
    const profile = modelProfile(record, index)
    const card = profile.authorCard || null
    const author = inlineText(card?.author || card?.title || '', 120)
    const triggers = []
    for (const value of [...(profile.triggerWords || []), ...(card?.triggers || [])]) {
      const text = inlineText(value, 80)
      if (text && !triggers.includes(text)) triggers.push(text)
    }
    const version = inlineText(card?.version || profile.version || '', 80)
    const tags = (profile.tags || []).map(tag => inlineText(tag, 60)).filter(Boolean)
    return {
      raw: record,
      profile,
      name: inlineClean(profile.name || '未命名模型', 160),
      kindLabel: inlineClean(profile.kindLabel || '', 40),
      family: profile.family,
      familyLabel: inlineClean(profile.familyLabel || profile.family || '未确认', 60),
      sourceLabel: inlineClean(profile.sourceLabel || '', 60),
      author: author || '未登记',
      triggers,
      triggerText: triggers.length ? triggers.join('、') : '未登记',
      version: version || '未登记',
      tags,
      status: profile.available ? '可用' : '不可用',
    }
  }

  function inlineDescription(display) {
    const parts = [
      `${display.kindLabel}：${display.name}`,
      `架构 ${display.familyLabel}`,
      `作者 ${display.author}`,
      `触发词 ${display.triggerText}`,
      `版本 ${display.version}`,
      `来源 ${display.sourceLabel}`,
      `状态 ${display.status}`,
    ]
    if (display.tags.length) parts.push(`标签 ${display.tags.join('、')}`)
    return parts.join(' · ')
  }

  function inlineTooltip(display) {
    const tip = element('div', 'v2c-modelTip')
    tip.dataset.role = 'modelTip'
    tip.setAttribute('role', 'tooltip')
    const list = element('dl', 'v2c-modelTipList')
    const rows = [
      ['作者', display.author],
      ['触发词', display.triggerText],
      ['版本', display.version],
      ['架构', display.familyLabel],
      ['来源', display.sourceLabel],
    ]
    if (display.tags.length) rows.push(['标签', display.tags.join('、')])
    for (const [label, value] of rows) {
      const row = element('div', 'v2c-modelTipRow')
      row.append(element('dt', 'v2c-modelTipLabel', label), element('dd', 'v2c-modelTipValue', value))
      list.append(row)
    }
    tip.append(list)
    return tip
  }

  function inlineModelMain(display) {
    const main = element('div', 'v2c-modelMain')
    main.append(element('strong', 'v2c-modelName', display.name))
    const meta = [display.familyLabel, display.version]
    if (display.author !== '未登记') meta.push(display.author)
    main.append(element('small', 'v2c-modelMeta', meta.join(' · ')))
    return main
  }

  function inlineSnapshot() {
    const archive = currentOptions.modelArchive
    if (!archive) return null
    let choice = { base: null, lora: null, strength: '', loras: [] }
    try { choice = archive.choice?.() || choice } catch {}
    const base = choice?.base || null
    const loras = Array.isArray(choice?.loras) && choice.loras.length
      ? choice.loras
      : choice?.lora ? [{ lora: choice.lora, strength: choice.strength ?? '' }] : []
    const records = Array.isArray(archive.records) ? archive.records : []
    const loading = archive.loading === true || (typeof archive.loading === 'function' && archive.loading() === true)
    let loaded = records.length > 0
    try {
      if (typeof archive.loaded === 'function') loaded = archive.loaded() === true
      else if (typeof archive.loaded === 'boolean') loaded = archive.loaded
    } catch {}
    let problem = ''
    try {
      problem = typeof archive.problem === 'function' ? String(archive.problem() || '') : ''
    } catch (error) {
      problem = error?.message || String(error)
    }
    let manual = false
    try { manual = getManualLoras() !== undefined } catch {}
    return {
      archive,
      choice,
      base,
      loras,
      records,
      loading,
      loaded,
      problem,
      manual,
      hasLock: Boolean(base || loras.length),
    }
  }

  function inlineLockFamily(snap) {
    return snap.base?.family || snap.loras[0]?.lora?.family || ''
  }

  function collectInlineFamilies(snap) {
    const families = new Map()
    for (let index = 0; index < snap.records.length; index += 1) {
      try {
        const profile = modelProfile(snap.records[index], index)
        if (profile.family === 'unknown' || families.has(profile.family)) continue
        families.set(profile.family, {
          value: profile.family,
          label: inlineText(profile.familyLabel || profile.family, 60),
        })
      } catch {}
    }
    const lockedFamily = inlineLockFamily(snap)
    if (lockedFamily && !families.has(lockedFamily)) {
      let label = lockedFamily
      try {
        const raw = snap.base || snap.loras[0]?.lora
        const profile = modelProfile(raw, 0)
        label = inlineText(profile.familyLabel || profile.family || lockedFamily, 60)
      } catch {}
      families.set(lockedFamily, { value: lockedFamily, label })
    }
    return [...families.values()].sort((left, right) => left.label.localeCompare(right.label, 'zh-CN'))
  }

  function renderInlineMeta() {
    if (!inlineRoot) return
    const snap = inlineSnapshot()
    if (!snap) return
    if (inlineMode === 'auto' && snap.hasLock) inlineMode = snap.loras.length ? 'manual' : 'semi'
    const labels = { auto: '自动', semi: '半自动', manual: '手动' }
    let summary = labels[inlineMode] || '自动'
    if (inlineMode === 'auto') summary += ' · 沿用工作流自动选择'
    else if (snap.base && snap.loras.length) summary += ` · ${inlineClean(snap.base.name, 80)} + ${snap.loras.length} 个 LoRA`
    else if (snap.base) summary += ` · ${inlineClean(snap.base.name, 80)} · 未加 LoRA`
    else if (snap.loras.length) summary += ` · ${snap.loras.length} 个 LoRA · 待锁定底模`
    else summary += ' · 尚未选择'
    if (inlineSummaryState) inlineSummaryState.textContent = summary
    inlineRoot.dataset.mode = inlineMode
    if (!inlineNotice) return
    let text = inlineMessage
    let tone = inlineMessageTone || 'info'
    if (!text) {
      if (snap.loading && !snap.loaded) {
        text = '正在读取模型档案…'
        tone = 'info'
      } else if (snap.problem) {
        text = snap.problem
        tone = 'warning'
      } else if (snap.loaded && !snap.records.length) {
        text = '模型档案为空；仍可按自动模式使用当前工作流。'
        tone = 'info'
      } else if (snap.manual) {
        text = '当前工作流手动 LoRA 已修改；模型档案锁定与手动 LoRA 不能同时提交。'
        tone = 'warning'
      }
    }
    inlineNotice.textContent = inlineText(text, 420)
    inlineNotice.dataset.tone = tone
    inlineNotice.hidden = !text
  }

  function actInline(action) {
    inlineMessage = ''
    inlineMessageTone = ''
    try {
      action()
    } catch (error) {
      inlineMessage = inlineText(error?.message || error, 360)
      inlineMessageTone = 'error'
    }
    renderInline()
  }

  function clearInlineArchive(archive, snap = inlineSnapshot()) {
    if (!archive) return
    if (typeof archive.clear === 'function') {
      archive.clear()
      return
    }
    if (snap?.base && typeof archive.release === 'function') archive.release('base', snap.base.id)
    for (const entry of snap?.loras || []) {
      if (entry?.lora?.id && typeof archive.release === 'function') archive.release('lora', entry.lora.id)
    }
  }

  function setInlineMode(mode) {
    if (!['auto', 'semi', 'manual'].includes(mode)) return
    const snap = inlineSnapshot()
    inlineMessage = ''
    inlineMessageTone = ''
    if (mode === 'auto') {
      if (snap?.hasLock) {
        try {
          clearInlineArchive(snap.archive, snap)
        } catch (error) {
          inlineMessage = inlineText(error?.message || error, 360)
          inlineMessageTone = 'error'
          renderInline()
          return
        }
      }
      inlineMode = 'auto'
    } else {
      inlineMode = mode
    }
    renderInline()
  }

  function inlineSelectedLora(entry, index, snap) {
    const lora = entry?.lora || entry
    const display = inlineModelDisplay(lora, index)
    const id = String(lora?.id || display.profile.id || '')
    const card = element('div', 'v2c-modelCard v2c-selectedLora')
    card.dataset.role = 'inlineSelectedLora'
    card.dataset.loraId = id
    card.tabIndex = 0
    card.title = inlineDescription(display)
    const input = element('input', 'v2c-input v2c-loraWeight')
    input.type = 'number'
    input.min = String(INLINE_LORA_WEIGHT_LIMITS.min)
    input.max = String(INLINE_LORA_WEIGHT_LIMITS.max)
    input.step = '0.01'
    input.inputMode = 'decimal'
    input.placeholder = '-20 至 20'
    input.value = entry?.strength === undefined || entry?.strength === null ? '' : String(entry.strength)
    input.dataset.role = 'inlineLoraStrength'
    input.dataset.loraId = id
    input.setAttribute('aria-label', `LoRA ${index + 1} 强度：${display.name}（-20 至 20）`)
    const updateStrength = () => {
      inlineStrengthEditing = true
      inlineMessage = ''
      inlineMessageTone = ''
      try {
        const changed = snap.archive.setLoraStrength?.(id, input.value)
        if (changed === false) throw Error('未能更新 LoRA 强度')
      } catch (error) {
        inlineMessage = inlineText(error?.message || error, 320)
        inlineMessageTone = 'error'
      } finally {
        inlineStrengthEditing = false
      }
      renderInlineMeta()
    }
    input.oninput = updateStrength
    input.onchange = updateStrength
    const remove = buttonElement('移除', 'v2c-small v2c-inlineRemove', () => {
      actInline(() => snap.archive.release?.('lora', id))
    })
    remove.dataset.action = 'inlineRemoveLora'
    remove.dataset.loraId = id
    remove.setAttribute('aria-label', `移除 LoRA：${display.name}`)
    card.append(inlineModelMain(display), input, remove, inlineTooltip(display))
    return card
  }

  function renderInline() {
    if (!inlinePanel || destroyed) return
    const snap = inlineSnapshot()
    if (!snap) return
    if (inlineMode === 'auto' && snap.hasLock) inlineMode = snap.loras.length ? 'manual' : 'semi'
    const lockFamily = inlineLockFamily(snap)
    const families = collectInlineFamilies(snap)
    if (lockFamily) inlineFamily = lockFamily
    else if (inlineFamily !== 'all' && !families.some(item => item.value === inlineFamily)) inlineFamily = 'all'
    const children = []

    const tabs = element('div', 'v2c-modeTabs')
    tabs.setAttribute('role', 'group')
    tabs.setAttribute('aria-label', '模型选择模式')
    for (const [value, label] of [['auto', '自动'], ['semi', '半自动'], ['manual', '手动']]) {
      const modeButton = buttonElement(label, 'v2c-modeButton', () => setInlineMode(value))
      modeButton.dataset.action = 'inlineMode'
      modeButton.dataset.mode = value
      modeButton.setAttribute('aria-pressed', String(inlineMode === value))
      if (inlineMode === value) modeButton.classList.add('is-active')
      tabs.append(modeButton)
    }
    children.push(tabs)

    const hintText = inlineMode === 'auto'
      ? '自动：沿用工作流与本地经验的模型选择，不附加模型锁定。'
      : inlineMode === 'semi'
        ? (snap.base
          ? '半自动：底模已锁定。下方只列同架构建议 LoRA，点击“应用”才会加入，不会自动改写锁定或权重。'
          : '半自动：先选择架构并锁定底模，再从同架构建议中逐项应用 LoRA。')
        : (snap.base
          ? '手动：可添加多个同架构 LoRA 并分别填写 -20 至 20 权重，也可逐项移除。'
          : '手动：选择架构和底模，再添加多个同架构 LoRA、填写权重或移除。')
    children.push(element('p', 'v2c-inlineModelsHint', hintText))

    inlineNotice = element('div', 'v2c-inlineNotice')
    inlineNotice.dataset.role = 'inlineNotice'
    inlineNotice.setAttribute('role', 'status')
    inlineNotice.hidden = true
    children.push(inlineNotice)

    if (inlineMode !== 'auto') {
      const familyBar = element('div', 'v2c-inlineModelsBar')
      const familyField = element('label', 'v2c-inlineModelsField')
      familyField.append(element('span', 'v2c-inlineModelsFieldLabel', '架构'))
      const familySelect = element('select', 'v2c-select v2c-inlineModelsSelect')
      familySelect.dataset.role = 'inlineFamily'
      familySelect.setAttribute('aria-label', '模型架构')
      familySelect.append(optionElement('all', '全部架构'))
      for (const item of families) familySelect.append(optionElement(item.value, item.label))
      familySelect.value = lockFamily || inlineFamily
      familySelect.disabled = Boolean(lockFamily)
      if (lockFamily) familySelect.title = '底模或已锁 LoRA 已确定架构；清空选择后可切换。'
      familySelect.onchange = () => {
        inlineFamily = familySelect.value
        inlineMessage = ''
        inlineMessageTone = ''
        renderInline()
      }
      familyField.append(familySelect)
      familyBar.append(familyField)
      if (snap.hasLock) {
        const clearButton = buttonElement('清空选择', 'v2c-small', () => {
          actInline(() => clearInlineArchive(snap.archive, snap))
        })
        clearButton.dataset.action = 'inlineClear'
        familyBar.append(clearButton)
      }
      children.push(familyBar)

      const baseSection = element('div', 'v2c-inlineModelsSection')
      baseSection.append(element('h4', 'v2c-inlineModelsSectionTitle', '底模'))
      if (snap.base) {
        const display = inlineModelDisplay(snap.base)
        const baseId = String(snap.base.id || display.profile.id || '')
        const releaseBase = buttonElement('解除底模', 'v2c-small', () => {
          actInline(() => snap.archive.release?.('base', baseId))
        })
        releaseBase.dataset.action = 'inlineReleaseBase'
        releaseBase.dataset.modelId = baseId
        releaseBase.setAttribute('aria-label', `解除底模：${display.name}`)
        const card = element('div', 'v2c-modelCard v2c-modelCard--current')
        card.dataset.role = 'inlineBaseCurrent'
        card.dataset.modelId = baseId
        card.dataset.locked = 'true'
        card.tabIndex = 0
        card.title = inlineDescription(display)
        card.append(inlineModelMain(display), releaseBase, inlineTooltip(display))
        baseSection.append(card)
      }
      const baseCandidates = []
      for (let index = 0; index < snap.records.length; index += 1) {
        const record = snap.records[index]
        let display
        try { display = inlineModelDisplay(record, index) } catch { continue }
        if (display.profile.kind !== 'base') continue
        if (inlineFamily !== 'all' && display.profile.family !== inlineFamily) continue
        if (snap.base && record.id === snap.base.id) continue
        baseCandidates.push({ record, display, valid: candidateOf(record)?.kind === 'base' })
      }
      if (baseCandidates.length) {
        const list = element('div', 'v2c-modelList v2c-modelList--bases')
        list.dataset.role = 'inlineBaseList'
        for (const item of baseCandidates) {
          const lockButton = buttonElement(item.valid ? '锁为底模' : '不可锁定', 'v2c-inlineModelAction', () => {
            if (item.valid) actInline(() => snap.archive.lock?.('base', item.record.id))
          })
          lockButton.dataset.action = 'inlineLockBase'
          lockButton.dataset.modelId = item.record.id
          lockButton.disabled = !item.valid
          lockButton.setAttribute('aria-label', `锁定底模：${item.display.name}`)
          const card = element('div', 'v2c-modelCard')
          card.dataset.role = 'inlineBaseCandidate'
          card.dataset.modelId = item.record.id
          card.dataset.available = String(item.display.profile.available)
          card.tabIndex = 0
          card.title = inlineDescription(item.display)
          card.append(inlineModelMain(item.display), lockButton, inlineTooltip(item.display))
          list.append(card)
        }
        baseSection.append(list)
      } else if (!snap.loading) {
        baseSection.append(element(
          'p',
          'v2c-inlineModelsEmpty',
          snap.records.length ? '当前架构暂无可选底模。' : '模型档案尚未载入；请先在模型档案库中建立档案。',
        ))
      }
      children.push(baseSection)

      const loraSection = element('div', 'v2c-inlineModelsSection')
      loraSection.append(element(
        'h4',
        'v2c-inlineModelsSectionTitle',
        inlineMode === 'semi' ? '已选 LoRA 与同架构建议' : '已选 LoRA 与同架构候选',
      ))
      if (snap.loras.length) {
        const selected = element('div', 'v2c-selectedList')
        selected.dataset.role = 'inlineSelectedList'
        snap.loras.forEach((entry, index) => selected.append(inlineSelectedLora(entry, index, snap)))
        loraSection.append(selected)
      } else {
        loraSection.append(element(
          'p',
          'v2c-inlineModelsEmpty',
          inlineMode === 'semi'
            ? '尚未应用建议 LoRA；点击下方“应用”后才会加入。'
            : '尚未添加 LoRA。',
        ))
      }
      if (!snap.base) {
        loraSection.append(element(
          'p',
          'v2c-inlineModelsEmpty',
          snap.loras.length
            ? '当前只有 LoRA 锁定，请补充同架构底模；否则无法提交。'
            : '请先锁定底模，再添加同架构 LoRA。',
        ))
      } else if (snap.records.length) {
        const selectedIds = new Set(snap.loras.map(item => String(item.lora?.id || '')))
        const candidates = []
        for (let index = 0; index < snap.records.length; index += 1) {
          const record = snap.records[index]
          let display
          try { display = inlineModelDisplay(record, index) } catch { continue }
          if (display.profile.kind !== 'lora' || display.profile.family !== snap.base.family) continue
          if (selectedIds.has(display.profile.id)) continue
          let compatible = { blocking: true, label: '不可绑定候选' }
          try { compatible = compatibility(record, snap.base) } catch {}
          const valid = candidateOf(record)?.kind === 'lora' && compatible.blocking !== true
          let reason = ''
          if (!valid) {
            reason = !display.profile.available
              ? '不可用'
              : compatible.blocking ? compatible.label : '受保护加速件或版本未确认'
          }
          candidates.push({ record, display, valid, reason })
        }
        candidates.sort((left, right) => Number(!left.valid) - Number(!right.valid))
        if (candidates.length) {
          const list = element('div', 'v2c-modelList v2c-modelList--loras')
          list.dataset.role = inlineMode === 'semi' ? 'inlineSuggestions' : 'inlineLoraCandidates'
          for (const item of candidates) {
            const actionLabel = inlineMode === 'semi' ? '应用' : '+ 添加'
            const addButton = buttonElement(item.valid ? actionLabel : '不可添加', 'v2c-inlineModelAction', () => {
              if (item.valid) actInline(() => snap.archive.lock?.('lora', item.record.id))
            })
            addButton.dataset.action = inlineMode === 'semi' ? 'inlineApplyLora' : 'inlineAddLora'
            addButton.dataset.modelId = item.record.id
            addButton.disabled = !item.valid
            if (!item.valid) addButton.title = item.reason
            addButton.setAttribute('aria-label', `${actionLabel} LoRA：${item.display.name}`)
            const card = element('div', 'v2c-modelCard')
            card.dataset.role = inlineMode === 'semi' ? 'inlineSuggestion' : 'inlineLoraCandidate'
            card.dataset.modelId = item.record.id
            card.dataset.available = String(item.display.profile.available)
            card.tabIndex = 0
            card.title = inlineDescription(item.display)
            const main = inlineModelMain(item.display)
            if (!item.valid) main.append(element('small', 'v2c-modelMeta v2c-modelMeta--warn', item.reason))
            card.append(main, addButton, inlineTooltip(item.display))
            list.append(card)
          }
          loraSection.append(list)
        } else if (!snap.loading) {
          loraSection.append(element(
            'p',
            'v2c-inlineModelsEmpty',
            inlineMode === 'semi' ? '当前底模架构暂无更多可用建议 LoRA。' : '当前底模架构暂无更多可用 LoRA。',
          ))
        }
      }
      children.push(loraSection)
    }

    inlinePanel.replaceChildren(...children)
    renderInlineMeta()
  }

  function detachInlineArchive() {
    if (inlineUnsubscribe) {
      try { inlineUnsubscribe() } catch {}
    }
    inlineUnsubscribe = null
    inlineArchive = null
  }

  function ensureInlineModels() {
    if (destroyed) return null
    const archive = currentOptions.modelArchive
    if (!archive) {
      detachInlineArchive()
      if (inlineRoot && typeof inlineRoot.remove === 'function') inlineRoot.remove()
      inlineRoot = null
      inlinePanel = null
      inlineSummaryState = null
      inlineNotice = null
      inlineCreated = false
      return null
    }
    if (inlineArchive !== archive) {
      detachInlineArchive()
      inlineArchive = archive
      if (typeof archive.subscribe === 'function') {
        const unsubscribe = archive.subscribe(() => {
          if (destroyed) return
          if (inlineStrengthEditing) renderInlineMeta()
          else renderInline()
        })
        if (typeof unsubscribe === 'function') inlineUnsubscribe = unsubscribe
      }
    }
    if (!inlineRoot) {
      inlineRoot = element('details', 'v2c-inlineModels')
      inlineRoot.id = 'v2cInlineModels'
      inlineRoot.dataset.role = 'inlineModels'
      inlineRoot.open = false
      const summary = element('summary', 'v2c-inlineModelsSummary')
      summary.append(element('span', 'v2c-inlineModelsTitle', '模型选择'))
      inlineSummaryState = element('span', 'v2c-inlineModelsState', '自动 · 沿用工作流自动选择')
      inlineSummaryState.dataset.role = 'inlineSummary'
      summary.append(inlineSummaryState)
      inlinePanel = element('div', 'v2c-inlineModelsPanel')
      inlinePanel.dataset.role = 'inlineModelsPanel'
      inlineRoot.append(summary, inlinePanel)
      const editor = document.getElementById?.('editor')
      const anchor = document.getElementById?.('modelArchiveEntry')
      if (anchor?.parentNode && typeof anchor.parentNode.insertBefore === 'function') {
        anchor.parentNode.insertBefore(inlineRoot, anchor.nextSibling || null)
      } else if (editor && typeof editor.insertBefore === 'function') {
        editor.insertBefore(inlineRoot, document.getElementById?.('lora') || null)
      } else if (editor && typeof editor.append === 'function') {
        editor.append(inlineRoot)
      } else if (document.body && typeof document.body.append === 'function') {
        document.body.append(inlineRoot)
      }
      inlineCreated = true
    }
    const snap = inlineSnapshot()
    if (snap && inlineMode === 'auto' && snap.hasLock) inlineMode = snap.loras.length ? 'manual' : 'semi'
    renderInline()
    return inlineRoot
  }

  presetSelect.onchange = () => {
    const preset = CANVAS_PRESETS.find(item => item.id === presetSelect.value)
    if (!preset) return
    widthInput.value = String(preset.width)
    heightInput.value = String(preset.height)
    updateLocalView()
  }
  widthInput.oninput = updateLocalView
  heightInput.oninput = updateLocalView
  stepsInput.oninput = updateLocalView

  function bindButton(target) {
    if (!target) return null
    target.onclick = open
    target.setAttribute?.('aria-haspopup', 'dialog')
    return target
  }

  function resolveButton(target) {
    if (target) {
      createdButton = null
      return bindButton(target)
    }
    const existing = document.getElementById?.('v2-create-open')
    if (existing) {
      createdButton = null
      return bindButton(existing)
    }
    const parent = document.getElementById?.('v2Tools')
      || document.getElementById?.('modelArchiveEntry')
      || document.querySelector?.('body>header')
      || document.body
    if (!parent) return null
    const button = buttonElement('画幅与另存', 'v2c-entry', () => open())
    button.id = 'v2-create-open'
    button.setAttribute('aria-haspopup', 'dialog')
    parent.append(button)
    createdButton = button
    return button
  }

  let button = resolveButton(currentOptions.button)
  const mount = document.body || document.documentElement
  if (mount && typeof mount.append === 'function') mount.append(dialog)

  function open() {
    if (destroyed) return false
    syncFromApp()
    if (!dialog.open) {
      try {
        if (typeof dialog.showModal === 'function') dialog.showModal()
        else dialog.open = true
      } catch { dialog.open = true }
    }
    if (typeof nameInput.focus === 'function') nameInput.focus()
    return true
  }

  function close() {
    if (!dialog.open) return true
    try {
      if (typeof dialog.close === 'function') dialog.close()
      else dialog.open = false
    } catch { dialog.open = false }
    return true
  }

  const workflowSelect = document.getElementById?.('model')
  const onWorkflowChange = () => {
    syncFromApp()
    if (inlineRoot) renderInline()
  }
  if (workflowSelect?.addEventListener) workflowSelect.addEventListener('change', onWorkflowChange)

  function update(nextOptions = {}) {
    if (destroyed) return
    currentOptions = { ...currentOptions, ...nextOptions }
    if (nextOptions.button && nextOptions.button !== button) {
      button = bindButton(nextOptions.button)
      createdButton = null
    }
    if (dialog.open) syncFromApp()
    if ('modelArchive' in nextOptions) ensureInlineModels()
    else if (currentOptions.modelArchive) renderInline()
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    detachInlineArchive()
    if (inlineCreated && inlineRoot && typeof inlineRoot.remove === 'function') inlineRoot.remove()
    inlineRoot = null
    inlinePanel = null
    inlineSummaryState = null
    inlineNotice = null
    inlineCreated = false
    if (workflowSelect?.removeEventListener) workflowSelect.removeEventListener('change', onWorkflowChange)
    if (button) button.onclick = null
    if (createdButton && typeof createdButton.remove === 'function') createdButton.remove()
    if (typeof dialog.remove === 'function') dialog.remove()
    else dialog.parentNode?.removeChild?.(dialog)
    instances.delete(document)
  }

  const controller = {
    open,
    close,
    refresh: syncFromApp,
    destroy,
    element: dialog,
    get button() { return button },
    applyToWorkflow,
    checkPrompt,
    saveWorkflow,
    syncFromApp,
    update,
    state: () => ({
      workflowId: getWorkflowId(),
      render: (() => { try { return localRender() } catch { return {} } })(),
      capabilities: workflowCapabilities(findEntry()),
      open: dialog.open === true,
      saving,
      checking,
      modelMode: inlineMode,
      inlineModels: Boolean(inlineRoot),
      inlineOpen: inlineRoot?.open === true,
    }),
  }
  instances.set(document, controller)
  ensureInlineModels()
  return controller
}
