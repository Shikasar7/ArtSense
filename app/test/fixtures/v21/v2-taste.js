const SCOPE_LABELS = Object.freeze({
  project: '项目',
  topic: '题材',
  technical: '技术质量',
  personal: '用户偏好',
})
const POLARITY_LABELS = Object.freeze({
  prefer: '偏好采用',
  avoid: '偏好避免',
})
const EVIDENCE_LABELS = Object.freeze({
  user: '用户明确反馈',
  'explicit-review': '作品明确反馈',
  'explicit-request': '明确创作要求',
})
const DEFAULT_PHRASES = Object.freeze([
  '胶片质感',
  '暖色胶片',
  '低饱和',
  '高对比',
  '柔和侧光',
  '自然光影',
  '柔光',
  '逆光轮廓',
  '冷色调',
  '暖色调',
  '浅景深',
  '清晰主体',
  '对称构图',
  '留白构图',
  '居中构图',
  '细节清晰',
  '真实肤质',
  '写实质感',
  '自然肤色',
  '电影感',
])
const MAX_SKILL_FILE_BYTES = 64 * 1024
const MAX_SUGGESTIONS = 3

export function safeTasteText(value, max = 400) {
  const limit = Number.isSafeInteger(max) && max > 0 ? max : 400
  let text = String(value ?? '')
  text = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
  text = text.replace(/\b(?:https?|ftp|file|data|javascript|vbscript):(?:\/\/)?[^\s"'<>]+/gi, '[链接已隐藏]')
  text = text.replace(/\bwww\.[^\s"'<>]+/gi, '[链接已隐藏]')
  text = text.replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s"'<>|，。；;：:]*/g, '[路径已隐藏]')
  text = text.replace(/(^|[\s"'(\[:：,，;；=])\/(?:[^\s"'<>/]+\/)+[^\s"'<>|，。；;：:]*/g, '$1[路径已隐藏]')
  text = text.replace(/\b(?:bearer|authorization)\b\s*[:=]?\s*[^\s,;]+/gi, '[凭据已隐藏]')
  text = text.replace(/\b(?:token|secret|password|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '[凭据已隐藏]')
  text = text.replace(/\s+/g, ' ').trim()
  if (text.length > limit) text = text.slice(0, Math.max(0, limit - 1)) + '…'
  return text
}

export function appendTastePhrases(prompt, phrases) {
  const original = typeof prompt === 'string' ? prompt : ''
  const added = []
  for (const item of Array.isArray(phrases) ? phrases.slice(0, MAX_SUGGESTIONS) : []) {
    const phrase = typeof item === 'string' ? item.normalize('NFC').trim() : ''
    if (!phrase || phrase.length > 40) continue
    if (original.toLowerCase().includes(phrase.toLowerCase()) || added.some(existing => existing === phrase)) continue
    added.push(phrase)
  }
  if (!added.length) return { text: original, added: [] }
  const clause = '审美补充：' + added.join('，')
  return {
    text: original.trim() ? original.replace(/\s+$/, '') + '；' + clause : clause,
    added,
  }
}

function filenameOf(value) {
  const raw = typeof value === 'string' ? value : ''
  return raw.replace(/^.*[\\/]/, '').trim()
}

function extensionOf(filename) {
  const match = /\.([a-z0-9]+)$/i.exec(filename)
  return match ? match[1].toLowerCase() : ''
}

function encodeBase64(bytes) {
  if (typeof btoa === 'function') {
    let binary = ''
    const chunk = 0x8000
    for (let offset = 0; offset < bytes.length; offset += chunk) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
    }
    return btoa(binary)
  }
  if (typeof Buffer === 'function') return Buffer.from(bytes).toString('base64')
  throw Error('当前环境无法编码压缩包')
}

export async function readFileForTaste(file) {
  if (!file || typeof file !== 'object') throw Error('请选择 Skill 文件')
  const safeName = filenameOf(file.name)
  const extension = extensionOf(safeName)
  if (!['zip', 'md', 'markdown', 'txt'].includes(extension)) {
    throw Error('Skill 仅支持 .zip、.md、.markdown 或 .txt 文件')
  }
  if (Number.isFinite(file.size) && file.size > MAX_SKILL_FILE_BYTES) {
    throw Error('Skill 文件不能超过 64 KB')
  }
  if (extension === 'zip') {
    if (typeof file.arrayBuffer !== 'function') throw Error('当前浏览器无法读取压缩包')
    const arrayBuffer = await file.arrayBuffer()
    const bytes = new Uint8Array(arrayBuffer)
    if (!bytes.length || bytes.length > MAX_SKILL_FILE_BYTES) throw Error('Skill 压缩包不能超过 64 KB')
    return { filename: safeName, archiveBase64: encodeBase64(bytes) }
  }
  if (typeof file.text !== 'function') throw Error('当前浏览器无法读取 Skill 文本')
  const content = await file.text()
  const byteLength = typeof TextEncoder === 'function'
    ? new TextEncoder().encode(content).length
    : content.length
  if (!content.trim() || byteLength > MAX_SKILL_FILE_BYTES) throw Error('Skill 文本需在 64 KB 以内且不能为空')
  return { filename: safeName, content }
}

function dispatchInput(input) {
  if (!input || typeof input.dispatchEvent !== 'function') return
  const EventCtor = globalThis.Event
  if (typeof EventCtor === 'function') {
    input.dispatchEvent(new EventCtor('input', { bubbles: true }))
  } else {
    input.dispatchEvent({ type: 'input', target: input, bubbles: true })
  }
}

export function init({ api, button, catalog, submit, references } = {}) {
  if (typeof api !== 'function') throw new TypeError('提示与偏好面板需要 api 函数')
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    throw new TypeError('提示与偏好面板需要浏览器 DOM')
  }

  if (document.head && typeof document.head.append === 'function' && typeof document.querySelector === 'function'
    && !document.querySelector('link[href="v2-taste.css"],link[href$="/v2-taste.css"]')) {
    const style = document.createElement('link')
    style.rel = 'stylesheet'
    style.href = 'v2-taste.css'
    document.head.append(style)
  }

  const make = (tag, className = '', text = '') => {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text) node.textContent = text
    return node
  }
  const makeButton = (label, className, key, handler) => {
    const node = make('button', className, label)
    node.type = 'button'
    if (key) node.dataset.v2taste = key
    if (typeof handler === 'function') node.onclick = handler
    return node
  }
  const makeOption = (value, label) => {
    const node = make('option', '', label)
    node.value = value
    return node
  }
  const makeField = (labelText, control, hintText = '') => {
    const label = make('label', 'v2taste-field')
    const heading = make('span', 'v2taste-label', labelText)
    label.append(heading, control)
    if (hintText) label.append(make('small', 'v2taste-hint', hintText))
    return label
  }
  const dialog = make('dialog', 'v2taste-dialog')
  dialog.setAttribute?.('aria-labelledby', 'v2taste-title')
  const shell = make('div', 'v2taste-shell')
  const header = make('header', 'v2taste-head')
  const headingBox = make('div', 'v2taste-heading')
  const title = make('h2', 'v2taste-title', '提示技能与个人审美')
  title.id = 'v2taste-title'
  headingBox.append(
    title,
    make('p', 'v2taste-subtitle', '只从明确反馈与短白名单生成可撤回建议；Skill 仅提取提示规则，不执行包内命令。'),
  )
  const headerActions = make('div', 'v2taste-head-actions')
  const refreshButton = makeButton('刷新', 'v2taste-secondary', 'refresh')
  const closeButton = makeButton('关闭 ×', 'v2taste-secondary', 'close')
  headerActions.append(refreshButton, closeButton)
  header.append(headingBox, headerActions)
  const noticeNode = make('p', 'v2taste-notice', '')
  noticeNode.dataset.v2taste = 'status'
  noticeNode.setAttribute?.('role', 'status')
  noticeNode.setAttribute?.('aria-live', 'polite')

  const body = make('div', 'v2taste-body')

  const suggestionCard = make('section', 'v2taste-card v2taste-suggestion-card')
  suggestionCard.append(
    make('h3', 'v2taste-section-title', '计划建议'),
    make('p', 'v2taste-section-note', '打开面板会读取当前提示词并主动生成建议。导入的 Skill 规则只作候选，需用户确认成明确偏好后才会用于自动预检追加。'),
  )
  const contextGrid = make('div', 'v2taste-grid v2taste-grid--two')
  const projectInput = make('input', 'v2taste-input')
  projectInput.dataset.v2taste = 'project'
  projectInput.maxLength = 96
  projectInput.placeholder = '当前项目，例如 studio'
  const topicInput = make('input', 'v2taste-input')
  topicInput.dataset.v2taste = 'topic'
  topicInput.maxLength = 96
  topicInput.placeholder = '题材或类别（可选）'
  contextGrid.append(
    makeField('项目', projectInput),
    makeField('题材', topicInput),
  )
  const promptInput = make('textarea', 'v2taste-textarea')
  promptInput.dataset.v2taste = 'prompt'
  promptInput.rows = 4
  promptInput.maxLength = 8000
  promptInput.placeholder = '读取当前创作提示词，或在此粘贴需要分析的提示词'
  const promptField = makeField('当前提示词', promptInput, '用户明确输入优先：已包含、被否定或要求保留原提示词的短语不会被追加。')

  const optionRow = make('div', 'v2taste-option-row')
  const requestIgnoreLabel = make('label', 'v2taste-check')
  const requestIgnoreInput = make('input')
  requestIgnoreInput.type = 'checkbox'
  requestIgnoreInput.dataset.v2taste = 'requestIgnore'
  requestIgnoreLabel.append(requestIgnoreInput, make('span', '', '本次忽略记忆'))
  const useAiLabel = make('label', 'v2taste-check')
  const useAiInput = make('input')
  useAiInput.type = 'checkbox'
  useAiInput.dataset.v2taste = 'useAi'
  useAiLabel.append(useAiInput, make('span', '', '使用创作 AI 从本地候选中筛选（先确认外发）'))
  optionRow.append(requestIgnoreLabel, useAiLabel)
  const aiStatus = make('p', 'v2taste-hint', '')
  aiStatus.dataset.v2taste = 'aiStatus'

  const suggestionActions = make('div', 'v2taste-actions')
  const suggestButton = makeButton('分析当前提示词', 'v2taste-primary', 'suggest')
  const applyButton = makeButton('写入当前创作提示词', 'v2taste-secondary', 'applySuggestions')
  suggestionActions.append(suggestButton, applyButton)
  const suggestMeta = make('p', 'v2taste-meta', '')
  suggestMeta.dataset.v2taste = 'suggestMeta'
  const suggestionsHost = make('div', 'v2taste-list')
  suggestionsHost.dataset.v2taste = 'suggestions'
  const skillCandidatesHost = make('div', 'v2taste-skill-candidates')
  skillCandidatesHost.dataset.v2taste = 'skillCandidates'
  suggestionCard.append(
    contextGrid,
    promptField,
    optionRow,
    aiStatus,
    suggestionActions,
    suggestMeta,
    suggestionsHost,
    skillCandidatesHost,
  )
  body.append(suggestionCard)

  const columns = make('div', 'v2taste-columns')

  const preferenceCard = make('section', 'v2taste-card')
  preferenceCard.append(
    make('h3', 'v2taste-section-title', '明确偏好'),
    make('p', 'v2taste-section-note', '偏好只来自用户明确反馈，不采用机器评分或 AI 推断。项目、题材、技术质量和用户偏好分别记录。'),
  )
  const preferenceGrid = make('div', 'v2taste-grid v2taste-grid--two')
  const scopeSelect = make('select', 'v2taste-select')
  scopeSelect.dataset.v2taste = 'scope'
  for (const [value, label] of Object.entries(SCOPE_LABELS)) scopeSelect.append(makeOption(value, label))
  scopeSelect.value = 'project'
  const phraseSelect = make('select', 'v2taste-select')
  phraseSelect.dataset.v2taste = 'phrase'
  const polaritySelect = make('select', 'v2taste-select')
  polaritySelect.dataset.v2taste = 'polarity'
  for (const [value, label] of Object.entries(POLARITY_LABELS)) polaritySelect.append(makeOption(value, label))
  polaritySelect.value = 'prefer'
  const prefProjectInput = make('input', 'v2taste-input')
  prefProjectInput.dataset.v2taste = 'prefProject'
  prefProjectInput.maxLength = 96
  prefProjectInput.placeholder = '仅项目范围需要'
  const prefProjectField = makeField('适用项目', prefProjectInput)
  const prefTopicInput = make('input', 'v2taste-input')
  prefTopicInput.dataset.v2taste = 'prefTopic'
  prefTopicInput.maxLength = 96
  prefTopicInput.placeholder = '仅题材范围需要'
  const prefTopicField = makeField('适用题材', prefTopicInput)
  const evidenceSourceSelect = make('select', 'v2taste-select')
  evidenceSourceSelect.dataset.v2taste = 'evidenceSource'
  for (const [value, label] of Object.entries(EVIDENCE_LABELS)) evidenceSourceSelect.append(makeOption(value, label))
  evidenceSourceSelect.value = 'user'
  const skillSelect = make('select', 'v2taste-select')
  skillSelect.dataset.v2taste = 'skillId'
  preferenceGrid.append(
    makeField('作用范围', scopeSelect),
    makeField('白名单短语', phraseSelect),
    makeField('偏好方向', polaritySelect),
    makeField('反馈来源', evidenceSourceSelect),
    prefProjectField,
    prefTopicField,
    makeField('关联 Skill 版本（可选）', skillSelect),
  )
  const evidenceInput = make('textarea', 'v2taste-textarea')
  evidenceInput.dataset.v2taste = 'evidenceText'
  evidenceInput.rows = 2
  evidenceInput.maxLength = 240
  evidenceInput.placeholder = '例如：我明确希望这组作品保持柔和侧光和低饱和'
  const noteInput = make('input', 'v2taste-input')
  noteInput.dataset.v2taste = 'note'
  noteInput.maxLength = 240
  noteInput.placeholder = '可选说明，便于以后解释和核对'
  const addPreferenceButton = makeButton('记录明确偏好', 'v2taste-primary', 'addPreference')
  const preferenceActions = make('div', 'v2taste-actions')
  preferenceActions.append(addPreferenceButton)
  const preferencesHost = make('div', 'v2taste-list')
  preferencesHost.dataset.v2taste = 'preferences'
  preferenceCard.append(
    preferenceGrid,
    makeField('明确反馈依据（必填）', evidenceInput, '拒绝机器推断；依据会随记录保存，用于解释可追溯。'),
    makeField('补充说明（可选）', noteInput),
    preferenceActions,
    preferencesHost,
  )

  const skillCard = make('section', 'v2taste-card')
  skillCard.append(
    make('h3', 'v2taste-section-title', '提示 Skill 安全导入'),
    make('p', 'v2taste-section-note', '按名称与版本关联。支持 .zip、.md、.markdown 或 .txt，最大 64 KB；只读取 SKILL.md 提取提示规则，不执行脚本或包内指令。'),
  )
  const skillGrid = make('div', 'v2taste-grid v2taste-grid--two')
  const skillNameInput = make('input', 'v2taste-input')
  skillNameInput.dataset.v2taste = 'skillName'
  skillNameInput.maxLength = 64
  skillNameInput.placeholder = '例如：电影感人像规则'
  const skillVersionInput = make('input', 'v2taste-input')
  skillVersionInput.dataset.v2taste = 'skillVersion'
  skillVersionInput.maxLength = 32
  skillVersionInput.value = '1.0.0'
  skillVersionInput.placeholder = '1.0.0'
  const skillAuthorInput = make('input', 'v2taste-input')
  skillAuthorInput.dataset.v2taste = 'skillAuthor'
  skillAuthorInput.maxLength = 64
  skillAuthorInput.placeholder = '可选'
  skillGrid.append(
    makeField('Skill 名称', skillNameInput),
    makeField('版本', skillVersionInput, '同版本不同内容会被拒绝，请发布新版本号。'),
    makeField('作者（可选）', skillAuthorInput),
  )
  const skillFileInput = make('input', 'v2taste-file')
  skillFileInput.type = 'file'
  skillFileInput.accept = '.zip,.md,.markdown,.txt'
  skillFileInput.dataset.v2taste = 'skillFile'
  const skillContentInput = make('textarea', 'v2taste-textarea')
  skillContentInput.dataset.v2taste = 'skillContent'
  skillContentInput.rows = 4
  skillContentInput.maxLength = 64000
  skillContentInput.placeholder = '或直接粘贴 SKILL.md / Markdown 提示规则'
  const importSkillButton = makeButton('安全导入 Skill', 'v2taste-primary', 'importSkill')
  const skillActions = make('div', 'v2taste-actions')
  skillActions.append(importSkillButton)
  const skillsHost = make('div', 'v2taste-list')
  skillsHost.dataset.v2taste = 'skills'
  skillCard.append(
    skillGrid,
    makeField('选择 Skill 文件', skillFileInput),
    makeField('粘贴规则文本（与文件二选一）', skillContentInput),
    skillActions,
    skillsHost,
  )
  columns.append(preferenceCard, skillCard)
  body.append(columns)

  const footer = make('footer', 'v2taste-foot')
  const footerOps = make('div', 'v2taste-foot-actions')
  const ignoreMemoryLabel = make('label', 'v2taste-check')
  const ignoreMemoryInput = make('input')
  ignoreMemoryInput.type = 'checkbox'
  ignoreMemoryInput.dataset.v2taste = 'ignoreMemory'
  ignoreMemoryLabel.append(ignoreMemoryInput, make('span', '', '全局忽略偏好记忆（不删除记录，只停用预检追加）'))
  const saveSettingsButton = makeButton('保存忽略设置', 'v2taste-secondary', 'saveSettings')
  footerOps.append(ignoreMemoryLabel, saveSettingsButton)
  footer.append(
    footerOps,
    make('p', 'v2taste-foot-note', '偏好与 Skill 仅保存在本机固定数据文件中；不联网、不执行命令，也不会自动更改模型、权重或机器评价。'),
  )

  shell.append(header, noticeNode, body, footer)
  dialog.append(shell)
  document.body.append(dialog)

  const state = {
    destroyed: false,
    busy: '',
    token: 0,
    loaded: false,
    data: null,
    phrases: [...DEFAULT_PHRASES],
    skills: [],
    preferences: [],
    conflicts: [],
    skillCandidates: [],
    suggestions: [],
    selected: new Set(),
    selectedIntent: new Map(),
    aiReady: false,
    storedIgnore: false,
    settingsDirty: false,
    suggestMeta: '',
    pagePromptSnapshot: null,
  }

  function currentPagePrompt() {
    if (typeof document.getElementById !== 'function') return null
    return document.getElementById('prompt')
  }

  function setNotice(message, isError = false) {
    const text = message ? safeTasteText(message, 500) : ''
    noticeNode.textContent = text
    noticeNode.dataset.tone = isError ? 'error' : text ? 'info' : ''
  }

  function setBusy(next) {
    state.busy = next || ''
    updateButtons()
  }

  function updateButtons() {
    const locked = state.destroyed || Boolean(state.busy)
    refreshButton.disabled = locked
    suggestButton.disabled = locked || !promptInput.value.trim()
    applyButton.disabled = locked || state.selected.size === 0 || !currentPagePrompt()
    addPreferenceButton.disabled = locked
    importSkillButton.disabled = locked
    saveSettingsButton.disabled = locked
    useAiInput.disabled = locked || !state.aiReady
  }

  function readReply(reply) {
    if (!reply || typeof reply !== 'object') throw Error('偏好服务返回格式无效')
    if (reply.ok === false) throw Error(reply.message || '操作未完成，请稍后重试')
    return reply
  }

  async function callTaste(body) {
    return readReply(await api('v2-taste', body))
  }

  function fillSelect(select, options, value) {
    const previous = value ?? select.value
    select.replaceChildren?.()
    if (Array.isArray(select.children) && typeof select.replaceChildren !== 'function') select.children.length = 0
    for (const option of options) select.append(makeOption(option.value, option.label))
    if (options.some(option => option.value === previous)) select.value = previous
    else if (options.length) select.value = options[0].value
  }

  function renderPhraseSelect() {
    const previous = phraseSelect.value
    fillSelect(phraseSelect, state.phrases.map(phrase => ({ value: phrase, label: phrase })), previous)
  }

  function renderSkillSelect() {
    const previous = skillSelect.value
    const options = [{ value: '', label: '不关联 Skill' }]
    for (const skill of state.skills) {
      options.push({
        value: skill.id,
        label: `${skill.name} · v${skill.version}`,
      })
    }
    fillSelect(skillSelect, options, previous)
  }

  function syncPreferenceScopeFields() {
    const scope = scopeSelect.value || 'project'
    prefProjectField.hidden = scope !== 'project'
    prefTopicField.hidden = scope !== 'topic'
    if (scope === 'project' && !prefProjectInput.value) prefProjectInput.value = projectInput.value.trim()
    if (scope === 'topic' && !prefTopicInput.value) prefTopicInput.value = topicInput.value.trim()
  }

  function renderSuggestions() {
    suggestionsHost.replaceChildren?.()
    if (Array.isArray(suggestionsHost.children) && typeof suggestionsHost.replaceChildren !== 'function') {
      suggestionsHost.children.length = 0
    }
    if (!state.suggestions.length) {
      suggestionsHost.append(make('p', 'v2taste-empty', '尚无建议。分析当前提示词后，只会展示有明确证据且在短白名单内的短语。'))
      applyButton.disabled = true
      return
    }
    for (const suggestion of state.suggestions) {
      const card = make('article', 'v2taste-suggestion')
      const top = make('div', 'v2taste-item-head')
      const checkLabel = make('label', 'v2taste-check v2taste-suggestion-check')
      const check = make('input')
      check.type = 'checkbox'
      check.checked = state.selected.has(suggestion.id)
      check.dataset.v2taste = 'suggestionCheck'
      check.dataset.id = suggestion.id
      check.onchange = () => {
        if (check.checked) {
          if (state.selected.size >= MAX_SUGGESTIONS) {
            check.checked = false
            setNotice(`一次最多写入 ${MAX_SUGGESTIONS} 条建议。`, true)
            return
          }
          state.selected.add(suggestion.id)
        } else {
          state.selected.delete(suggestion.id)
        }
        updateButtons()
      }
      checkLabel.append(check, make('strong', 'v2taste-phrase', suggestion.phrase))
      top.append(
        checkLabel,
        make('span', 'v2taste-badge', suggestion.scopeLabel || SCOPE_LABELS[suggestion.scope] || '偏好'),
        make('span', 'v2taste-badge v2taste-badge--accent', suggestion.polarityLabel || '偏好采用'),
      )
      card.append(top)
      card.append(make('p', 'v2taste-item-reason', safeTasteText(suggestion.reason, 400)))
      if (Array.isArray(suggestion.evidence)) {
        const evidenceList = make('div', 'v2taste-evidence-list')
        for (const item of suggestion.evidence.slice(0, 3)) {
          const line = make('small', 'v2taste-evidence-line')
          const source = item.evidenceLabel || EVIDENCE_LABELS[item.evidenceSource] || '明确反馈'
          const skill = item.skill ? ` · Skill「${safeTasteText(item.skill.name, 48)}」v${safeTasteText(item.skill.version, 20)}` : ''
          line.textContent = `${source}：${safeTasteText(item.evidenceText, 140)}${skill}`
          evidenceList.append(line)
        }
        if (evidenceList.children.length) card.append(evidenceList)
      }
      if (suggestion.overriddenCount > 0) {
        card.append(make('small', 'v2taste-hint', `已按作用层优先级覆盖 ${suggestion.overriddenCount} 条较低层记录。`))
      }
      suggestionsHost.append(card)
    }
    applyButton.disabled = state.busy || state.selected.size === 0 || !currentPagePrompt()
  }

  function renderConflicts() {
    if (!Array.isArray(state.conflicts) || !state.conflicts.length) return
    const box = make('section', 'v2taste-conflict-box')
    box.append(make('strong', '', `同层偏好冲突 ${state.conflicts.length}`))
    for (const conflict of state.conflicts.slice(0, 6)) {
      const scope = conflict.scopeLabel || SCOPE_LABELS[conflict.scope] || '作用层'
      const target = conflict.target ? `「${safeTasteText(conflict.target, 60)}」` : ''
      box.append(make('p', '', `${scope}${target} · ${conflict.phrase}：${safeTasteText(conflict.reason || '存在相反记录，未自动追加', 160)}`))
    }
    suggestionsHost.append(box)
  }

  function renderSkillCandidates() {
    skillCandidatesHost.replaceChildren?.()
    if (Array.isArray(skillCandidatesHost.children) && typeof skillCandidatesHost.replaceChildren !== 'function') {
      skillCandidatesHost.children.length = 0
    }
    if (!state.skillCandidates.length) return
    const details = make('details', 'v2taste-details')
    details.append(make('summary', '', `Skill 候选短语 ${state.skillCandidates.length} 条（不会自动追加）`))
    const list = make('div', 'v2taste-chip-list')
    for (const item of state.skillCandidates.slice(0, 16)) {
      const chip = make('span', 'v2taste-chip', `${item.phrase} · ${item.skill.name} v${item.skill.version}${item.polarity === 'avoid' ? ' · 避免' : ''}`)
      chip.title = safeTasteText(item.reason, 240)
      list.append(chip)
    }
    details.append(list)
    skillCandidatesHost.append(details)
  }

  function renderPreferences() {
    preferencesHost.replaceChildren?.()
    if (Array.isArray(preferencesHost.children) && typeof preferencesHost.replaceChildren !== 'function') {
      preferencesHost.children.length = 0
    }
    if (!state.preferences.length) {
      preferencesHost.append(make('p', 'v2taste-empty', '还没有明确偏好记录。填写明确反馈依据后保存，可随时撤回或恢复。'))
      return
    }
    for (const preference of state.preferences) {
      const card = make('article', `v2taste-preference${preference.status === 'revoked' ? ' v2taste-preference--revoked' : ''}`)
      card.dataset.v2taste = 'preferenceItem'
      card.dataset.id = preference.id
      const top = make('div', 'v2taste-item-head')
      const heading = make('div', 'v2taste-item-title')
      heading.append(make('strong', 'v2taste-phrase', preference.phrase))
      const badges = make('div', 'v2taste-badges')
      badges.append(
        make('span', 'v2taste-badge', preference.scopeLabel || SCOPE_LABELS[preference.scope] || '偏好'),
        make('span', 'v2taste-badge', preference.polarityLabel || POLARITY_LABELS[preference.polarity] || '采用'),
      )
      if (preference.conflict) badges.append(make('span', 'v2taste-badge v2taste-badge--danger', '同层冲突'))
      if (preference.status === 'revoked') badges.append(make('span', 'v2taste-badge', '已撤回'))
      top.append(heading, badges)
      card.append(top)
      const target = preference.scope === 'project'
        ? `项目：${safeTasteText(preference.project, 80)}`
        : preference.scope === 'topic'
          ? `题材：${safeTasteText(preference.topic, 80)}`
          : preference.scopeLabel || SCOPE_LABELS[preference.scope]
      card.append(make('p', 'v2taste-meta', target))
      const evidenceSource = preference.evidenceLabel || EVIDENCE_LABELS[preference.evidence?.source] || '用户明确反馈'
      const skill = preference.skill ? ` · Skill「${safeTasteText(preference.skill.name, 48)}」v${safeTasteText(preference.skill.version, 20)}` : ''
      card.append(make('p', 'v2taste-item-reason', `${evidenceSource}：${safeTasteText(preference.evidence?.text, 180)}${skill}`))
      if (preference.note) card.append(make('small', 'v2taste-hint', `说明：${safeTasteText(preference.note, 180)}`))
      const row = make('div', 'v2taste-item-actions')
      if (preference.status === 'revoked') {
        const restore = makeButton('恢复', 'v2taste-small', 'restorePreference', event => {
          event?.preventDefault?.()
          void restorePreference(preference.id)
        })
        restore.dataset.id = preference.id
        row.append(restore)
      } else {
        const revoke = makeButton('撤回（保留记录）', 'v2taste-small v2taste-small--danger', 'revokePreference', event => {
          event?.preventDefault?.()
          void revokePreference(preference.id)
        })
        revoke.dataset.id = preference.id
        row.append(revoke)
      }
      card.append(row)
      preferencesHost.append(card)
    }
  }

  function renderSkills() {
    skillsHost.replaceChildren?.()
    if (Array.isArray(skillsHost.children) && typeof skillsHost.replaceChildren !== 'function') {
      skillsHost.children.length = 0
    }
    if (!state.skills.length) {
      skillsHost.append(make('p', 'v2taste-empty', '尚未导入 Skill。导入后可按版本查看提取的提示规则。'))
      return
    }
    for (const skill of state.skills) {
      const card = make('article', 'v2taste-skill')
      card.dataset.v2taste = 'skillItem'
      card.dataset.id = skill.id
      const top = make('div', 'v2taste-item-head')
      const heading = make('div', 'v2taste-item-title')
      heading.append(
        make('strong', 'v2taste-phrase', skill.name),
        make('span', 'v2taste-badge v2taste-badge--accent', `v${skill.version}`),
      )
      top.append(heading)
      card.append(top)
      const metaParts = [`指纹 ${safeTasteText(skill.fingerprint, 64).slice(0, 12)}…`, `${skill.rules.length} 条规则`]
      if (skill.author) metaParts.push(`作者 ${safeTasteText(skill.author, 48)}`)
      card.append(make('p', 'v2taste-meta', metaParts.join(' · ')))
      const details = make('details', 'v2taste-details')
      details.append(make('summary', '', '查看提取的提示规则'))
      const list = make('ul', 'v2taste-rule-list')
      for (const rule of skill.rules.slice(0, 20)) {
        const item = make('li', 'v2taste-rule')
        item.append(
          make('span', `v2taste-badge${rule.polarity === 'avoid' ? ' v2taste-badge--danger' : ''}`, rule.polarity === 'avoid' ? '避免' : '采用'),
          make('span', '', safeTasteText(rule.text, 180)),
        )
        if (Array.isArray(rule.phrases) && rule.phrases.length) {
          item.append(make('small', 'v2taste-rule-phrases', `白名单候选：${rule.phrases.join('、')}`))
        }
        list.append(item)
      }
      details.append(list)
      card.append(details)
      for (const warning of skill.warnings || []) {
        card.append(make('small', 'v2taste-warning', safeTasteText(warning, 180)))
      }
      skillsHost.append(card)
    }
  }

  function renderAll() {
    renderPhraseSelect()
    renderSkillSelect()
    syncPreferenceScopeFields()
    renderSuggestions()
    renderConflicts()
    renderSkillCandidates()
    renderPreferences()
    renderSkills()
    aiStatus.textContent = state.aiReady
      ? '原生创作 AI 已连接；勾选后仍需逐次确认，且 AI 只能从本地候选中筛选。'
      : '原生创作 AI 未连接或尚未就绪；始终使用本地规则建议并明确标注。'
    suggestMeta.textContent = state.suggestMeta || ''
    updateButtons()
  }

  function applyBoard(result, { keepNotice = false } = {}) {
    state.data = result
    state.loaded = true
    state.phrases = Array.isArray(result.phrases) && result.phrases.length ? result.phrases.slice(0, 40) : [...DEFAULT_PHRASES]
    state.skills = Array.isArray(result.skills) ? result.skills : []
    state.preferences = Array.isArray(result.preferences) ? result.preferences : []
    state.conflicts = Array.isArray(result.conflicts) ? result.conflicts : []
    state.skillCandidates = Array.isArray(result.skillCandidates) ? result.skillCandidates : []
    state.suggestions = []
    state.selected.clear()
    state.suggestMeta = ''
    state.aiReady = result.ai?.ready === true
    state.storedIgnore = result.settings?.ignoreMemory === true
    if (!state.settingsDirty) ignoreMemoryInput.checked = state.storedIgnore
    if (!keepNotice) {
      state.suggestMeta = ''
      setNotice(result.notice || (state.aiReady
        ? '已读取偏好与 Skill。浏览器只为当前页面更新本地状态；仅在你确认时才调用创作 AI。'
        : '已读取偏好与 Skill。未连接原生创作 AI，将使用本地规则建议。'))
    }
    renderAll()
  }

  async function load({ keepNotice = false } = {}) {
    if (state.destroyed) return false
    const token = ++state.token
    setBusy('load')
    try {
      const result = await callTaste({ action: 'get' })
      if (state.destroyed || token !== state.token) return false
      applyBoard(result, { keepNotice })
      return true
    } catch (error) {
      if (state.destroyed || token !== state.token) return false
      setNotice(safeTasteText(error?.message || error, 400) || '偏好服务暂不可用', true)
      return false
    } finally {
      if (!state.destroyed && token === state.token) setBusy('')
    }
  }

  async function suggest({ confirmed = false } = {}) {
    if (state.destroyed || state.busy) return null
    const prompt = promptInput.value.trim()
    if (!prompt) {
      setNotice('请先填写或读取当前提示词，再生成建议。', true)
      return null
    }
    const wantsAi = useAiInput.checked === true && state.aiReady === true
    let allowAi = confirmed
    if (wantsAi && !allowAi) {
      const confirmFn = typeof globalThis.window?.confirm === 'function'
        ? globalThis.window.confirm.bind(globalThis.window)
        : null
      allowAi = Boolean(confirmFn && confirmFn('将把当前提示词和本地白名单候选发送给已配置的创作 AI 进行筛选。不会发送路径、历史图片或凭据；AI 不能新增白名单外短语。确认继续？'))
      if (!allowAi) {
        setNotice('已取消 AI 外发，未调用创作 AI。')
        return null
      }
    }
    const body = {
      action: 'suggest',
      prompt,
      project: projectInput.value.trim(),
      topic: topicInput.value.trim(),
      ignoreMemory: requestIgnoreInput.checked === true,
      useAi: wantsAi,
    }
    if (wantsAi) body.confirmed = allowAi
    const token = ++state.token
    setBusy('suggest')
    try {
      const result = await callTaste(body)
      if (state.destroyed || token !== state.token) return null
      state.suggestions = Array.isArray(result.suggestions) ? result.suggestions.slice(0, MAX_SUGGESTIONS) : []
      if (Array.isArray(result.conflicts) && result.conflicts.length) {
        const merged = new Map(state.conflicts.map(item => [`${item.scope}\0${item.target || ''}\0${item.phrase}`, item]))
        for (const item of result.conflicts) {
          merged.set(`${item.scope}\0${item.target || ''}\0${item.phrase}`, item)
        }
        state.conflicts = [...merged.values()]
      }
      if (Array.isArray(result.skillCandidates) && result.skillCandidates.length) {
        state.skillCandidates = result.skillCandidates
      }
      state.selected = new Set(state.suggestions.map(item => item.id))
      state.suggestMeta = result.notice
        || (state.suggestions.length
          ? `按明确证据生成 ${state.suggestions.length} 条建议；写入前可取消勾选。`
          : result.reason || '没有可追加的白名单建议。')
      setNotice(state.suggestMeta)
      renderSuggestions()
      renderConflicts()
      renderSkillCandidates()
      suggestMeta.textContent = state.suggestMeta
      return result
    } catch (error) {
      if (state.destroyed || token !== state.token) return null
      setNotice(safeTasteText(error?.message || error, 400) || '建议生成失败', true)
      return null
    } finally {
      if (!state.destroyed && token === state.token) setBusy('')
    }
  }

  function applySuggestions() {
    if (state.destroyed || state.busy) return
    const target = currentPagePrompt()
    if (!target) {
      setNotice('未找到创作页提示词输入框，无法写入。', true)
      return
    }
    const chosen = state.suggestions
      .filter(item => state.selected.has(item.id))
      .slice(0, MAX_SUGGESTIONS)
      .map(item => item.phrase)
    if (!chosen.length) {
      setNotice('请至少勾选一条白名单建议。', true)
      return
    }
    const appended = appendTastePhrases(target.value, chosen)
    if (!appended.added.length) {
      setNotice('所选短语已在原提示词中，未重复追加。')
      return
    }
    target.value = appended.text
    promptInput.value = appended.text
    state.pagePromptSnapshot = appended.text
    dispatchInput(target)
    setNotice(`已将 ${appended.added.length} 项白名单建议写入当前提示词，请继续核对。`)
    close()
  }

  async function addPreference() {
    if (state.destroyed || state.busy) return
    const scope = scopeSelect.value || 'project'
    const evidenceText = evidenceInput.value.trim()
    if (!evidenceText) {
      setNotice('请填写明确反馈依据；不会根据机器评分或 AI 推断创建偏好。', true)
      evidenceInput.focus?.()
      return
    }
    const body = {
      action: 'addPreference',
      scope,
      phrase: phraseSelect.value,
      polarity: polaritySelect.value,
      evidence: {
        source: evidenceSourceSelect.value,
        text: evidenceText,
      },
      confirmed: true,
    }
    if (scope === 'project') body.project = prefProjectInput.value.trim()
    if (scope === 'topic') body.topic = prefTopicInput.value.trim()
    if (noteInput.value.trim()) body.note = noteInput.value.trim()
    if (skillSelect.value) body.skillId = skillSelect.value
    setBusy('preference')
    try {
      const result = await callTaste(body)
      evidenceInput.value = ''
      noteInput.value = ''
      setNotice(result.message || '明确偏好已保存。')
      await load({ keepNotice: true })
    } catch (error) {
      setNotice(safeTasteText(error?.message || error, 400) || '偏好保存失败', true)
    } finally {
      if (!state.destroyed) setBusy('')
    }
  }

  async function setPreferenceState(id, restore) {
    if (state.destroyed || state.busy || !id) return
    setBusy(restore ? 'restore' : 'revoke')
    try {
      const result = await callTaste({ action: restore ? 'restorePreference' : 'revokePreference', id })
      setNotice(result.message || (restore ? '偏好已恢复。' : '偏好已撤回。'))
      await load({ keepNotice: true })
    } catch (error) {
      setNotice(safeTasteText(error?.message || error, 400) || '偏好状态更新失败', true)
    } finally {
      if (!state.destroyed) setBusy('')
    }
  }

  function revokePreference(id) {
    return setPreferenceState(id, false)
  }

  function restorePreference(id) {
    return setPreferenceState(id, true)
  }

  async function importSkill() {
    if (state.destroyed || state.busy) return
    let name = skillNameInput.value.trim()
    const version = skillVersionInput.value.trim()
    const author = skillAuthorInput.value.trim()
    let payload = null
    try {
      const selectedFile = skillFileInput.files && skillFileInput.files[0]
      if (selectedFile) {
        payload = await readFileForTaste(selectedFile)
        if (!name) name = filenameOf(selectedFile.name).replace(/\.(?:zip|md|markdown|txt)$/i, '').slice(0, 64)
      } else if (skillContentInput.value.trim()) {
        payload = { content: skillContentInput.value }
      } else {
        throw Error('请选择 Skill 文件或粘贴规则文本')
      }
    } catch (error) {
      setNotice(safeTasteText(error?.message || error, 400), true)
      return
    }
    const body = {
      action: 'importSkill',
      name,
      version,
      ...(author ? { author } : {}),
      ...(payload.content !== undefined ? { content: payload.content } : {}),
      ...(payload.archiveBase64 !== undefined ? { archiveBase64: payload.archiveBase64 } : {}),
    }
    setBusy('importSkill')
    try {
      const result = await callTaste(body)
      skillContentInput.value = ''
      if (skillFileInput && 'value' in skillFileInput) skillFileInput.value = ''
      setNotice(result.message || 'Skill 已安全导入。')
      await load({ keepNotice: true })
    } catch (error) {
      setNotice(safeTasteText(error?.message || error, 400) || 'Skill 导入失败', true)
    } finally {
      if (!state.destroyed) setBusy('')
    }
  }

  async function saveSettings() {
    if (state.destroyed || state.busy) return
    setBusy('settings')
    try {
      const result = await callTaste({ action: 'setSettings', ignoreMemory: ignoreMemoryInput.checked === true })
      state.settingsDirty = false
      state.storedIgnore = ignoreMemoryInput.checked === true
      setNotice(result.message || '忽略记忆设置已保存。')
      await load({ keepNotice: true })
    } catch (error) {
      setNotice(safeTasteText(error?.message || error, 400) || '设置保存失败', true)
    } finally {
      if (!state.destroyed) setBusy('')
    }
  }

  function prefillFromPage() {
    const pagePrompt = currentPagePrompt()
    const pagePromptValue = typeof pagePrompt?.value === 'string' ? pagePrompt.value : ''
    if (state.pagePromptSnapshot === null || pagePromptValue !== state.pagePromptSnapshot) {
      promptInput.value = pagePromptValue
      state.pagePromptSnapshot = pagePromptValue
    }
    if (!projectInput.value.trim()) {
      const pageProject = typeof document.getElementById === 'function' ? document.getElementById('project') : null
      if (typeof pageProject?.value === 'string' && pageProject.value.trim()) projectInput.value = pageProject.value.trim()
      else projectInput.value = 'studio'
    }
    if (!topicInput.value.trim()) {
      const pageCategory = typeof document.getElementById === 'function' ? document.getElementById('category') : null
      const pageTopic = typeof document.getElementById === 'function' ? document.getElementById('topic') : null
      const value = pageCategory?.value || pageTopic?.value || ''
      if (typeof value === 'string' && value.trim()) topicInput.value = value.trim()
    }
    if (!prefProjectInput.value.trim()) prefProjectInput.value = projectInput.value
    if (!prefTopicInput.value.trim()) prefTopicInput.value = topicInput.value
  }

  async function open() {
    if (state.destroyed) return
    prefillFromPage()
    if (!dialog.open) {
      try {
        if (typeof dialog.showModal === 'function') dialog.showModal()
        else dialog.open = true
      } catch {
        dialog.open = true
      }
    }
    const loaded = await load()
    if (loaded && promptInput.value.trim()) await suggest()
  }

  function close() {
    if (!dialog.open) return
    try {
      if (typeof dialog.close === 'function') dialog.close()
      else dialog.open = false
    } catch {
      dialog.open = false
    }
  }

  const runSafely = promise => Promise.resolve(promise).catch(error => {
    if (!state.destroyed) setNotice(safeTasteText(error?.message || error, 400), true)
  })
  refreshButton.onclick = () => void load()
  closeButton.onclick = close
  suggestButton.onclick = () => void suggest()
  applyButton.onclick = applySuggestions
  addPreferenceButton.onclick = () => void addPreference()
  importSkillButton.onclick = () => void importSkill()
  saveSettingsButton.onclick = () => void saveSettings()
  scopeSelect.onchange = syncPreferenceScopeFields
  ignoreMemoryInput.onchange = () => { state.settingsDirty = true }
  promptInput.oninput = updateButtons
  projectInput.oninput = () => {
    if (scopeSelect.value === 'project' && !prefProjectInput.value.trim()) prefProjectInput.value = projectInput.value
    updateButtons()
  }
  topicInput.oninput = () => {
    if (scopeSelect.value === 'topic' && !prefTopicInput.value.trim()) prefTopicInput.value = topicInput.value
    updateButtons()
  }
  dialog.onclose = () => {
    state.token += 1
    if (state.busy === 'load' || state.busy === 'suggest') setBusy('')
  }

  const previousOnClick = button?.onclick || null
  const entry = button
  function openSafely(event) {
    event?.preventDefault?.()
    return runSafely(open())
  }
  if (entry) {
    entry.__v2TastePrevious = previousOnClick
    entry.setAttribute?.('aria-haspopup', 'dialog')
    if (!entry.title) entry.title = '提示技能与个人审美：明确偏好、Skill 规则与计划建议'
    entry.onclick = openSafely
  }

  renderAll()
  setNotice('')

  function destroy() {
    if (state.destroyed) return
    state.destroyed = true
    state.token += 1
    close()
    dialog.remove?.()
    for (const node of [
      refreshButton, closeButton, suggestButton, applyButton, addPreferenceButton,
      importSkillButton, saveSettingsButton, scopeSelect, ignoreMemoryInput,
    ]) {
      if (node) node.onclick = null
    }
    scopeSelect.onchange = null
    ignoreMemoryInput.onchange = null
    promptInput.oninput = null
    projectInput.oninput = null
    topicInput.oninput = null
    if (entry) {
      entry.removeEventListener?.('click', openSafely)
      entry.onclick = previousOnClick
    }
  }

  return {
    open,
    close,
    destroy,
    refresh: () => load(),
    suggest,
    state: () => ({
      opened: Boolean(dialog.open),
      busy: state.busy,
      loaded: state.loaded,
      aiReady: state.aiReady,
      skills: state.skills.map(skill => ({ ...skill })),
      preferences: state.preferences.map(item => ({ ...item })),
      suggestions: state.suggestions.map(item => ({ ...item })),
      selected: [...state.selected],
      dialog,
      notice: noticeNode,
    }),
  }
}
