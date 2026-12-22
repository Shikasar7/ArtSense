const KIND_LABELS = Object.freeze({
  base: '底模',
  lora: 'LoRA',
  workflow: '工作流',
  skill: '专用 Skill',
})

const PLAN_LABELS = Object.freeze({
  import: '导入计划',
  archive: '归档计划',
  quarantine: '隔离计划',
  restore: '恢复计划',
  delete: '永久删除计划',
})

const CHANGE_LABELS = Object.freeze({
  new: '新增',
  missing: '缺失',
  modified: '内容变化',
  'suspected-version': '疑似版本',
  'suspected-branch': '疑似分支',
})

const INBOX_LABELS = Object.freeze({
  model: '模型文件',
  workflow: '工作流',
  skill: 'Skill',
  unsupported: '不支持',
})

function cleanMessage(value) {
  return String(value ?? '')
    .replace(/\b[a-zA-Z]:[\\/][^\s"'<>|，。；;：:]*/g, '［路径已隐藏］')
    .replace(/\\\\[^\s"'<>|，。；;：:]*/g, '［路径已隐藏］')
    .replace(/(^|[\s"'`(])\/[^\s"'<>|，。；;：:]*/g, '$1［路径已隐藏］')
    .replace(/(^|[\s"'`(])\.\.[\\/][^\s"'<>|，。；;：:]*/g, '$1［路径已隐藏］')
    .replace(/\s+/g, ' ')
    .trim()
}

function formatBytes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '大小未知'
  if (value < 1024) return `${value} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let amount = value / 1024
  let index = 0
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024
    index += 1
  }
  return `${amount >= 10 ? amount.toFixed(1) : amount.toFixed(2)} ${units[index]}`
}

function shortHash(value) {
  const text = typeof value === 'string' ? value : ''
  return text.length > 12 ? `${text.slice(0, 12)}…` : text || '无'
}

function elements(doc) {
  const make = (tag, className = '', text = '') => {
    const node = doc.createElement(tag)
    if (className) node.className = className
    if (text !== '') node.textContent = text
    return node
  }
  const button = (text, className, handler) => {
    const node = make('button', className, text)
    node.type = 'button'
    node.onclick = handler
    return node
  }
  const option = (value, label) => {
    const node = make('option', '', label)
    node.value = value
    return node
  }
  return {make, button, option}
}

function toggleClass(node, name, enabled) {
  if (!node) return
  if (node.classList && typeof node.classList.toggle === 'function') {
    node.classList.toggle(name, Boolean(enabled))
    return
  }
  const values = new Set(String(node.className || '').split(/\s+/).filter(Boolean))
  if (enabled) values.add(name)
  else values.delete(name)
  node.className = [...values].join(' ')
}

function formatTime(value) {
  if (typeof value !== 'string' || !value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

function dependencyLabel(dependency) {
  if (!dependency || typeof dependency !== 'object') return ''
  const kind = KIND_LABELS[dependency.kind] || dependency.kind || '依赖'
  const name = typeof dependency.name === 'string' ? dependency.name : ''
  return `${kind}：${name}${dependency.resolved === false ? '（缺失）' : ''}`
}

export function init({api, button, catalog, submit, references} = {}) {
  if (typeof api !== 'function') throw new TypeError('资源管理员界面需要 api 函数')
  const state = {
    activeTab: 'overview',
    apiState: null,
    inbox: [],
    busy: false,
    opened: false,
    search: '',
    kindFilter: 'all',
    selectedItem: null,
    suggestion: null,
    suggestionSource: '',
    pendingImport: null,
    detection: null,
    notice: '',
    noticeError: false,
  }

  let doc = typeof document !== 'undefined' ? document : null
  let root = null
  let panel = null
  let closeButton = null
  let noticeBar = null
  let tabButtons = new Map()
  let panels = new Map()
  let scanButton = null
  let detectButton = null
  let publicCardsButton = null
  let inboxRefreshButton = null
  let statValues = new Map()
  let summaryLine = null
  let staleBox = null
  let detectBox = null
  let changesList = null
  let inventorySearch = null
  let inventoryFilter = null
  let inventoryList = null
  let inventoryCount = null
  let inboxList = null
  let inboxCount = null
  let importBox = null
  let importTitle = null
  let importCategory = null
  let importTargetField = null
  let importTarget = null
  let importName = null
  let importConflict = null
  let importSubmit = null
  let importCancel = null
  let archiveList = null
  let archiveCount = null
  let plansList = null
  let plansCount = null
  let drawer = null
  let drawerTitle = null
  let drawerMeta = null
  let fieldTitle = null
  let fieldAuthor = null
  let fieldVersion = null
  let fieldSource = null
  let fieldNotes = null
  let fieldTriggers = null
  let suggestionBox = null
  let suggestionText = null
  let suggestionNotice = null
  let adoptButton = null
  let networkAllow = null
  let networkUrl = null
  let networkButton = null
  let verificationBox = null
  let metadataSave = null
  let metadataClose = null
  let destroyed = false
  let returnFocus = null
  let drawerReturnFocus = null
  const previousButtonClick = button && typeof button === 'object' ? button.onclick || null : null

  function makeNode(tag, className = '', text = '') {
    return elements(doc).make(tag, className, text)
  }

  function makeButton(text, className, handler) {
    return elements(doc).button(text, className, handler)
  }

  function makeOption(value, label) {
    return elements(doc).option(value, label)
  }

  function setText(node, text) {
    if (node) node.textContent = text
  }

  function setHidden(node, hidden) {
    if (node) node.hidden = Boolean(hidden)
  }

  function isVisibleNode(node) {
    if (!node) return false
    for (let current = node; current; current = current.parentNode) {
      if (current.hidden) return false
    }
    if (node.closest?.('[hidden]')) return false
    const view = doc?.defaultView || (typeof globalThis.window !== 'undefined' ? globalThis.window : null)
    if (view && typeof view.getComputedStyle === 'function') {
      try {
        const style = view.getComputedStyle(node)
        if (style.display === 'none' || style.visibility === 'hidden') return false
      } catch {}
    }
    return true
  }

  function isFocusableNode(node) {
    if (!node || node.disabled) return false
    const tag = String(node.tagName || '').toUpperCase()
    const tabIndex = node.getAttribute?.('tabindex')
    const href = node.getAttribute?.('href')
    if (tabIndex === '-1') return false
    if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(tag)) return true
    if (tag === 'A' && href !== null && href !== undefined) return true
    return tabIndex !== null && tabIndex !== undefined
  }

  function focusableIn(container) {
    if (!container) return []
    const selector = 'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
    if (typeof container.querySelectorAll === 'function') {
      return [...container.querySelectorAll(selector)].filter(isVisibleNode)
    }
    const output = []
    const visit = node => {
      for (const child of node.children || []) {
        if (isFocusableNode(child)) output.push(child)
        visit(child)
      }
    }
    visit(container)
    return output.filter(isVisibleNode)
  }

  function focusNode(node) {
    if (!node || typeof node.focus !== 'function') return false
    try {
      node.focus({preventScroll: false})
      return true
    } catch {
      try {
        node.focus()
        return true
      } catch {
        return false
      }
    }
  }

  function focusScope(scope, fallback = null) {
    const target = focusableIn(scope)[0] || fallback || scope
    if (!target) return false
    if (target === scope) {
      try { target.tabIndex = -1 } catch {}
    }
    return focusNode(target)
  }

  function scopeContains(scope, node) {
    if (!scope || !node) return false
    if (typeof scope.contains === 'function') return scope.contains(node)
    for (let current = node; current; current = current.parentNode) {
      if (current === scope) return true
    }
    return false
  }

  function setNotice(message, error = false) {
    state.notice = cleanMessage(message)
    state.noticeError = Boolean(error)
    if (!noticeBar) return
    noticeBar.textContent = state.notice
    noticeBar.hidden = !state.notice
    toggleClass(noticeBar, 'v2admin-notice--error', error)
    toggleClass(noticeBar, 'v2admin-notice--ok', !error && Boolean(state.notice))
  }

  function setBusy(busy) {
    state.busy = Boolean(busy)
    for (const node of [scanButton, detectButton, publicCardsButton, inboxRefreshButton, importSubmit, metadataSave, networkButton]) {
      if (node) node.disabled = state.busy
    }
  }

  async function run(task) {
    if (state.busy) return
    setBusy(true)
    try {
      await task()
    } catch (error) {
      setNotice(error?.message || '操作失败，请稍后重试', true)
    } finally {
      setBusy(false)
      renderPlans()
    }
  }

  function createShell() {
    root = makeNode('div', 'v2admin-overlay')
    root.hidden = true
    root.setAttribute('role', 'dialog')
    root.setAttribute('aria-modal', 'true')
    root.setAttribute('aria-label', '资源管理员')
    root.onkeydown = event => {
      if (!root || root.hidden || !event) return
      if (event.key === 'Escape') {
        event.preventDefault?.()
        event.stopPropagation?.()
        if (drawer && !drawer.hidden) closeMetadata()
        else if (!state.busy) close()
        return
      }
      if (event.key !== 'Tab') return
      const scope = drawer && !drawer.hidden ? drawer : panel
      if (!scope) return
      const items = focusableIn(scope)
      const active = doc?.activeElement || null
      const inside = scopeContains(scope, active)
      if (!items.length) {
        event.preventDefault?.()
        focusScope(scope)
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      if (!inside || (event.shiftKey && active === first) || (!event.shiftKey && active === last)) {
        event.preventDefault?.()
        focusNode(event.shiftKey ? last : first)
      }
    }
    root.onclick = event => {
      if (event?.target === root && !state.busy) close()
    }

    panel = makeNode('section', 'v2admin-panel')
    const header = makeNode('header', 'v2admin-header')
    const heading = makeNode('div', 'v2admin-heading')
    heading.append(
      makeNode('p', 'v2admin-eyebrow', 'Studio 2.0 · 本地受管资源'),
      makeNode('h2', 'v2admin-title', '资源管理员'),
      makeNode('p', 'v2admin-subtitle', '扫描清单、生成结构化计划，并在明确确认后执行导入、归档与恢复。'),
    )
    const headerActions = makeNode('div', 'v2admin-headerActions')
    const scanTop = makeButton('一键扫描更新', 'v2admin-button v2admin-button--primary', () => scanNow())
    scanTop.setAttribute('data-action', 'scan-top')
    headerActions.append(scanTop)
    publicCardsButton = makeButton('补全作者卡', 'v2admin-button', () => supplementPublicCards())
    publicCardsButton.setAttribute('data-action', 'public-cards')
    publicCardsButton.title = '仅在本次确认后，将本地缺卡模型的 SHA-256 发送到 Civitai，单次最多 10 个'
    headerActions.append(publicCardsButton)
    closeButton = makeButton('关闭', 'v2admin-button v2admin-button--ghost', () => close())
    closeButton.setAttribute('aria-label', '关闭资源管理员')
    headerActions.append(closeButton)
    header.append(heading, headerActions)

    noticeBar = makeNode('div', 'v2admin-notice')
    noticeBar.setAttribute('role', 'status')
    noticeBar.hidden = true

    const nav = makeNode('nav', 'v2admin-tabs')
    nav.setAttribute('aria-label', '资源管理员分区')
    for (const [key, label] of [
      ['overview', '资源清单'],
      ['inbox', '本地收件箱'],
      ['archive', '归档与隔离'],
      ['plans', '待确认计划'],
    ]) {
      const tab = makeButton(label, 'v2admin-tab', () => switchTab(key))
      tab.setAttribute('role', 'tab')
      tab.setAttribute('data-tab', key)
      tabButtons.set(key, tab)
      nav.append(tab)
    }

    const content = makeNode('div', 'v2admin-content')
    panels.set('overview', createOverviewPanel())
    panels.set('inbox', createInboxPanel())
    panels.set('archive', createArchivePanel())
    panels.set('plans', createPlansPanel())
    for (const node of panels.values()) content.append(node)

    panel.append(header, noticeBar, nav, content)
    panel.append(createMetadataDrawer())
    root.append(panel)
    const host = doc.body || doc.documentElement
    if (host?.append) host.append(root)
  }

  function createOverviewPanel() {
    const section = makeNode('section', 'v2admin-pane v2admin-pane--overview')
    section.setAttribute('role', 'tabpanel')
    const toolbar = makeNode('div', 'v2admin-toolbar')
    const scanCopy = makeNode('div', 'v2admin-scanCopy')
    scanCopy.append(
      makeNode('strong', '', '扫描与增量检测'),
      makeNode('p', 'v2admin-cardHint', '快速检测只读取目录与文件身份信息，不重新读取大权重；完整扫描才计算内容指纹。'),
    )
    const scanActions = makeNode('div', 'v2admin-sectionActions')
    detectButton = makeButton('快速检测变化', 'v2admin-button', () => detectNow())
    detectButton.setAttribute('data-action', 'detect')
    const scan = makeButton('扫描并比较清单', 'v2admin-button v2admin-button--primary', () => scanNow())
    scan.setAttribute('data-action', 'scan')
    scanButton = scan
    scanActions.append(detectButton, scan)
    toolbar.append(scanCopy, scanActions)
    section.append(toolbar)

    summaryLine = makeNode('p', 'v2admin-summaryLine', '尚未扫描资源清单。点击“扫描并比较清单”开始。')
    section.append(summaryLine)

    const stats = makeNode('div', 'v2admin-stats')
    for (const [key, label] of [
      ['total', '资源总数'],
      ['models', '底模 / LoRA'],
      ['workflows', '工作流'],
      ['skills', '专用 Skill'],
      ['missing', '本次缺失'],
      ['versions', '疑似版本'],
      ['branches', '疑似分支'],
      ['dependencies', '未解析依赖'],
    ]) {
      const card = makeNode('div', 'v2admin-stat')
      const value = makeNode('strong', 'v2admin-statValue', '0')
      card.append(makeNode('span', 'v2admin-statLabel', label), value)
      statValues.set(key, value)
      stats.append(card)
    }
    section.append(stats)

    staleBox = makeNode('div', 'v2admin-stale')
    staleBox.hidden = true
    const staleText = makeNode('span', '', '资源已变化，当前清单需要重新扫描。')
    const staleScan = makeButton('立即扫描', 'v2admin-button v2admin-button--small', () => scanNow())
    staleBox.append(staleText, staleScan)
    section.append(staleBox)

    detectBox = makeNode('div', 'v2admin-card v2admin-detectBox')
    detectBox.hidden = true
    section.append(detectBox)

    const changes = makeNode('div', 'v2admin-card')
    changes.append(makeNode('h3', 'v2admin-cardTitle', '扫描差异与疑似关系'))
    changesList = makeNode('div', 'v2admin-changeList')
    changes.append(changesList)
    section.append(changes)

    const inventory = makeNode('div', 'v2admin-card')
    const inventoryHead = makeNode('div', 'v2admin-sectionHead')
    const headingText = makeNode('div')
    headingText.append(
      makeNode('h3', 'v2admin-cardTitle', '当前资源'),
      makeNode('p', 'v2admin-cardHint', '模板引用关系按当前工作流与模型文件名解析；路径不会返回界面。'),
    )
    inventoryCount = makeNode('span', 'v2admin-count', '0 项')
    inventoryHead.append(headingText, inventoryCount)
    inventory.append(inventoryHead)
    const filters = makeNode('div', 'v2admin-filterRow')
    inventorySearch = makeNode('input', 'v2admin-input')
    inventorySearch.type = 'search'
    inventorySearch.placeholder = '搜索名称、指纹、架构或资料'
    inventorySearch.oninput = () => {
      state.search = inventorySearch.value.trim().toLowerCase()
      renderInventory()
    }
    inventoryFilter = makeNode('select', 'v2admin-select')
    for (const [value, label] of [['all', '全部类型'], ['base', '底模'], ['lora', 'LoRA'], ['workflow', '工作流'], ['skill', '专用 Skill']]) {
      inventoryFilter.append(makeOption(value, label))
    }
    inventoryFilter.onchange = () => {
      state.kindFilter = inventoryFilter.value
      renderInventory()
    }
    filters.append(inventorySearch, inventoryFilter)
    inventory.append(filters)
    inventoryList = makeNode('div', 'v2admin-list')
    inventory.append(inventoryList)
    section.append(inventory)
    return section
  }

  function createInboxPanel() {
    const section = makeNode('section', 'v2admin-pane v2admin-pane--inbox')
    section.setAttribute('role', 'tabpanel')
    const head = makeNode('div', 'v2admin-sectionHead')
    const copy = makeNode('div')
    copy.append(
      makeNode('h3', 'v2admin-cardTitle', '本地收件箱'),
      makeNode('p', 'v2admin-cardHint', '将大文件放入本地数据目录下的收件箱后刷新；后端只读取该受管目录，不通过浏览器上传大文件。'),
      makeNode('p', 'v2admin-cardHint', '收件箱位置：local-data/v2-admin/inbox。复制到目标目录并通过指纹校验后，才移出收件箱。'),
    )
    inboxCount = makeNode('span', 'v2admin-count', '0 项')
    inboxRefreshButton = makeButton('刷新收件箱', 'v2admin-button', () => loadInbox(true))
    const actions = makeNode('div', 'v2admin-sectionActions')
    actions.append(inboxCount, inboxRefreshButton)
    head.append(copy, actions)
    section.append(head)

    inboxList = makeNode('div', 'v2admin-list')
    section.append(inboxList)

    importBox = makeNode('div', 'v2admin-card v2admin-importBox')
    importBox.hidden = true
    importTitle = makeNode('h3', 'v2admin-cardTitle', '生成导入计划')
    const form = makeNode('div', 'v2admin-formGrid')
    const categoryField = makeNode('label', 'v2admin-field')
    categoryField.append(makeNode('span', 'v2admin-fieldLabel', '导入类型'))
    importCategory = makeNode('select', 'v2admin-select')
    importCategory.onchange = () => syncImportForm()
    categoryField.append(importCategory)
    importTargetField = makeNode('label', 'v2admin-field')
    importTargetField.append(makeNode('span', 'v2admin-fieldLabel', '目标模型目录'))
    importTarget = makeNode('select', 'v2admin-select')
    importTargetField.append(importTarget)
    const nameField = makeNode('label', 'v2admin-field')
    nameField.append(makeNode('span', 'v2admin-fieldLabel', '导入名称'))
    importName = makeNode('input', 'v2admin-input')
    importName.type = 'text'
    nameField.append(importName)
    const conflictField = makeNode('label', 'v2admin-field')
    conflictField.append(makeNode('span', 'v2admin-fieldLabel', '同名资源'))
    importConflict = makeNode('select', 'v2admin-select')
    importConflict.append(
      makeOption('reject', '阻止并提示冲突'),
      makeOption('version', '自动创建新版本名称'),
      makeOption('replace', '归档原件后替换'),
    )
    conflictField.append(importConflict)
    form.append(categoryField, importTargetField, nameField, conflictField)
    const formActions = makeNode('div', 'v2admin-drawerActions')
    importCancel = makeButton('取消', 'v2admin-button v2admin-button--ghost', () => {
      state.pendingImport = null
      importBox.hidden = true
    })
    importSubmit = makeButton('生成结构化导入计划', 'v2admin-button v2admin-button--primary', () => submitImportPlan())
    formActions.append(importCancel, importSubmit)
    importBox.append(importTitle, form, formActions)
    section.append(importBox)
    return section
  }

  function createArchivePanel() {
    const section = makeNode('section', 'v2admin-pane v2admin-pane--archive')
    section.setAttribute('role', 'tabpanel')
    const head = makeNode('div', 'v2admin-sectionHead')
    const copy = makeNode('div')
    copy.append(
      makeNode('h3', 'v2admin-cardTitle', '归档与隔离'),
      makeNode('p', 'v2admin-cardHint', '每项资源都先复制到受管归档区并校验指纹，再移出原位置。恢复和永久删除都必须先生成计划。'),
    )
    archiveCount = makeNode('span', 'v2admin-count', '0 项')
    head.append(copy, archiveCount)
    section.append(head)
    archiveList = makeNode('div', 'v2admin-list')
    section.append(archiveList)
    return section
  }

  function createPlansPanel() {
    const section = makeNode('section', 'v2admin-pane v2admin-pane--plans')
    section.setAttribute('role', 'tabpanel')
    const head = makeNode('div', 'v2admin-sectionHead')
    const copy = makeNode('div')
    copy.append(
      makeNode('h3', 'v2admin-cardTitle', '待确认计划'),
      makeNode('p', 'v2admin-cardHint', '程序只接受已创建的结构化计划。执行前请逐项核对预览、阻塞问题与引用影响。'),
    )
    plansCount = makeNode('span', 'v2admin-count', '0 项')
    head.append(copy, plansCount)
    section.append(head)
    plansList = makeNode('div', 'v2admin-list')
    section.append(plansList)
    return section
  }

  function createMetadataDrawer() {
    drawer = makeNode('div', 'v2admin-drawer')
    drawer.hidden = true
    drawer.setAttribute('role', 'dialog')
    drawer.setAttribute('aria-modal', 'true')
    const card = makeNode('section', 'v2admin-drawerCard')
    const head = makeNode('header', 'v2admin-drawerHead')
    const copy = makeNode('div')
    drawerTitle = makeNode('h3', 'v2admin-cardTitle', '资料补全')
    drawerMeta = makeNode('p', 'v2admin-cardHint', '')
    copy.append(drawerTitle, drawerMeta)
    metadataClose = makeButton('关闭', 'v2admin-button v2admin-button--ghost', () => closeMetadata())
    head.append(copy, metadataClose)

    const form = makeNode('div', 'v2admin-formGrid')
    const field = (label, input) => {
      const wrap = makeNode('label', 'v2admin-field')
      wrap.append(makeNode('span', 'v2admin-fieldLabel', label), input)
      form.append(wrap)
    }
    fieldTitle = makeNode('input', 'v2admin-input')
    fieldTitle.type = 'text'
    fieldAuthor = makeNode('input', 'v2admin-input')
    fieldAuthor.type = 'text'
    fieldVersion = makeNode('input', 'v2admin-input')
    fieldVersion.type = 'text'
    fieldSource = makeNode('input', 'v2admin-input')
    fieldSource.type = 'url'
    fieldSource.placeholder = '公开 HTTPS 资料页（可选）'
    fieldTriggers = makeNode('input', 'v2admin-input')
    fieldTriggers.type = 'text'
    fieldTriggers.placeholder = '触发词，用逗号分隔'
    fieldNotes = makeNode('textarea', 'v2admin-textarea')
    fieldNotes.rows = 4
    field('标题', fieldTitle)
    field('作者', fieldAuthor)
    field('版本', fieldVersion)
    field('公开资料来源', fieldSource)
    field('触发词', fieldTriggers)
    field('说明', fieldNotes)

    const aiRow = makeNode('div', 'v2admin-inlineControls')
    const aiButton = makeButton('AI 资料建议', 'v2admin-button', () => requestAiSuggestion())
    aiButton.setAttribute('data-action', 'ai-enrich')
    aiRow.append(
      makeNode('span', 'v2admin-cardHint', '原生 AI 缺失时会明确提示并降级为本地规则建议。'),
      aiButton,
    )

    suggestionBox = makeNode('div', 'v2admin-suggestion')
    suggestionBox.hidden = true
    suggestionNotice = makeNode('p', 'v2admin-suggestionNotice', '')
    suggestionText = makeNode('pre', 'v2admin-suggestionText', '')
    adoptButton = makeButton('采用建议到表单', 'v2admin-button v2admin-button--small', () => adoptSuggestion())
    suggestionBox.append(suggestionNotice, suggestionText, adoptButton)

    const networkRow = makeNode('div', 'v2admin-network')
    const networkCheckLabel = makeNode('label', 'v2admin-check')
    networkAllow = makeNode('input')
    networkAllow.type = 'checkbox'
    networkCheckLabel.append(networkAllow, makeNode('span', '', '本次允许联网核实公开资料'))
    const networkField = makeNode('label', 'v2admin-field v2admin-field--inline')
    networkField.append(makeNode('span', 'v2admin-fieldLabel', '公开 HTTPS 地址'))
    networkUrl = makeNode('input', 'v2admin-input')
    networkUrl.type = 'url'
    networkUrl.placeholder = 'https://example.com/model'
    networkField.append(networkUrl)
    networkButton = makeButton('联网核实', 'v2admin-button', () => requestPublicVerification())
    networkButton.setAttribute('data-action', 'verify-public')
    networkRow.append(networkCheckLabel, networkField, networkButton)
    verificationBox = makeNode('div', 'v2admin-verification')
    verificationBox.hidden = true

    const actions = makeNode('div', 'v2admin-drawerActions')
    metadataSave = makeButton('保存资料', 'v2admin-button v2admin-button--primary', () => saveMetadata())
    actions.append(metadataClose === null ? makeNode('span') : makeButton('取消', 'v2admin-button v2admin-button--ghost', () => closeMetadata()), metadataSave)
    card.append(head, form, aiRow, suggestionBox, networkRow, verificationBox, actions)
    drawer.append(card)
    return drawer
  }

  function renderTabs() {
    for (const [key, tab] of tabButtons) {
      const active = key === state.activeTab
      tab.setAttribute('aria-selected', String(active))
      toggleClass(tab, 'v2admin-tab--active', active)
    }
    for (const [key, pane] of panels) pane.hidden = key !== state.activeTab
  }

  function switchTab(key) {
    if (!panels.has(key)) return
    state.activeTab = key
    renderTabs()
    if (key === 'inbox') loadInbox(false).catch(error => setNotice(error?.message || '收件箱读取失败', true))
    if (key === 'overview') renderOverview()
    if (key === 'archive') renderArchive()
    if (key === 'plans') renderPlans()
  }

  function renderOverview() {
    const manifest = state.apiState?.manifest
    if (!manifest) return
    const summary = manifest.summary || {}
    const byKind = summary.byKind || {}
    setText(summaryLine, manifest.scannedAt
      ? `上次扫描：${formatTime(manifest.scannedAt)} · 共 ${summary.total || 0} 项 · 问题 ${summary.issues || 0} 项`
      : '尚未扫描资源清单。')
    statValues.get('total').textContent = String(summary.total || 0)
    statValues.get('models').textContent = `${byKind.base || 0} / ${byKind.lora || 0}`
    statValues.get('workflows').textContent = String(byKind.workflow || 0)
    statValues.get('skills').textContent = String(byKind.skill || 0)
    statValues.get('missing').textContent = String(summary.missing || 0)
    statValues.get('versions').textContent = String(summary.suspectedVersions || 0)
    statValues.get('branches').textContent = String(summary.suspectedBranches || 0)
    statValues.get('dependencies').textContent = String(summary.unresolvedDependencies || 0)
    staleBox.hidden = manifest.stale !== true
    renderDetection()
    renderChanges(manifest)
    renderInventory()
  }

  function renderChanges(manifest) {
    changesList.replaceChildren()
    const items = [
      ...(Array.isArray(manifest.changes) ? manifest.changes : []),
    ]
    if (Array.isArray(manifest.branchGroups)) {
      for (const group of manifest.branchGroups) {
        items.push({
          type: 'suspected-branch',
          kind: group.kind,
          name: (group.items || []).map(item => item.name).join(' / '),
          reason: group.reason,
        })
      }
    }
    if (!items.length) {
      const empty = makeNode('p', 'v2admin-empty', manifest.scannedAt ? '本次扫描未发现新增、缺失、疑似版本或分支。' : '扫描后会在这里显示差异。')
      changesList.append(empty)
    } else {
      for (const change of items.slice(0, 120)) {
        const row = makeNode('article', 'v2admin-change')
        row.append(
          makeNode('span', `v2admin-badge v2admin-badge--${change.type || 'new'}`, CHANGE_LABELS[change.type] || change.type || '变化'),
          makeNode('span', 'v2admin-kind', KIND_LABELS[change.kind] || change.kind || '资源'),
          makeNode('strong', '', cleanMessage(change.name)),
          makeNode('span', 'v2admin-changeReason', cleanMessage(change.reason)),
        )
        if (change.linkedTo) row.append(makeNode('span', 'v2admin-linkNote', `关联：${cleanMessage(change.linkedTo)}`))
        changesList.append(row)
      }
      if (items.length > 120) changesList.append(makeNode('p', 'v2admin-cardHint', `仅显示前 120 条，共 ${items.length} 条。`))
    }
    const issues = Array.isArray(manifest.issues) ? manifest.issues : []
    if (issues.length) {
      const issueBox = makeNode('div', 'v2admin-issues')
      issueBox.append(makeNode('strong', '', '扫描提示'))
      for (const issue of issues.slice(0, 20)) issueBox.append(makeNode('p', '', cleanMessage(issue.message || issue.code)))
      changesList.append(issueBox)
    }
  }

  function itemSearchText(item) {
    const metadata = item.metadata || {}
    return [
      item.name,
      item.fingerprint,
      item.family,
      KIND_LABELS[item.kind],
      metadata.title,
      metadata.author,
      metadata.version,
      metadata.notes,
      ...(item.tags || []),
      ...(item.triggerWords || []),
    ].filter(Boolean).join(' ').toLowerCase()
  }

  function renderInventory() {
    if (!inventoryList) return
    inventoryList.replaceChildren()
    const manifest = state.apiState?.manifest
    const all = Array.isArray(manifest?.items) ? manifest.items : []
    const filtered = all.filter(item => {
      if (state.kindFilter !== 'all' && item.kind !== state.kindFilter) return false
      if (state.search && !itemSearchText(item).includes(state.search)) return false
      return true
    })
    setText(inventoryCount, `${filtered.length} / ${all.length} 项`)
    if (!all.length) {
      inventoryList.append(makeNode('p', 'v2admin-empty', '当前没有清单数据。请先点击“扫描并比较清单”。'))
      return
    }
    if (!filtered.length) {
      inventoryList.append(makeNode('p', 'v2admin-empty', '没有符合筛选条件的资源。'))
      return
    }
    for (const item of filtered.slice(0, 300)) {
      inventoryList.append(renderInventoryItem(item))
    }
    if (filtered.length > 300) inventoryList.append(makeNode('p', 'v2admin-cardHint', `仅显示前 300 项，共 ${filtered.length} 项，请使用筛选缩小范围。`))
  }

  function renderInventoryItem(item) {
    const article = makeNode('article', 'v2admin-item')
    const head = makeNode('div', 'v2admin-itemHead')
    const title = makeNode('div', 'v2admin-itemTitle')
    title.append(
      makeNode('span', `v2admin-badge v2admin-badge--${item.kind}`, KIND_LABELS[item.kind] || item.kind),
      makeNode('strong', '', cleanMessage(item.name)),
    )
    const badges = makeNode('div', 'v2admin-itemBadges')
    if (item.family) badges.append(makeNode('span', 'v2admin-chip', `架构 ${cleanMessage(item.family)}`))
    badges.append(
      makeNode('span', 'v2admin-chip', `指纹 ${shortHash(item.fingerprint)}`),
      makeNode('span', 'v2admin-chip', formatBytes(item.size)),
      makeNode('span', `v2admin-chip ${item.metadata ? 'v2admin-chip--ok' : ''}`, item.metadata ? '资料已补全' : '待补全资料'),
    )
    if (!item.managed) badges.append(makeNode('span', 'v2admin-chip v2admin-chip--warn', '仅档案条目 · 不可移动'))
    head.append(title, badges)
    article.append(head)

    const dependencies = Array.isArray(item.dependencies) ? item.dependencies : []
    const referencedBy = Array.isArray(item.referencedBy) ? item.referencedBy : []
    if (dependencies.length) {
      const dep = makeNode('p', 'v2admin-dependency')
      dep.append(makeNode('strong', '', '依赖：'), documentText(`${dependencies.map(dependencyLabel).join('；')}`))
      article.append(dep)
    }
    if (referencedBy.length) {
      const ref = makeNode('p', 'v2admin-dependency')
      ref.append(makeNode('strong', '', '被引用：'), documentText(`${referencedBy.map(dependencyLabel).join('；')}`))
      article.append(ref)
    }
    if (item.metadata) {
      const meta = makeNode('p', 'v2admin-metaLine', [
        item.metadata.title ? `标题：${item.metadata.title}` : '',
        item.metadata.author ? `作者：${item.metadata.author}` : '',
        item.metadata.version ? `版本：${item.metadata.version}` : '',
      ].filter(Boolean).join(' · '))
      if (meta.textContent) article.append(meta)
    }

    const actions = makeNode('div', 'v2admin-itemActions')
    actions.append(makeButton('资料补全', 'v2admin-button v2admin-button--small', () => openMetadata(item)))
    if (item.managed) {
      actions.append(
        makeButton('隔离', 'v2admin-button v2admin-button--small', () => createRemovePlan('quarantine', item)),
        makeButton('归档', 'v2admin-button v2admin-button--small', () => createRemovePlan('archive', item)),
      )
    }
    article.append(actions)
    return article
  }

  function documentText(value) {
    return doc.createTextNode ? doc.createTextNode(String(value ?? '')) : String(value ?? '')
  }

  async function refreshState({initial = false} = {}) {
    const data = await api('v2-admin', {action: 'state'})
    state.apiState = data
    renderOverview()
    renderArchive()
    renderPlans()
  }

  function renderDetection() {
    if (!detectBox) return
    detectBox.replaceChildren()
    const detection = state.detection
    if (!detection) {
      detectBox.hidden = true
      return
    }
    detectBox.hidden = false
    const summary = detection.summary || {}
    const head = makeNode('div', 'v2admin-sectionHead')
    const copy = makeNode('div')
    copy.append(
      makeNode('h3', 'v2admin-cardTitle', '快速检测结果'),
      makeNode('p', 'v2admin-cardHint', `仅检查目录与文件身份：新增 ${summary.new || 0}，缺失 ${summary.missing || 0}，变化 ${summary.changed || 0}，收件箱 ${summary.inbox || 0}。`),
    )
    const action = makeButton(
      detection.requiresFullScan ? '执行完整扫描' : '再次检测',
      'v2admin-button v2admin-button--small',
      () => detection.requiresFullScan ? scanNow() : detectNow(),
    )
    head.append(copy, action)
    detectBox.append(head)
    if (detection.requiresFullScan && !detection.changed) {
      detectBox.append(makeNode('p', 'v2admin-warningText', '尚无完整清单或文件身份缓存，请先执行一次完整扫描。'))
    }
    const changes = Array.isArray(detection.changes) ? detection.changes : []
    if (changes.length) {
      const list = makeNode('div', 'v2admin-changeList')
      for (const change of changes.slice(0, 40)) {
        const row = makeNode('article', 'v2admin-change')
        row.append(
          makeNode('span', `v2admin-badge v2admin-badge--${change.type}`, {
            new: '新增',
            missing: '缺失',
            changed: '已变化',
            'inbox-new': '收件箱新增',
            'inbox-changed': '收件箱变化',
            'inbox-missing': '收件箱移除',
          }[change.type] || change.type),
          makeNode('span', 'v2admin-kind', change.kind === 'inbox' ? '收件箱' : KIND_LABELS[change.kind] || change.kind),
          makeNode('strong', '', cleanMessage(change.name)),
        )
        list.append(row)
      }
      detectBox.append(list)
    }
    const issues = Array.isArray(detection.issues) ? detection.issues : []
    if (issues.length) {
      const issueBox = makeNode('div', 'v2admin-issues')
      for (const issue of issues) issueBox.append(makeNode('p', '', cleanMessage(issue.message || issue.code)))
      detectBox.append(issueBox)
    }
  }

  async function detectNow() {
    return run(async () => {
      setNotice('正在快速检测目录与文件身份，不读取大权重内容…')
      const data = await api('v2-admin', {action: 'detect'})
      state.detection = data
      renderDetection()
      if (data.changed) {
        setNotice(`快速检测发现 ${data.summary?.total || 0} 项变化，需要完整扫描确认指纹与版本关系。`, true)
      } else if (data.requiresFullScan) {
        setNotice('尚无完整扫描基线，请先执行一次完整扫描。', true)
      } else {
        setNotice('快速检测未发现新增、缺失或文件身份变化。')
      }
    })
  }

  async function scanNow() {
    return run(async () => {
      setNotice('正在扫描受管资源并比较上次清单…')
      const data = await api('v2-admin', {action: 'scan'})
      if (!state.apiState) await refreshState()
      state.apiState.manifest = data.manifest
      state.detection = null
      renderOverview()
      renderArchive()
      setNotice(`扫描完成：共 ${data.manifest.summary.total} 项，新增 ${data.manifest.summary.added}，缺失 ${data.manifest.summary.missing}。`)
    })
  }

  function supplementPublicCards() {
    const confirmFn = typeof globalThis.confirm === 'function' ? globalThis.confirm.bind(globalThis) : null
    if (!confirmFn) {
      setNotice('需要本次明确确认后才能联网补全作者卡，当前未发起任何网络请求。', true)
      return Promise.resolve()
    }
    const confirmed = confirmFn('确认仅将本地缺卡模型的 SHA-256 发送到 Civitai 查询公开作者卡？单次最多 10 个，不会发送路径、提示词、图片或模型文件，也不会自动再次联网。')
    if (!confirmed) {
      setNotice('已取消补全作者卡，本次未联网。')
      return Promise.resolve()
    }
    return run(async () => {
      setNotice('正在补全作者卡，仅发送本地缺卡模型 SHA-256，单次最多 10 个…')
      const data = await api('v2-admin', {action: 'public-cards', allowNetwork: true})
      const count = value => Number.isInteger(value) && value >= 0 ? value : 0
      const result = {
        checked: count(data?.checked),
        added: count(data?.added),
        remaining: count(data?.remaining),
        failed: count(data?.failed),
        error: cleanMessage(data?.error || ''),
      }
      const detail = `检查 ${result.checked} 项，新增 ${result.added} 项，剩余 ${result.remaining} 项，失败 ${result.failed} 项`
      if (result.error) {
        setNotice(`作者卡补全未完成：${result.error}（${detail}）。`, true)
      } else if (data?.ok === false) {
        setNotice(`作者卡补全未完成：${detail}。`, true)
      } else {
        setNotice(`作者卡补全完成：${detail}。未自动再次联网。`, result.remaining > 0 || result.failed > 0)
      }
    })
  }

  async function createRemovePlan(mode, item) {
    return run(async () => {
      setNotice(mode === 'quarantine' ? '正在生成隔离计划…' : '正在生成归档计划…')
      const data = await api('v2-admin', {action: 'plan-remove', mode, id: item.id})
      await refreshState()
      state.activeTab = 'plans'
      renderTabs()
      renderPlans()
      setNotice(data.plan?.issues?.length ? cleanMessage(data.plan.issues[0].message) : '已生成结构化计划，请核对并手动确认。', data.plan?.issues?.length > 0)
    })
  }

  async function loadInbox(showNotice = false) {
    const data = await api('v2-admin', {action: 'inbox'})
    state.inbox = Array.isArray(data.items) ? data.items : []
    if (state.apiState) state.apiState.inboxCount = state.inbox.length
    renderInbox()
    if (showNotice) setNotice(state.inbox.length ? `已刷新收件箱，共 ${state.inbox.length} 个文件。` : '收件箱当前为空。')
  }

  function renderInbox() {
    if (!inboxList) return
    inboxList.replaceChildren()
    setText(inboxCount, `${state.inbox.length} 项`)
    if (!state.inbox.length) {
      inboxList.append(makeNode('p', 'v2admin-empty', '收件箱为空。请将本地文件放入 local-data/v2-admin/inbox 后点击刷新。'))
      return
    }
    for (const item of state.inbox) {
      const row = makeNode('article', 'v2admin-item')
      const head = makeNode('div', 'v2admin-itemHead')
      const title = makeNode('div', 'v2admin-itemTitle')
      title.append(
        makeNode('span', `v2admin-badge ${item.supported ? 'v2admin-badge--workflow' : 'v2admin-badge--unsupported'}`, INBOX_LABELS[item.detected] || '文件'),
        makeNode('strong', '', cleanMessage(item.name)),
      )
      const badges = makeNode('div', 'v2admin-itemBadges')
      badges.append(
        makeNode('span', 'v2admin-chip', formatBytes(item.size)),
        makeNode('span', 'v2admin-chip', formatTime(item.modifiedAt)),
      )
      head.append(title, badges)
      row.append(head)
      if (item.supported) {
        const actions = makeNode('div', 'v2admin-itemActions')
        actions.append(makeButton('生成导入计划', 'v2admin-button v2admin-button--small v2admin-button--primary', () => beginImport(item)))
        row.append(actions)
      } else {
        row.append(makeNode('p', 'v2admin-dependency', '该文件类型不在受管导入白名单内，不会生成计划。'))
      }
      inboxList.append(row)
    }
  }

  function beginImport(item) {
    state.pendingImport = item
    importBox.hidden = false
    setText(importTitle, `为“${cleanMessage(item.name)}”生成导入计划`)
    importCategory.replaceChildren()
    if (item.detected === 'model') {
      importCategory.append(makeOption('base', '底模'), makeOption('lora', 'LoRA'))
    } else if (item.detected === 'workflow') {
      importCategory.append(makeOption('workflow', '工作流'))
    } else {
      importCategory.append(makeOption('skill', '专用 Skill'))
    }
    const baseName = item.baseName || item.name
    importName.value = item.detected === 'workflow'
      ? baseName.replace(/\.cwb\.zip$/i, '').replace(/\.json$/i, '')
      : item.detected === 'skill'
        ? baseName.replace(/\.zip$/i, '').replace(/\.md$/i, '')
        : baseName
    importConflict.value = 'reject'
    syncImportForm()
    importBox.scrollIntoView?.({block: 'nearest'})
  }

  function syncImportForm() {
    const category = importCategory.value
    const isModel = category === 'base' || category === 'lora'
    importTargetField.hidden = !isModel
    importTarget.replaceChildren()
    if (!isModel) return
    const roots = state.apiState?.roots?.[category] || []
    for (const root of roots) importTarget.append(makeOption(String(root.index), root.label))
    if (!roots.length) importTarget.append(makeOption('', '未配置可用目录'))
  }

  async function submitImportPlan() {
    return run(async () => {
      if (!state.pendingImport) return
      const category = importCategory.value
      const body = {
        action: 'plan-import',
        sourceId: state.pendingImport.id,
        category,
        name: importName.value.trim(),
        onConflict: importConflict.value,
      }
      if (category === 'base' || category === 'lora') {
        if (importTarget.value === '') {
          setNotice('尚未配置该类模型的目标目录，不能生成导入计划。', true)
          return
        }
        body.targetIndex = Number(importTarget.value)
      }
      setNotice('正在校验文件类型、指纹、重名与空间…')
      const data = await api('v2-admin', body)
      await refreshState()
      state.activeTab = 'plans'
      renderTabs()
      renderPlans()
      const issueMessages = Array.isArray(data.plan?.issues) ? data.plan.issues.map(issue => issue.message) : []
      setNotice(issueMessages.length
        ? `计划已保存但被阻塞：${cleanMessage(issueMessages[0])}`
        : '已生成结构化导入计划，请核对后手动确认执行。', issueMessages.length > 0)
    })
  }

  function renderArchive() {
    if (!archiveList) return
    archiveList.replaceChildren()
    const removed = Array.isArray(state.apiState?.removed) ? state.apiState.removed : []
    setText(archiveCount, `${removed.length} 项`)
    if (!removed.length) {
      archiveList.append(makeNode('p', 'v2admin-empty', '当前没有已归档或已隔离资源。'))
      return
    }
    for (const record of removed) {
      const article = makeNode('article', 'v2admin-item')
      const head = makeNode('div', 'v2admin-itemHead')
      const title = makeNode('div', 'v2admin-itemTitle')
      title.append(
        makeNode('span', 'v2admin-badge v2admin-badge--archive', record.reason === 'quarantine' ? '已隔离' : record.reason === 'replace' ? '替换备份' : '已归档'),
        makeNode('strong', '', cleanMessage(record.name)),
      )
      const badges = makeNode('div', 'v2admin-itemBadges')
      badges.append(
        makeNode('span', 'v2admin-chip', KIND_LABELS[record.kind] || record.kind),
        makeNode('span', 'v2admin-chip', `归档 ${record.archiveId.slice(0, 8)}…`),
        makeNode('span', 'v2admin-chip', formatBytes(record.size)),
        makeNode('span', 'v2admin-chip', formatTime(record.removedAt)),
      )
      head.append(title, badges)
      article.append(head)
      const dependencies = Array.isArray(record.dependencies) ? record.dependencies : []
      if (dependencies.length) {
        const dep = makeNode('p', 'v2admin-dependency')
        dep.append(makeNode('strong', '', '当时引用：'), documentText(dependencies.map(dependencyLabel).join('；')))
        article.append(dep)
      }
      const actions = makeNode('div', 'v2admin-itemActions')
      actions.append(
        makeButton('生成恢复计划', 'v2admin-button v2admin-button--small', () => createRestorePlan(record)),
        makeButton('生成永久删除计划', 'v2admin-button v2admin-button--small v2admin-button--danger', () => createDeletePlan(record)),
      )
      article.append(actions)
      archiveList.append(article)
    }
  }

  async function createRestorePlan(record) {
    return run(async () => {
      setNotice('正在校验归档文件并生成恢复计划…')
      const data = await api('v2-admin', {action: 'plan-restore', archiveId: record.archiveId})
      await refreshState()
      state.activeTab = 'plans'
      renderTabs()
      renderPlans()
      const issueMessages = Array.isArray(data.plan?.issues) ? data.plan.issues.map(issue => issue.message) : []
      setNotice(issueMessages.length ? `恢复计划被阻塞：${cleanMessage(issueMessages[0])}` : '已生成恢复计划，请核对后确认。', issueMessages.length > 0)
    })
  }

  async function createDeletePlan(record) {
    return run(async () => {
      setNotice('正在生成永久删除计划…')
      const data = await api('v2-admin', {action: 'plan-delete', archiveId: record.archiveId})
      await refreshState()
      state.activeTab = 'plans'
      renderTabs()
      renderPlans()
      setNotice('永久删除计划已生成；必须手动勾选并输入确认短语后才能执行。')
    })
  }

  function renderPlans() {
    if (!plansList) return
    plansList.replaceChildren()
    const plans = Array.isArray(state.apiState?.plans) ? state.apiState.plans : []
    setText(plansCount, `${plans.length} 项`)
    if (!plans.length) {
      plansList.append(makeNode('p', 'v2admin-empty', '没有待确认计划。请从资源清单、收件箱或归档区生成计划。'))
      return
    }
    for (const plan of plans) plansList.append(renderPlanCard(plan))
  }

  function renderPlanCard(plan) {
    const card = makeNode('article', `v2admin-plan ${plan.status === 'blocked' ? 'v2admin-plan--blocked' : ''}`)
    const head = makeNode('div', 'v2admin-planHead')
    head.append(
      makeNode('span', `v2admin-badge ${plan.status === 'blocked' ? 'v2admin-badge--missing' : 'v2admin-badge--new'}`, plan.status === 'blocked' ? '已阻塞' : '待确认'),
      makeNode('strong', '', PLAN_LABELS[plan.kind] || '结构化计划'),
      makeNode('span', 'v2admin-planId', plan.id),
    )
    card.append(head)
    const preview = Array.isArray(plan.preview) ? plan.preview : []
    if (preview.length) {
      const list = makeNode('ul', 'v2admin-planSteps')
      for (const step of preview) list.append(makeNode('li', '', cleanMessage(step)))
      card.append(list)
    }
    const issues = Array.isArray(plan.issues) ? plan.issues : []
    if (issues.length) {
      const box = makeNode('div', 'v2admin-issues')
      box.append(makeNode('strong', '', '阻塞项'))
      for (const issue of issues) box.append(makeNode('p', '', cleanMessage(issue.message || issue.code)))
      card.append(box)
    }
    const confirmation = plan.confirmation || {}
    const dependencies = Array.isArray(confirmation.dependencies) ? confirmation.dependencies : []
    const notes = Array.isArray(confirmation.notes) ? confirmation.notes : []
    let ack = null
    let permanent = null
    let phrase = null
    if (dependencies.length) {
      const warning = makeNode('div', 'v2admin-warning')
      warning.append(
        makeNode('strong', '', '引用影响'),
        makeNode('p', '', dependencies.map(dependencyLabel).join('；')),
      )
      const label = makeNode('label', 'v2admin-check')
      ack = makeNode('input')
      ack.type = 'checkbox'
      label.append(ack, makeNode('span', '', '我已核对可能断链的引用，并明确要求继续'))
      warning.append(label)
      card.append(warning)
    }
    if (notes.length) {
      const noteBox = makeNode('div', 'v2admin-planNote')
      for (const note of notes) noteBox.append(makeNode('p', '', cleanMessage(note)))
      card.append(noteBox)
    }
    if (confirmation.permanent) {
      const danger = makeNode('div', 'v2admin-dangerBox')
      danger.append(makeNode('strong', '', '永久删除确认'))
      const checkLabel = makeNode('label', 'v2admin-check')
      permanent = makeNode('input')
      permanent.type = 'checkbox'
      checkLabel.append(permanent, makeNode('span', '', '我确认永久删除该归档，此操作不可恢复'))
      const phraseField = makeNode('label', 'v2admin-field')
      phraseField.append(makeNode('span', 'v2admin-fieldLabel', '请输入确认短语“永久删除”'))
      phrase = makeNode('input', 'v2admin-input')
      phrase.type = 'text'
      phrase.placeholder = '永久删除'
      phraseField.append(phrase)
      danger.append(checkLabel, phraseField)
      card.append(danger)
    }
    const actions = makeNode('div', 'v2admin-drawerActions')
    const cancel = makeButton('取消计划', 'v2admin-button v2admin-button--ghost', () => cancelPlan(plan))
    const execute = makeButton('确认执行', 'v2admin-button v2admin-button--primary', () => executePlan(plan, {ack, permanent, phrase}))
    execute.disabled = plan.status === 'blocked' || state.busy
    execute.setAttribute('data-action', 'apply-plan')
    execute.setAttribute('data-plan-id', plan.id)
    actions.append(cancel, execute)
    card.append(actions)
    return card
  }

  async function cancelPlan(plan) {
    return run(async () => {
      setNotice('正在取消计划…')
      await api('v2-admin', {action: 'cancel-plan', planId: plan.id})
      await refreshState()
      setNotice('计划已取消，未修改任何资源。')
    })
  }

  async function executePlan(plan, controls = {}) {
    return run(async () => {
      if (plan.status === 'blocked') {
        setNotice('该计划存在阻塞项，不能执行。', true)
        return
      }
      const confirmation = plan.confirmation || {}
      const dependencies = Array.isArray(confirmation.dependencies) ? confirmation.dependencies : []
      if (dependencies.length && controls.ack?.checked !== true) {
        setNotice('请先勾选确认已核对引用断链影响。', true)
        return
      }
      const body = {action: 'apply-plan', planId: plan.id, confirmed: true}
      if (dependencies.length) body.acknowledgeDependencies = true
      if (confirmation.permanent) {
        if (controls.permanent?.checked !== true || controls.phrase?.value.trim() !== '永久删除') {
          setNotice('永久删除必须勾选确认并完整输入确认短语“永久删除”。', true)
          return
        }
        body.confirmPermanent = true
        body.phrase = '永久删除'
      }
      setNotice('正在按结构化计划执行，执行前会再次校验…')
      const data = await api('v2-admin', body)
      closeMetadata()
      await refreshState()
      state.activeTab = 'overview'
      renderTabs()
      renderOverview()
      const summary = data.result?.imported
        ? `导入完成：${cleanMessage(data.result.name)}`
        : data.result?.removed
          ? `已${data.result.reason === 'quarantine' ? '隔离' : '归档'}：${cleanMessage(data.result.name)}`
          : data.result?.restored
            ? `已恢复：${cleanMessage(data.result.name)}`
            : data.result?.deleted
              ? `已永久删除：${cleanMessage(data.result.name)}`
              : '计划已执行。'
      setNotice(`${summary} 请重新扫描清单确认最新状态。`)
    })
  }

  function openMetadata(item) {
    const active = doc?.activeElement || null
    drawerReturnFocus = active && active !== doc?.body && active !== doc?.documentElement ? active : null
    state.selectedItem = item
    state.suggestion = null
    state.suggestionSource = ''
    const metadata = item.metadata || {}
    setText(drawerTitle, `资料补全 · ${cleanMessage(item.name)}`)
    setText(drawerMeta, `${KIND_LABELS[item.kind] || item.kind} · 内容指纹 ${shortHash(item.fingerprint)} · 资料仅绑定当前内容版本`)
    fieldTitle.value = metadata.title || ''
    fieldAuthor.value = metadata.author || ''
    fieldVersion.value = metadata.version || ''
    fieldSource.value = metadata.source || ''
    fieldNotes.value = metadata.notes || ''
    fieldTriggers.value = Array.isArray(metadata.triggers) ? metadata.triggers.join('，') : ''
    networkUrl.value = metadata.source || ''
    networkAllow.checked = false
    suggestionBox.hidden = true
    verificationBox.hidden = true
    verificationBox.replaceChildren()
    suggestionNotice.textContent = ''
    suggestionText.textContent = ''
    drawer.hidden = false
    focusScope(drawer)
  }

  function closeMetadata({restoreFocus = true} = {}) {
    if (!drawer) return
    const wasOpen = !drawer.hidden
    const target = drawerReturnFocus
    drawerReturnFocus = null
    drawer.hidden = true
    state.selectedItem = null
    state.suggestion = null
    if (wasOpen && restoreFocus && !destroyed && root && !root.hidden
      && target && target.isConnected !== false) focusNode(target)
  }

  function renderSuggestion() {
    if (!state.suggestion) {
      suggestionBox.hidden = true
      return
    }
    suggestionBox.hidden = false
    suggestionNotice.textContent = cleanMessage(state.suggestionSource || '建议需人工确认后才会写入表单，尚未保存。')
    suggestionText.textContent = JSON.stringify(state.suggestion, null, 2)
  }

  function suggestionTextValue(value) {
    if (typeof value === 'string') return value
    if (Array.isArray(value)) return value.join('，')
    return ''
  }

  function adoptSuggestion() {
    if (!state.suggestion) return
    fieldTitle.value = suggestionTextValue(state.suggestion.title)
    fieldAuthor.value = suggestionTextValue(state.suggestion.author)
    fieldVersion.value = suggestionTextValue(state.suggestion.version)
    if (state.suggestion.source) {
      fieldSource.value = suggestionTextValue(state.suggestion.source)
      networkUrl.value = fieldSource.value
    }
    fieldNotes.value = suggestionTextValue(state.suggestion.notes)
    fieldTriggers.value = suggestionTextValue(state.suggestion.triggers)
    setNotice('建议已填入表单，仍需点击“保存资料”才会写入。')
  }

  async function requestAiSuggestion() {
    return run(async () => {
      if (!state.selectedItem) return
      const body = {action: 'ai-enrich', id: state.selectedItem.id}
      setNotice('正在请求资料建议…')
      const data = await api('v2-admin', body)
      state.suggestion = data.suggestion || null
      state.suggestionSource = data.notice || ''
      renderSuggestion()
      setNotice(data.notice || '资料建议已生成，尚未保存。', data.available === false)
    })
  }

  async function requestPublicVerification() {
    return run(async () => {
      if (!state.selectedItem) return
      if (!networkAllow.checked) {
        setNotice('请先勾选“本次允许联网核实公开资料”。', true)
        return
      }
      const url = networkUrl.value.trim() || fieldSource.value.trim()
      if (!url) {
        setNotice('请填写公开 HTTPS 资料页地址。', true)
        return
      }
      setNotice('正在核实公开资料；不会发送本机文件或私人内容。')
      const data = await api('v2-admin', {
        action: 'verify-public',
        id: state.selectedItem.id,
        url,
        allowNetwork: true,
        attempts: 2,
      })
      verificationBox.hidden = false
      verificationBox.replaceChildren()
      if (data.ok) {
        state.suggestion = data.suggestion || null
        state.suggestionSource = data.notice || '公开资料核实结果仅作为建议。'
        renderSuggestion()
        verificationBox.append(
          makeNode('strong', '', '公开资料核实成功'),
          makeNode('p', '', cleanMessage(data.excerpt || data.notice || '')),
        )
        setNotice(data.notice || '公开资料核实成功，结果尚未写入档案。')
      } else {
        verificationBox.append(
          makeNode('strong', '', '联网核实未完成'),
          makeNode('p', '', cleanMessage(data.error || '可稍后重试')),
        )
        setNotice(data.error || '公开资料核实失败，可稍后重试。', true)
      }
    })
  }

  async function saveMetadata() {
    return run(async () => {
      if (!state.selectedItem) return
      const triggers = fieldTriggers.value
        .split(/[,，\n]/)
        .map(item => item.trim())
        .filter(Boolean)
        .slice(0, 16)
      const fields = {
        title: fieldTitle.value.trim(),
        author: fieldAuthor.value.trim(),
        version: fieldVersion.value.trim(),
        source: fieldSource.value.trim(),
        notes: fieldNotes.value.trim(),
        triggers,
      }
      setNotice('正在保存资料…')
      const data = await api('v2-admin', {action: 'metadata', id: state.selectedItem.id, fields})
      const item = state.selectedItem
      if (data.item) {
        item.metadata = data.item.metadata || null
        item.verification = data.item.verification || item.verification || null
      }
      if (state.apiState?.manifest?.items) {
        const stored = state.apiState.manifest.items.find(row => row.id === item.id)
        if (stored) {
          stored.metadata = item.metadata
          stored.verification = item.verification
        }
      }
      renderInventory()
      setNotice('资料已按当前内容指纹保存，不会自动迁移到其他版本。')
      closeMetadata()
    })
  }

  function open() {
    if (destroyed || !doc) return false
    if (!root) createShell()
    if (!root) return false
    const wasOpen = state.opened && !root.hidden
    if (!wasOpen) {
      const active = doc.activeElement || null
      returnFocus = active && active !== doc.body && active !== doc.documentElement ? active : button || null
    }
    state.opened = true
    root.hidden = false
    renderTabs()
    if (!wasOpen) focusScope(panel, closeButton)
    const refresh = state.apiState ? Promise.resolve() : refreshState()
    return refresh.then(() => true).catch(error => {
      setNotice(error?.message || '资源管理员状态读取失败', true)
      return true
    })
  }

  function close() {
    if (state.busy || !root) return
    const wasOpen = state.opened || !root.hidden
    root.hidden = true
    state.opened = false
    closeMetadata({restoreFocus: false})
    if (wasOpen) {
      const target = returnFocus
      returnFocus = null
      if (target && target.isConnected !== false) focusNode(target)
    }
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    state.busy = false
    const active = doc?.activeElement || null
    const target = returnFocus
    returnFocus = null
    if (root && active && scopeContains(root, active) && target && target.isConnected !== false) focusNode(target)
    if (root) root.onkeydown = null
    try {
      root?.remove?.()
    } catch {}
    root = null
    panel = null
    if (button && typeof button === 'object') {
      button.onclick = previousButtonClick
    }
  }

  if (button && typeof button === 'object') {
    button.setAttribute?.('aria-haspopup', 'dialog')
    button.setAttribute?.('aria-label', button.getAttribute?.('aria-label') || '资源管理')
    button.title = '管理底模、LoRA、工作流与 Skill'
    button.onclick = () => {
      open()
    }
  }

  return {
    open,
    close,
    destroy,
    refresh: () => refreshState(),
    scan: () => scanNow(),
    get element() {
      return root
    },
    get state() {
      return state
    },
    getPanelElement: key => panels.get(key) || null,
  }
}
