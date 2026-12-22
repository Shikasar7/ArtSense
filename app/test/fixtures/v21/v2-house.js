const TABS = Object.freeze([
  { key: 'dailyPicks', label: '日常精选' },
  { key: 'pendingReview', label: '待评' },
  { key: 'experiments', label: '实验组' },
  { key: 'allResults', label: '其余结果' },
  { key: 'cleanup', label: '清理预览' },
])
const VERDICT_LABELS = Object.freeze({
  adopted: '采用',
  kept: '收藏',
  rejected: '拒绝',
  pending: '取消',
})
const STATUS_LABELS = Object.freeze({
  scored: '已在线评价',
  pending: '待评',
  missing: '缺评',
  invalid: '回执无效',
})
const EXPOSURE_LABELS = Object.freeze({ dark: '偏暗', balanced: '均衡', bright: '偏亮' })
const AUTOMATION_LABELS = Object.freeze({
  completed: '已完成',
  skipped: '已跳过',
  error: '执行失败',
  needs_attention: '需要核对',
})
const AUTOMATION_TRIGGERS = Object.freeze({ start: '启动时', timer: '定时', manual: '手动' })

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function cleanText(value, max = 240) {
  return String(value ?? '')
    .replace(/\0/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .trim()
    .slice(0, max)
}

function safeMessage(value) {
  const raw = typeof value === 'string' ? value : value?.message
  return cleanText(raw, 240)
    .replace(/(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s"'<>|，。；;：:]*/g, '［路径已隐藏］')
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '［地址已隐藏］')
}

function make(doc, tag, className, text) {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function toggle(node, name, on) {
  if (!node) return
  if (node.classList && typeof node.classList.toggle === 'function') node.classList.toggle(name, Boolean(on))
  else {
    const values = new Set(String(node.className || '').split(/\s+/).filter(Boolean))
    if (on) values.add(name)
    else values.delete(name)
    node.className = [...values].join(' ')
  }
}

function button(doc, text, className, onClick) {
  const node = make(doc, 'button', className, text)
  node.type = 'button'
  node.onclick = onClick
  return node
}

function badge(doc, text, tone = '') {
  return make(doc, 'span', `v2h-badge${tone ? ` v2h-badge--${tone}` : ''}`, text)
}

function cloneAutomationConfig(value) {
  const config = isRecord(value) ? value : {}
  const rules = isRecord(config.rules) ? config.rules : {}
  return {
    enabled: config.enabled === true,
    onStart: config.onStart === true,
    intervalMinutes: Number.isSafeInteger(config.intervalMinutes) ? config.intervalMinutes : 0,
    maxItemsPerRun: Number.isSafeInteger(config.maxItemsPerRun) ? config.maxItemsPerRun : 20,
    rules: {
      machineRejected: rules.machineRejected === true,
      userRejected: rules.userRejected === true,
      duplicate: rules.duplicate === true,
      temp: rules.temp === true,
    },
    expire: config.expire === true,
  }
}

function formatTimestamp(value) {
  const timestamp = Number(value)
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  try {
    return new Date(timestamp).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return ''
  }
}

function itemImage(doc, item) {
  const holder = make(doc, 'div', 'v2h-thumb')
  if (item.galleryId) {
    const image = doc.createElement('img')
    image.src = `gallery-image?id=${encodeURIComponent(item.galleryId)}`
    image.alt = item.label || '作品缩略图'
    image.loading = 'lazy'
    image.decoding = 'async'
    image.onerror = () => {
      image.onerror = null
      image.removeAttribute?.('src')
      image.alt = '图片不可用或已隔离'
    }
    holder.append(image)
  } else {
    holder.append(make(doc, 'span', 'v2h-thumbPlaceholder', '无可预览缩略图'))
  }
  return holder
}

export function init({ api, button: entry, catalog, submit, references } = {}) {
  const doc = globalThis.document
  const noop = {
    open() {},
    close() {},
    refresh() {},
    destroy() {},
    state() { return null },
  }
  if (!doc || typeof doc.createElement !== 'function' || !entry) return noop

  let dialog = null
  let panel = null
  let tabsHost = null
  let summaryHost = null
  let statusHost = null
  let contentHost = null
  let closeButton = null
  let requestSequence = 0
  let destroyed = false
  const state = {
    open: false,
    loading: false,
    busy: false,
    tab: 'dailyPicks',
    data: null,
    error: '',
    notice: '',
    selected: new Set(),
    requestId: 0,
    configDraft: null,
    configDirty: false,
  }

  async function call(body) {
    if (typeof api !== 'function') throw Error('屋务接口不可用')
    const result = await api('v2-house', body)
    if (!isRecord(result)) throw Error('屋务接口返回格式无效')
    if (result.ok === false) throw Error(safeMessage(result.error || '屋务请求失败'))
    return result
  }

  function setStatus(text, error = false) {
    state.error = error ? cleanText(text, 240) : ''
    state.notice = error ? '' : cleanText(text, 240)
    if (!statusHost) return
    const message = state.error || state.notice
    statusHost.textContent = message
    statusHost.hidden = !message
    toggle(statusHost, 'v2h-status--error', Boolean(state.error))
    toggle(statusHost, 'v2h-status--ok', !state.error && Boolean(message))
  }

  function ensureDialog() {
    if (dialog || destroyed) return
    dialog = make(doc, 'div', 'v2h-overlay')
    dialog.hidden = true
    panel = make(doc, 'section', 'v2h-panel')
    panel.setAttribute?.('role', 'dialog')
    panel.setAttribute?.('aria-modal', 'true')
    panel.setAttribute?.('aria-label', '作品屋务与选片')

    const header = make(doc, 'header', 'v2h-header')
    const titleBlock = make(doc, 'div', 'v2h-titleBlock')
    titleBlock.append(
      make(doc, 'h2', 'v2h-title', '作品屋务与选片'),
      make(doc, 'p', 'v2h-subtitle', '日常精选、待评、实验对照与安全清理预览'),
    )
    const headerActions = make(doc, 'div', 'v2h-headerActions')
    const refreshButton = button(doc, '刷新', 'v2h-button v2h-button--ghost', () => void refresh())
    refreshButton.dataset.action = 'refresh'
    closeButton = button(doc, '关闭', 'v2h-button v2h-button--ghost', () => close())
    closeButton.dataset.action = 'close'
    headerActions.append(refreshButton, closeButton)
    header.append(titleBlock, headerActions)

    tabsHost = make(doc, 'nav', 'v2h-tabs')
    tabsHost.setAttribute?.('aria-label', '屋务分区')
    summaryHost = make(doc, 'div', 'v2h-summary')
    statusHost = make(doc, 'p', 'v2h-status')
    statusHost.hidden = true
    statusHost.setAttribute?.('role', 'status')
    statusHost.setAttribute?.('aria-live', 'polite')
    contentHost = make(doc, 'div', 'v2h-content')

    panel.append(header, tabsHost, summaryHost, statusHost, contentHost)
    dialog.append(panel)
    dialog.onclick = event => {
      if (event?.target === dialog) close()
    }
    dialog.addEventListener?.('keydown', event => {
      if (event?.key === 'Escape') {
        event.preventDefault?.()
        close()
      }
    })
    doc.body?.append?.(dialog)
  }

  function summaryData() {
    return isRecord(state.data?.summary) ? state.data.summary : {}
  }

  function tabCount(key) {
    const summary = summaryData()
    if (key === 'dailyPicks') return Number(summary.dailyPicks) || 0
    if (key === 'pendingReview') return Number(summary.pendingReview) || 0
    if (key === 'experiments') return Number(summary.experimentGroups) || 0
    if (key === 'allResults') return Number(summary.total) || 0
    if (key === 'cleanup') return (Number(summary.cleanupSuggested) || 0) + (Number(summary.expired) || 0)
    return 0
  }

  function renderTabs() {
    if (!tabsHost) return
    tabsHost.replaceChildren()
    for (const tab of TABS) {
      const control = button(doc, `${tab.label} ${tabCount(tab.key)}`, 'v2h-tab', () => {
        state.tab = tab.key
        setStatus('')
        render()
      })
      control.dataset.tab = tab.key
      const active = state.tab === tab.key
      toggle(control, 'on', active)
      control.setAttribute?.('aria-selected', String(active))
      tabsHost.append(control)
    }
  }

  function renderSummary() {
    if (!summaryHost) return
    summaryHost.replaceChildren()
    const summary = summaryData()
    const items = [
      ['全部结果', summary.total ?? 0],
      ['日常精选', summary.dailyPicks ?? 0],
      ['待评', summary.pendingReview ?? 0],
      ['实验组', summary.experimentGroups ?? 0],
      ['建议隔离', summary.cleanupSuggested ?? 0],
      ['已过期', summary.expired ?? 0],
      ['隔离中', summary.quarantined ?? 0],
    ]
    for (const [label, value] of items) {
      const card = make(doc, 'div', 'v2h-summaryCard')
      card.append(
        make(doc, 'span', 'v2h-summaryValue', Number(value) || 0),
        make(doc, 'span', 'v2h-summaryLabel', label),
      )
      summaryHost.append(card)
    }
    const reviewer = isRecord(state.data?.reviewer) ? state.data.reviewer : null
    if (reviewer) {
      const review = make(doc, 'div', `v2h-reviewer${reviewer.ready ? ' v2h-reviewer--ready' : ''}`)
      review.append(
        make(doc, 'strong', null, reviewer.label || '在线视觉评价'),
        make(doc, 'span', null, reviewer.note || ''),
      )
      summaryHost.append(review)
    }
  }

  function reviewBadges(item) {
    const host = make(doc, 'div', 'v2h-badges')
    const review = isRecord(item.review) ? item.review : {}
    const status = review.status || 'missing'
    host.append(badge(doc, STATUS_LABELS[status] || '待评', status === 'scored' ? 'ok' : 'warn'))
    if (status === 'scored' && Number.isFinite(review.score)) {
      host.append(badge(doc, `${review.score} 分`, review.hardPass === true ? 'ok' : 'danger'))
    }
    if (status === 'scored' && review.hardPass === false) host.append(badge(doc, '机器未通过', 'danger'))
    if (review.exposure && EXPOSURE_LABELS[review.exposure]) {
      host.append(badge(doc, `曝光 ${EXPOSURE_LABELS[review.exposure]}`))
    }
    if (item.flags?.best) host.append(badge(doc, '当前最佳', 'accent'))
    if (item.flags?.representative) host.append(badge(doc, '实验代表', 'accent'))
    if (item.flags?.control) host.append(badge(doc, '对照', 'accent'))
    if (item.flags?.final) host.append(badge(doc, '最终图', 'ok'))
    if (item.flags?.process) host.append(badge(doc, '过程图'))
    if (item.flags?.duplicate) host.append(badge(doc, '存在重复副本', 'warn'))
    if (item.flags?.quarantined) host.append(badge(doc, '已隔离', 'warn'))
    if (item.verdict) host.append(badge(doc, `用户${VERDICT_LABELS[item.verdict] || item.verdict}`, 'accent'))
    return host
  }

  async function updateVerdict(item, verdict) {
    if (state.busy || !item?.id) return
    state.busy = true
    setStatus('正在保存用户评价…')
    try {
      const result = await call({ action: 'verdict', id: item.id, verdict })
      setStatus(result.message || '用户评价已保存。')
      await refresh({ preserveStatus: true })
    } catch (error) {
      setStatus(safeMessage(error), true)
    } finally {
      state.busy = false
      render()
    }
  }

  function verdictActions(item, compact = false) {
    const host = make(doc, 'div', 'v2h-itemActions')
    for (const key of ['adopted', 'kept', 'rejected', 'pending']) {
      const action = button(
        doc,
        VERDICT_LABELS[key],
        `v2h-button v2h-button--small${item.verdict === key ? ' on' : ''}`,
        () => void updateVerdict(item, key),
      )
      action.dataset.verdict = key
      action.dataset.itemId = item.id
      action.disabled = state.busy
      if (compact && key === 'pending') action.textContent = '取消评价'
      host.append(action)
    }
    return host
  }

  function renderItemCard(item, options = {}) {
    const article = make(doc, 'article', `v2h-card${options.compact ? ' v2h-card--compact' : ''}`)
    article.dataset.uid = item.uid || ''
    if (!options.compact) article.append(itemImage(doc, item))
    const body = make(doc, 'div', 'v2h-cardBody')
    const heading = make(doc, 'div', 'v2h-cardHeading')
    heading.append(
      make(doc, 'h3', 'v2h-cardTitle', item.label || '未命名作品'),
      reviewBadges(item),
    )
    body.append(heading)
    const metaParts = []
    if (item.section) metaParts.push(item.section === 'experiment' ? '实验' : '日常')
    if (item.meta?.base) metaParts.push(`底模 ${item.meta.base}`)
    if (item.meta?.workflow) metaParts.push(`工作流 ${item.meta.workflow}`)
    if (item.meta?.seed !== undefined) metaParts.push(`种子 ${item.meta.seed}`)
    if (item.batchId) metaParts.push(`批次 ${item.batchId}`)
    if (metaParts.length) body.append(make(doc, 'p', 'v2h-meta', metaParts.join(' · ')))
    if (item.review?.reason) body.append(make(doc, 'p', 'v2h-reason', item.review.reason))
    if (item.dependencies?.nodes || item.dependencies?.inputs) {
      body.append(make(
        doc,
        'p',
        'v2h-deps',
        `依赖：节点 ${item.dependencies?.nodes || 0} 个 · 输入素材 ${item.dependencies?.inputs || 0} 项`,
      ))
    }
    if (Array.isArray(item.protectionLabels) && item.protectionLabels.length) {
      body.append(make(doc, 'p', 'v2h-protection', `保护：${item.protectionLabels.join('、')}`))
    }
    if (!options.readOnly) body.append(verdictActions(item, options.compact))
    article.append(body)
    return article
  }

  function emptyState(text) {
    return make(doc, 'div', 'v2h-empty', text)
  }

  function renderDailyPicks() {
    const items = Array.isArray(state.data?.dailyPicks) ? state.data.dailyPicks : []
    if (!items.length) {
      contentHost.append(emptyState('暂无通过在线评价的日常成片。缺评作品已保留在“待评”，其余原始结果仍可追溯。'))
      return
    }
    const grid = make(doc, 'div', 'v2h-grid')
    for (const item of items) grid.append(renderItemCard(item))
    contentHost.append(grid)
  }

  function renderPending() {
    const items = Array.isArray(state.data?.pendingReview) ? state.data.pendingReview : []
    if (!items.length) {
      contentHost.append(emptyState('当前没有待评作品。'))
      return
    }
    const note = make(doc, 'p', 'v2h-panelNote', '缺评、待回执或回执无效的作品不会折算零分，也不判失败。可在此人工采用、收藏或拒绝。')
    contentHost.append(note)
    const grid = make(doc, 'div', 'v2h-grid')
    for (const item of items) grid.append(renderItemCard(item))
    contentHost.append(grid)
  }

  function renderExperiments() {
    const groups = Array.isArray(state.data?.experiments) ? state.data.experiments : []
    if (!groups.length) {
      contentHost.append(emptyState('暂无实验分组。'))
      return
    }
    for (const group of groups) {
      const section = make(doc, 'section', 'v2h-group')
      const heading = make(doc, 'div', 'v2h-groupHeader')
      heading.append(
        make(doc, 'h3', 'v2h-groupTitle', group.title || '实验组'),
        make(doc, 'span', 'v2h-groupMeta', `${group.project || '未命名项目'} · ${group.status || 'unknown'}`),
      )
      section.append(heading)
      const grid = make(doc, 'div', 'v2h-grid v2h-grid--experiment')
      for (const item of Array.isArray(group.items) ? group.items : []) {
        const card = renderItemCard(item)
        if (item.uid === group.representativeUid) card.classList?.add?.('v2h-card--representative')
        if (item.uid === group.controlUid) card.classList?.add?.('v2h-card--control')
        grid.append(card)
      }
      section.append(grid)
      contentHost.append(section)
    }
  }

  function renderAllResults() {
    const items = Array.isArray(state.data?.allResults) ? state.data.allResults : []
    if (!items.length) {
      contentHost.append(emptyState('暂无已收录结果。'))
      return
    }
    const note = make(doc, 'p', 'v2h-panelNote', '这里保留所有原始结果用于追溯；只有通过在线评价的日常成片会进入“日常精选”。')
    contentHost.append(note)
    const list = make(doc, 'div', 'v2h-list')
    for (const item of items) list.append(renderItemCard(item, { compact: true }))
    contentHost.append(list)
  }

  function cleanupCheckbox(uid, kind) {
    const label = make(doc, 'label', 'v2h-check')
    const input = doc.createElement('input')
    input.type = 'checkbox'
    input.checked = state.selected.has(uid)
    input.dataset.cleanupUid = uid
    input.onchange = () => {
      if (input.checked) state.selected.add(uid)
      else state.selected.delete(uid)
      renderContent()
    }
    label.append(input, make(doc, 'span', null, kind === 'expired' ? '选择清理' : '选择隔离'))
    return label
  }

  async function applyCleanup() {
    if (state.busy) return
    const cleanup = state.data?.cleanup
    const ids = [...state.selected]
    if (!cleanup?.planId || !ids.length) {
      setStatus('请先选择要隔离的项目。', true)
      return
    }
    if (typeof globalThis.confirm === 'function') {
      const ok = globalThis.confirm('确认隔离所选项目？文件会移动到可恢复隔离区，并逐项校验路径与内容。')
      if (!ok) return
    }
    state.busy = true
    setStatus('正在校验并隔离所选项目…')
    try {
      const result = await call({ action: 'applyCleanup', planId: cleanup.planId, ids })
      state.selected.clear()
      setStatus(result.message || '所选项目已隔离。')
      await refresh({ preserveStatus: true })
    } catch (error) {
      setStatus(safeMessage(error), true)
    } finally {
      state.busy = false
      render()
    }
  }

  async function expireCleanup() {
    if (state.busy) return
    const cleanup = state.data?.cleanup
    const ids = (Array.isArray(cleanup?.expired) ? cleanup.expired : []).map(item => item.uid).filter(Boolean)
    if (!cleanup?.planId || !ids.length) {
      setStatus('当前没有可清理的过期隔离项。', true)
      return
    }
    if (typeof globalThis.confirm === 'function') {
      const ok = globalThis.confirm('确认清理全部已过期隔离项？过期清理不可恢复，执行前仍会逐项校验内容。')
      if (!ok) return
    }
    state.busy = true
    setStatus('正在校验并清理过期隔离项…')
    try {
      const result = await call({ action: 'expire', planId: cleanup.planId, ids })
      setStatus(result.message || '已清理过期隔离项。')
      await refresh({ preserveStatus: true })
    } catch (error) {
      setStatus(safeMessage(error), true)
    } finally {
      state.busy = false
      render()
    }
  }

  async function restoreItem(uid) {
    if (state.busy || !uid) return
    state.busy = true
    setStatus('正在校验并恢复隔离项目…')
    try {
      const result = await call({ action: 'restore', id: uid })
      setStatus(result.message || '隔离项目已恢复。')
      await refresh({ preserveStatus: true })
    } catch (error) {
      setStatus(safeMessage(error), true)
    } finally {
      state.busy = false
      render()
    }
  }

  async function saveAutomationConfig() {
    if (state.busy) return
    const draft = cloneAutomationConfig(state.configDraft)
    state.busy = true
    setStatus('正在保存自动规则…')
    try {
      const result = await call({ action: 'setConfig', automation: draft })
      state.configDirty = false
      setStatus(result.message || '自动规则已保存。')
      await refresh({ preserveStatus: true })
    } catch (error) {
      setStatus(safeMessage(error), true)
    } finally {
      state.busy = false
      render()
    }
  }

  async function runAutomationNow() {
    if (state.busy) return
    const config = state.data?.automation?.config
    if (!config?.enabled) {
      setStatus('请先保存并启用自动规则。', true)
      return
    }
    if (typeof globalThis.confirm === 'function') {
      const ok = globalThis.confirm('确认立即按已保存的自动规则执行？只会处理启用后新增、归属明确的文件；过期项清理不可恢复。')
      if (!ok) return
    }
    state.busy = true
    setStatus('正在按已启用规则检查并执行…')
    try {
      const result = await call({ action: 'runAutomation' })
      setStatus(result.message || '自动规则执行完成。')
      await refresh({ preserveStatus: true })
    } catch (error) {
      setStatus(safeMessage(error), true)
    } finally {
      state.busy = false
      render()
    }
  }

  function renderAutomationSection() {
    const automation = isRecord(state.data?.automation) ? state.data.automation : {}
    if (!state.configDraft) state.configDraft = cloneAutomationConfig(automation.config)
    const draft = state.configDraft
    const section = make(doc, 'section', 'v2h-cleanupSection v2h-automation')
    const head = make(doc, 'div', 'v2h-sectionHeader')
    const statusText = automation.running
      ? '执行中'
      : draft.enabled ? '已启用（保存后生效）' : '默认关闭'
    head.append(
      make(doc, 'h3', 'v2h-sectionTitle', '自动规则'),
      badge(doc, statusText, draft.enabled ? 'accent' : ''),
    )
    section.append(head)
    section.append(make(
      doc,
      'p',
      'v2h-panelNote',
      '默认不自动处理历史原图。首次启用会从该时刻建立基线，只处理启用后在 Studio 管理目录中新产生、归属明确且命中已启用规则的文件。',
    ))
    if (automation.error) {
      section.append(make(doc, 'p', 'v2h-attention', automation.error))
    }

    const general = make(doc, 'div', 'v2h-configGrid')
    const addCheck = (labelText, checked, onChange) => {
      const label = make(doc, 'label', 'v2h-check')
      const input = doc.createElement('input')
      input.type = 'checkbox'
      input.checked = Boolean(checked)
      input.disabled = state.busy || automation.running === true
      input.onchange = () => {
        onChange(input.checked)
        state.configDirty = true
      }
      label.append(input, make(doc, 'span', null, labelText))
      return label
    }
    general.append(
      addCheck('启用自动规则', draft.enabled, value => { draft.enabled = value }),
      addCheck('启动时运行一次', draft.onStart, value => { draft.onStart = value }),
      addCheck('自动清理已过期隔离项', draft.expire, value => { draft.expire = value }),
    )
    const intervalLabel = make(doc, 'label', 'v2h-field')
    intervalLabel.append(make(doc, 'span', null, '定时间隔（分钟，0 为仅启动/手动）'))
    const intervalInput = doc.createElement('input')
    intervalInput.type = 'number'
    intervalInput.min = '0'
    intervalInput.max = '1440'
    intervalInput.step = '1'
    intervalInput.value = String(draft.intervalMinutes)
    intervalInput.disabled = state.busy || automation.running === true
    intervalInput.onchange = () => {
      const value = Number(intervalInput.value)
      if (Number.isFinite(value)) draft.intervalMinutes = Math.max(0, Math.min(1440, Math.trunc(value)))
      state.configDirty = true
    }
    intervalLabel.append(intervalInput)
    const limitLabel = make(doc, 'label', 'v2h-field')
    limitLabel.append(make(doc, 'span', null, '单次最多处理数量'))
    const limitInput = doc.createElement('input')
    limitInput.type = 'number'
    limitInput.min = '1'
    limitInput.max = '100'
    limitInput.step = '1'
    limitInput.value = String(draft.maxItemsPerRun)
    limitInput.disabled = state.busy || automation.running === true
    limitInput.onchange = () => {
      const value = Number(limitInput.value)
      if (Number.isFinite(value)) draft.maxItemsPerRun = Math.max(1, Math.min(100, Math.trunc(value)))
      state.configDirty = true
    }
    limitLabel.append(limitInput)
    general.append(intervalLabel, limitLabel)
    section.append(general)

    const rules = make(doc, 'div', 'v2h-configRules')
    rules.append(
      make(doc, 'span', 'v2h-configLabel', '自动隔离规则'),
      addCheck('机器淘汰（保留 3 日）', draft.rules.machineRejected, value => { draft.rules.machineRejected = value }),
      addCheck('用户拒绝（保留 7 日）', draft.rules.userRejected, value => { draft.rules.userRejected = value }),
      addCheck('重复副本（保留 3 日）', draft.rules.duplicate, value => { draft.rules.duplicate = value }),
      addCheck('已结束任务临时文件（保留 1 日）', draft.rules.temp, value => { draft.rules.temp = value }),
    )
    section.append(rules)

    const actions = make(doc, 'div', 'v2h-itemActions')
    const save = button(doc, '保存自动规则', 'v2h-button v2h-button--accent', () => void saveAutomationConfig())
    save.dataset.action = 'saveConfig'
    save.disabled = state.busy || automation.running === true
    const run = button(doc, '立即运行已保存规则', 'v2h-button', () => void runAutomationNow())
    run.dataset.action = 'runAutomation'
    run.disabled = state.busy
      || automation.running === true
      || automation.config?.enabled !== true
    actions.append(save, run)
    section.append(actions)

    const last = isRecord(automation.lastRun) ? automation.lastRun : {}
    if (last.at) {
      const label = AUTOMATION_LABELS[last.status] || last.status || '已执行'
      const trigger = AUTOMATION_TRIGGERS[last.trigger] || ''
      const detail = last.message || `隔离 ${last.quarantined || 0} 项，清理过期 ${last.expired || 0} 项。`
      section.append(make(
        doc,
        'p',
        'v2h-configStatus',
        `最近执行：${formatTimestamp(last.at) || '刚刚'}${trigger ? `（${trigger}）` : ''} · ${label} · ${detail}`,
      ))
    }
    const baseline = formatTimestamp(automation.baselineAt)
    if (baseline) section.append(make(doc, 'p', 'v2h-configStatus', `自动规则基线：${baseline}`))
    contentHost.append(section)
  }

  function renderCleanup() {
    const cleanup = isRecord(state.data?.cleanup) ? state.data.cleanup : {}
    const note = make(doc, 'p', 'v2h-panelNote', '当前为只读清理预览，尚未移动任何文件。机器淘汰默认建议隔离 3 日，用户拒绝默认保留 7 日。')
    contentHost.append(note)
    renderAutomationSection()

    const suggested = Array.isArray(cleanup.suggested) ? cleanup.suggested : []
    const suggestedSection = make(doc, 'section', 'v2h-cleanupSection')
    const suggestedHead = make(doc, 'div', 'v2h-sectionHeader')
    suggestedHead.append(
      make(doc, 'h3', 'v2h-sectionTitle', `建议隔离 ${suggested.length}`),
      button(doc, '全选建议', 'v2h-button v2h-button--small', () => {
        for (const item of suggested) if (item.uid) state.selected.add(item.uid)
        renderContent()
      }),
    )
    suggestedSection.append(suggestedHead)
    if (!suggested.length) {
      suggestedSection.append(emptyState('当前没有可建议隔离的项目。采用、收藏、引用、未结束批次、外部文件和归属未知项目均受保护。'))
    } else {
      const list = make(doc, 'div', 'v2h-cleanupList')
      for (const item of suggested) {
        const row = make(doc, 'div', 'v2h-cleanupRow')
        const main = make(doc, 'div', 'v2h-cleanupMain')
        main.append(
          cleanupCheckbox(item.uid, 'suggested'),
          make(doc, 'strong', 'v2h-cleanupTitle', item.label || '作品'),
          make(doc, 'span', 'v2h-cleanupReason', item.reasonLabel || '建议隔离'),
          make(doc, 'span', 'v2h-cleanupMeta', `保留 ${item.retentionDays} 日 · ${item.shaShort || ''}`),
        )
        row.append(main)
        list.append(row)
      }
      suggestedSection.append(list)
      const apply = button(doc, `确认隔离所选（${state.selected.size}）`, 'v2h-button v2h-button--danger', () => void applyCleanup())
      apply.dataset.action = 'applyCleanup'
      apply.disabled = state.busy || state.selected.size === 0
      suggestedSection.append(apply)
    }
    contentHost.append(suggestedSection)

    const expired = Array.isArray(cleanup.expired) ? cleanup.expired : []
    const expiredSection = make(doc, 'section', 'v2h-cleanupSection')
    expiredSection.append(make(doc, 'h3', 'v2h-sectionTitle', `已过期 ${expired.length}`))
    if (!expired.length) {
      expiredSection.append(emptyState('当前没有超过保留期的隔离项。'))
    } else {
      const list = make(doc, 'div', 'v2h-cleanupList')
      for (const item of expired) {
        list.append(make(doc, 'div', 'v2h-cleanupRow', `${item.label || '隔离项'} · ${item.reasonLabel || '已过期'} · ${item.shaShort || ''}`))
      }
      const expire = button(doc, `清理已过期（${expired.length}）`, 'v2h-button v2h-button--danger', () => void expireCleanup())
      expire.dataset.action = 'expire'
      expire.disabled = state.busy
      expiredSection.append(list, expire)
    }
    contentHost.append(expiredSection)

    const quarantined = Array.isArray(cleanup.quarantined) ? cleanup.quarantined : []
    const quarantinedSection = make(doc, 'section', 'v2h-cleanupSection')
    quarantinedSection.append(make(doc, 'h3', 'v2h-sectionTitle', `隔离中 ${quarantined.length}`))
    if (!quarantined.length) {
      quarantinedSection.append(emptyState('当前没有隔离中的文件。'))
    } else {
      const list = make(doc, 'div', 'v2h-cleanupList')
      for (const item of quarantined) {
        const row = make(doc, 'div', 'v2h-cleanupRow')
        const main = make(doc, 'div', 'v2h-cleanupMain')
        const remaining = item.remainingDays === null || item.remainingDays === undefined
          ? '旧 SOP 隔离项'
          : item.remainingDays > 0 ? `剩余 ${item.remainingDays} 日` : '已到期'
        main.append(
          make(doc, 'strong', 'v2h-cleanupTitle', item.label || '隔离项'),
          make(doc, 'span', 'v2h-cleanupReason', `${item.reasonLabel || '隔离'} · ${remaining}`),
          make(doc, 'span', 'v2h-cleanupMeta', item.shaShort || ''),
        )
        const restore = button(doc, '恢复', 'v2h-button v2h-button--small', () => void restoreItem(item.uid))
        restore.dataset.action = 'restore'
        restore.dataset.itemId = item.uid
        restore.disabled = state.busy || item.canRestore !== true
        restore.title = item.canRestore ? '校验内容后恢复到原位置' : (item.restoreBlockedReason || '当前不能恢复')
        row.append(main, restore)
        list.append(row)
      }
      quarantinedSection.append(list)
    }
    contentHost.append(quarantinedSection)

    const attention = Array.isArray(cleanup.attention) ? cleanup.attention : []
    if (attention.length) {
      const attentionSection = make(doc, 'section', 'v2h-cleanupSection v2h-cleanupSection--attention')
      attentionSection.append(make(doc, 'h3', 'v2h-sectionTitle', `需要核对 ${attention.length}`))
      for (const item of attention) {
        attentionSection.append(make(doc, 'p', 'v2h-attention', `${item.label || '隔离项'}：${item.reason || '内容校验未通过'}`))
      }
      contentHost.append(attentionSection)
    }

    const protectedCounts = isRecord(cleanup.protected?.counts) ? cleanup.protected.counts : {}
    const protectedLabels = isRecord(cleanup.protected?.labels) ? cleanup.protected.labels : {}
    const entries = Object.entries(protectedCounts)
    if (entries.length) {
      const protection = make(doc, 'section', 'v2h-cleanupSection')
      protection.append(make(doc, 'h3', 'v2h-sectionTitle', '已保护项目'))
      const badges = make(doc, 'div', 'v2h-badges')
      for (const [reason, count] of entries) {
        badges.append(badge(doc, `${protectedLabels[reason] || reason} ${count}`, 'ok'))
      }
      protection.append(badges)
      contentHost.append(protection)
    }
  }

  function renderContent() {
    if (!contentHost) return
    contentHost.replaceChildren()
    if (state.loading && !state.data) {
      contentHost.append(emptyState('正在读取作品、在线评价与清理预览…'))
      return
    }
    if (!state.data) {
      contentHost.append(emptyState('暂无屋务数据。'))
      return
    }
    if (state.tab === 'dailyPicks') renderDailyPicks()
    else if (state.tab === 'pendingReview') renderPending()
    else if (state.tab === 'experiments') renderExperiments()
    else if (state.tab === 'allResults') renderAllResults()
    else renderCleanup()
  }

  function render() {
    if (!dialog) return
    renderTabs()
    renderSummary()
    renderContent()
  }

  async function refresh(options = {}) {
    if (destroyed) return null
    const ticket = ++requestSequence
    state.loading = true
    state.requestId = ticket
    if (!options.preserveStatus) setStatus('')
    render()
    try {
      const data = await call({ action: 'board' })
      if (destroyed || ticket !== requestSequence) return null
      state.data = data
      if (!state.configDirty || !state.configDraft) {
        state.configDraft = cloneAutomationConfig(data.automation?.config)
      }
      state.loading = false
      const activeIds = new Set((data.cleanup?.suggested || []).map(item => item.uid))
      state.selected = new Set([...state.selected].filter(uid => activeIds.has(uid)))
      if (!options.preserveStatus) setStatus('')
      render()
      return data
    } catch (error) {
      if (destroyed || ticket !== requestSequence) return null
      state.loading = false
      setStatus(safeMessage(error), true)
      render()
      return null
    }
  }

  function open() {
    if (destroyed) return
    ensureDialog()
    state.open = true
    dialog.hidden = false
    doc.body?.classList?.add?.('v2h-open')
    void refresh()
  }

  function close() {
    state.open = false
    if (dialog) dialog.hidden = true
    doc.body?.classList?.remove?.('v2h-open')
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    close()
    if (typeof entry.removeEventListener === 'function') {
      entry.removeEventListener('click', entryHandler)
    } else if (entry.onclick === entryHandler) {
      entry.onclick = null
    }
    try { dialog?.remove?.() } catch {}
    dialog = null
    panel = null
    tabsHost = null
    summaryHost = null
    statusHost = null
    contentHost = null
  }

  const entryHandler = event => {
    event?.preventDefault?.()
    open()
  }
  if (typeof entry.addEventListener === 'function') entry.addEventListener('click', entryHandler)
  else entry.onclick = entryHandler
  if (!entry.getAttribute?.('aria-haspopup')) entry.setAttribute?.('aria-haspopup', 'dialog')
  if (!entry.title) entry.title = '作品屋务：选片、待评、实验对照与安全清理预览'

  return {
    open,
    close,
    refresh,
    destroy,
    state: () => ({
      ...state,
      selected: [...state.selected],
      dialog,
      content: contentHost,
      status: statusHost,
      tabs: tabsHost,
      summary: summaryHost,
    }),
  }
}
