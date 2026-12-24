;(() => {
  'use strict'

  const win = window
  const doc = document
  const KIND_LABELS = { base: '底模', lora: 'LoRA', workflow: '工作流', skill: '专用 Skill' }
  const PLAN_LABELS = { import: '导入计划', archive: '归档计划', quarantine: '隔离计划', restore: '恢复计划', delete: '永久删除计划' }
  const ROLE_LABELS = { admin: '资源管理', vision: '参考图分析', lab: '实验助手', create: '提示强化', review: '作品评审' }
  const UPSCALE_MODES = [
    ['manual', '手动触发（默认）'],
    ['adopted', '采用时自动'],
    ['best', '最佳结果自动'],
  ]
  const TASTE_SCOPES = [
    ['project', '项目'], ['topic', '题材'], ['technical', '技术质量'], ['personal', '用户偏好'],
  ]
  const EVIDENCE_LABELS = {
    user: '用户明确反馈',
    'explicit-review': '作品明确反馈',
    'explicit-request': '明确创作要求',
  }
  const HOUSE_RULES = [
    ['machineRejected', '隔离机器淘汰作品（3 日）'],
    ['userRejected', '隔离用户拒绝作品（7 日）'],
    ['duplicate', '隔离重复副本（3 日）'],
    ['temp', '隔离无依赖临时文件（1 日）'],
  ]
  const ITERATE_STATUS = {
    planned: '仅预览', registered: '已登记', queued: '已排队', running: '运行中', planning: '规划中',
    iterating: '迭代中', active: '进行中', paused: '已暂停', completed: '已完成', cancelled: '已取消',
    failed: '失败', stopped: '已停止', uncertain: '结果待核对',
  }
  const RESEARCH_STATUS = {
    draft: '草稿', queued: '已入队', running: '运行中', paused: '已暂停',
    completed: '已完成', cancelled: '已取消', uncertain: '结果待核对', failed: '失败',
  }
  const STEP_STATUS = {
    pending: '待处理', checking: '核验中', dispatching: '派发中', completed: '已完成',
    paused: '已暂停', cancelled: '已取消', uncertain: '结果待核对', failed: '失败',
  }
  const DISCOVERY_ARCHITECTURES = ['sdxl', 'sd15', 'flux', 'krea2', 'moss']

  function ensureCss() {
    if (typeof doc.querySelector !== 'function') return
    if (doc.querySelector('link[href="c2-manage.css"],link[href$="/c2-manage.css"]')) return
    const link = doc.createElement('link')
    link.rel = 'stylesheet'
    link.href = 'c2-manage.css'
    ;(doc.head || doc.documentElement)?.append(link)
  }

  function h(tag, props, ...children) {
    const node = doc.createElement(tag)
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null || value === false) continue
        if (key === 'className') node.className = String(value)
        else if (key === 'text') node.textContent = String(value)
        else if (key === 'dataset') {
          for (const [name, item] of Object.entries(value)) if (item !== undefined && item !== null) node.dataset[name] = String(item)
        } else if (key === 'style' && typeof value === 'object') {
          for (const [name, item] of Object.entries(value)) node.style[name] = String(item)
        } else if (key in node) {
          try { node[key] = value } catch { node.setAttribute(key, String(value)) }
        } else node.setAttribute(key, value === true ? '' : String(value))
      }
    }
    appendChildren(node, children)
    return node
  }

  function appendChildren(node, children) {
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue
      if (Array.isArray(child)) appendChildren(node, child)
      else if (typeof child === 'string' || typeof child === 'number') node.append(doc.createTextNode(String(child)))
      else node.append(child)
    }
  }

  function clear(node) {
    if (!node) return node
    if (typeof node.replaceChildren === 'function') node.replaceChildren()
    else node.textContent = ''
    return node
  }

  function button(label, handler, variant = '') {
    const node = h('button', { type: 'button', className: 'c2m-button ' + variant, text: label })
    if (typeof handler === 'function') node.onclick = event => Promise.resolve().then(() => handler(event)).catch(error => {
      if (win.B?.toast) win.B.toast(safeError(error))
    })
    return node
  }

  function select(options, value, props = {}) {
    const node = h('select', { className: 'c2m-input', ...props })
    for (const optionValue of options || []) {
      const pair = Array.isArray(optionValue) ? optionValue : [optionValue, optionValue]
      node.append(h('option', { value: String(pair[0]), text: String(pair[1]) }))
    }
    if (value !== undefined && value !== null) node.value = String(value)
    return node
  }

  function field(label, control, hint = '') {
    const node = h('label', { className: 'c2m-field' }, h('span', { className: 'c2m-label', text: label }), control)
    if (hint) node.append(h('small', { className: 'c2m-hint', text: hint }))
    return node
  }

  function checkbox(label, props = {}) {
    const input = h('input', { type: 'checkbox', ...props })
    const wrap = h('label', { className: 'c2m-check' }, input, h('span', { text: label }))
    return { wrap, input }
  }

  function toast(message) {
    if (win.B?.toast) win.B.toast(message)
  }

  function cleanText(value, max = 500) {
    const text = String(value ?? '')
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
      .replace(/\b(?:https?|ftp|file|data|javascript|vbscript):(?:\/\/)?[^\s"'<>]+/gi, '［链接已隐藏］')
      .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s"'<>|，。；;：:]*/g, '［路径已隐藏］')
      .replace(/(^|[^A-Za-z0-9_.-])\/(?:[^\s"'<>/]+\/)+[^\s"'<>|，。；;：:]*/g, '$1［路径已隐藏］')
      .replace(/\s+/g, ' ')
      .trim()
    const limit = Number.isFinite(Number(max)) && Number(max) > 0 ? Number(max) : 500
    return text.length > limit ? text.slice(0, Math.max(0, limit - 1)) + '…' : text
  }

  function safeError(error, fallback = '请求未完成，请稍后重试') {
    return cleanText(error?.message || error || '', 420) || fallback
  }

  function formatBytes(value) {
    const number = Number(value)
    if (!Number.isFinite(number) || number < 0) return '未知'
    if (number < 1024) return Math.round(number) + ' B'
    const units = ['KiB', 'MiB', 'GiB', 'TiB']
    let scaled = number / 1024
    let index = 0
    while (scaled >= 1024 && index < units.length - 1) { scaled /= 1024; index += 1 }
    return (scaled >= 100 ? scaled.toFixed(0) : scaled >= 10 ? scaled.toFixed(1) : scaled.toFixed(2)) + ' ' + units[index]
  }

  function formatTime(value) {
    if (!value) return '未知时间'
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return cleanText(value, 40)
    try { return date.toLocaleString('zh-CN', { hour12: false }) } catch { return date.toISOString().slice(0, 16).replace('T', ' ') }
  }

  function shortHash(value) {
    const text = String(value || '')
    return text.length > 12 ? text.slice(0, 12) + '…' : text || '无'
  }

  function noticeNode() {
    return h('p', { className: 'c2m-notice', role: 'status', 'aria-live': 'polite', hidden: true })
  }

  function showNotice(node, message, tone = 'info') {
    if (!node) return
    const text = cleanText(message, 600)
    node.textContent = text
    node.dataset.tone = tone
    node.hidden = !text
  }

  function pageHead(title, subtitle, actions = []) {
    return h('header', { className: 'c2m-head' },
      h('div', { className: 'c2m-heading' },
        h('h2', { text: title }),
        subtitle ? h('p', { text: subtitle }) : null,
      ),
      h('div', { className: 'c2m-head-actions' }, actions),
    )
  }

  function shell(host, title, subtitle) {
    host.classList.add('c2m-host')
    const page = h('section', { className: 'c2m-page' })
    const notice = noticeNode()
    page.append(notice)
    host.append(page)
    return { page, notice }
  }

  function summaryGrid(entries) {
    return h('div', { className: 'c2m-summary' }, entries.map(([label, value, note]) =>
      h('article', { className: 'c2m-stat' },
        h('span', { text: label }),
        h('strong', { text: String(value) }),
        note ? h('small', { text: note }) : null,
      )))
  }

  function tabs(entries, active, onChange) {
    const bar = h('div', { className: 'c2m-tabs', role: 'tablist', 'aria-label': '功能分区' })
    const nodes = new Map()
    for (const [key, label] of entries) {
      const tab = h('button', { type: 'button', className: 'c2m-tab', role: 'tab', text: label })
      tab.onclick = () => onChange(key)
      nodes.set(key, tab)
      bar.append(tab)
    }
    const sync = value => {
      for (const [key, node] of nodes) {
        const selected = key === value
        node.classList.toggle('is-active', selected)
        node.setAttribute('aria-selected', selected ? 'true' : 'false')
      }
    }
    sync(active)
    return { bar, sync }
  }

  function modal(host, title, body, footer) {
    const returnFocus = doc.activeElement
    const backdrop = h('div', { className: 'c2m-modal-backdrop', role: 'presentation' })
    const box = h('section', { className: 'c2m-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title })
    const closeButton = button('关闭 ×', () => close(), 'c2m-ghost')
    const head = h('header', { className: 'c2m-modal-head' }, h('h3', { text: title }), closeButton)
    const content = h('div', { className: 'c2m-modal-body' }, body)
    box.append(head, content)
    if (footer) box.append(h('footer', { className: 'c2m-modal-foot' }, footer))
    backdrop.append(box)
    const onKey = event => { if (event.key === 'Escape') close() }
    function close() {
      if (!backdrop.isConnected) return
      backdrop.remove()
      win.removeEventListener?.('keydown', onKey)
      try { returnFocus?.focus?.() } catch {}
    }
    backdrop.onclick = event => { if (event.target === backdrop) close() }
    win.addEventListener?.('keydown', onKey)
    host.append(backdrop)
    const first = box.querySelector?.('input,select,textarea,button')
    try { first?.focus?.() } catch {}
    return { backdrop, box, content, close }
  }

  async function request(route, body) {
    if (typeof win.B?.api !== 'function') throw Error('Studio 接口尚未就绪')
    return await win.B.api(route, body)
  }

  async function withBusy(node, task) {
    if (node) node.disabled = true
    try { return await task() } finally { if (node) node.disabled = false }
  }

  function dependencyLabel(dependency) {
    if (!dependency || typeof dependency !== 'object') return ''
    return (KIND_LABELS[dependency.kind] || dependency.kind || '依赖') + '：' + cleanText(dependency.name || dependency.id || '', 120)
  }

  function imageSrc(raw) {
    if (!raw || typeof raw !== 'string') return ''
    if (typeof win.B?.image === 'function') {
      try {
        const value = win.B.image(raw)
        if (typeof value === 'string' && value) return value
        if (value && typeof value.src === 'string' && value.src) return value.src
        return ''
      } catch { return '' }
    }
    return fallbackImageSrc(raw)
  }

  function fallbackImageSrc(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return ''
    const value = raw.trim()
    if (/[\u0000-\u001f\u007f-\u009f\\]/.test(value) || value.startsWith('//')) return ''
    let parsed
    try { parsed = new URL(value, win.location?.href || 'http://localhost/') } catch { return '' }
    const base = win.location?.origin || parsed.origin
    if (parsed.origin !== base || !['http:', 'https:'].includes(parsed.protocol)) return ''
    const route = parsed.pathname.split('/').pop() || ''
    if (!['image', 'gallery-image', 'reference', 'upscale-image'].includes(route)) return ''
    const id = parsed.searchParams.get('id') || ''
    if (!id || id.length > 512 || /[\u0000-\u001f\u007f-\u009f]/.test(id)) return ''
    if (route === 'reference' && !/^[a-f0-9]{64}\.(?:png|webp|jpg)$/.test(id)) return ''
    if (route === 'gallery-image' && !/^[0-9a-f]{64}$/.test(id)) return ''
    return parsed.pathname + parsed.search
  }

  function safeImg(src, alt = '') {
    if (!src) return h('div', { className: 'c2m-image-empty', text: '暂无预览' })
    const img = h('img', { src, alt, loading: 'lazy', decoding: 'async' })
    img.onerror = () => {
      const placeholder = h('div', { className: 'c2m-image-empty', text: '图片暂不可用' })
      img.replaceWith?.(placeholder)
    }
    return img
  }

  function labelValue(label, value) {
    if (value === undefined || value === null || value === '') return null
    return h('div', { className: 'c2m-kv' }, h('span', { text: label }), h('strong', { text: cleanText(value, 500) }))
  }

  function jsonPretty(value) {
    try { return cleanText(JSON.stringify(value, null, 2), 4000) } catch { return cleanText(value, 4000) }
  }

  async function renderAdmin(host, key, state) {
    const base = shell(host, '', '')
    let tab = key === 'flows' ? 'workflows' : key === 'models' ? 'models' : key === 'admin' ? 'overview' : 'models'
    let data = null
    let upscaleInfo = null
    let upscaleError = ''
    let detection = null
    let inbox = []
    let inboxLoaded = false
    let currentItems = []
    let currentList = null
    let currentCount = null
    let currentSearch = null
    let currentTabHost = null
    let busy = false
    let activeDialog = null

    const refreshButton = button('刷新', () => void refreshState(true))
    const detectButton = button('快速检测', () => void detectNow())
    const scanButton = button('更新档案', () => void scanNow(), 'c2m-primary')
    const head = pageHead(key === 'admin' ? '资源管理' : '资源库', '本地资源、导入、隔离、恢复与工作流清单均来自真实目录。', [
      refreshButton, detectButton, scanButton,
    ])
    const summaryHost = h('div')
    const tabEntries = [
      ['overview', '概览'],
      ['models', '模型'],
      ['workflows', '工作流'],
      ['skills', '专用 Skill'],
      ['upscale', '超分'],
      ['inbox', '收件箱'],
      ['archive', '归档与隔离'],
      ['plans', '待确认计划'],
    ]
    const tabBar = tabs(tabEntries, tab, next => { tab = next; renderTab() })
    currentTabHost = h('div', { className: 'c2m-tab-host' })
    base.page.append(head, summaryHost, tabBar.bar, currentTabHost)

    function ensureAlive() { return !state.closed }

    function renderSummary() {
      clear(summaryHost)
      const manifest = data?.manifest || {}
      const summary = manifest.summary || {}
      const byKind = summary.byKind || {}
      summaryHost.append(summaryGrid([
        ['底模', byKind.base || 0, '受管与已登记'],
        ['LoRA', byKind.lora || 0, '含加速与技术模型'],
        ['工作流', byKind.workflow || 0, '真实模板数量'],
        ['待确认计划', data?.plans?.length || 0, '执行前必须人工确认'],
        ['归档/隔离', data?.removed?.length || 0, '可恢复或校验后删除'],
        ['收件箱', data?.inboxCount || 0, '等待生成导入计划'],
      ]))
      if (manifest.scannedAt) {
        summaryHost.append(h('p', { className: 'c2m-meta', text: '最近完整扫描：' + formatTime(manifest.scannedAt) + ' · 校验值 ' + shortHash(manifest.summary?.digest || manifest.scannedAt) }))
      }
    }

    function itemCard(item) {
      const metadata = item.metadata || {}
      const badges = h('div', { className: 'c2m-badges' },
        h('span', { className: 'c2m-badge', text: KIND_LABELS[item.kind] || item.kind }),
        h('span', { className: 'c2m-badge ' + (item.available ? 'is-ok' : 'is-warn'), text: item.available ? '本地可用' : '文件缺失' }),
        item.managed ? h('span', { className: 'c2m-badge', text: '受管目录' }) : h('span', { className: 'c2m-badge', text: '目录外' }),
      )
      const refs = Array.isArray(item.referencedBy) ? item.referencedBy : []
      // 危险操作（红色「归档移除」）默认收进「更多」，卡片主区只留安全动作。
      const morePanel = h('div', { className: 'c2m-more-panel', hidden: true },
        button('归档移除', () => void createRemovePlan('archive', item), 'c2m-danger'),
      )
      const moreButton = button('更多', () => {
        morePanel.hidden = !morePanel.hidden
        moreButton.setAttribute('aria-expanded', morePanel.hidden ? 'false' : 'true')
      }, 'c2m-ghost')
      moreButton.setAttribute('aria-expanded', 'false')
      return h('article', { className: 'c2m-card' },
        h('div', { className: 'c2m-card-head' }, h('div', { className: 'c2m-card-title' }, h('strong', { text: cleanText(item.name, 220) }), badges)),
        h('p', { className: 'c2m-meta', text: [item.family, item.size ? formatBytes(item.size) : '', '校验值 ' + shortHash(item.fingerprint)].filter(Boolean).join(' · ') }),
        metadata.title || metadata.author || metadata.version
          ? h('p', { className: 'c2m-meta', text: [metadata.title, metadata.author, metadata.version].filter(Boolean).join(' · ') })
          : null,
        refs.length ? h('p', { className: 'c2m-warning', text: '被 ' + refs.length + ' 个资源引用：' + refs.slice(0, 3).map(dependencyLabel).join('；') }) : null,
        h('div', { className: 'c2m-card-actions' },
          button('详情与档案', () => openDetail(item)),
          item.managed ? button('隔离停用', () => void createRemovePlan('quarantine', item)) : null,
          item.managed ? moreButton : null,
        ),
        item.managed ? morePanel : null,
      )
    }

    function renderInventoryList() {
      if (!currentList) return
      const needle = currentSearch?.value?.trim().toLowerCase() || ''
      const shown = currentItems.filter(item => {
        const hay = [item.name, item.family, item.metadata?.title, item.metadata?.author, item.metadata?.version].filter(Boolean).join(' ').toLowerCase()
        return !needle || hay.includes(needle)
      })
      clear(currentList)
      if (currentCount) currentCount.textContent = '显示 ' + shown.length + ' / ' + currentItems.length + ' 项'
      if (!shown.length) {
        currentList.append(h('p', { className: 'c2m-empty', text: needle ? '没有匹配的资源。' : '当前没有已登记的该类资源，请先更新档案或从收件箱导入。' }))
        return
      }
      currentList.append(h('div', { className: 'c2m-card-grid' }, shown.map(itemCard)))
    }

    function renderInventoryTab(kind) {
      const kinds = kind === 'models' ? new Set(['base', 'lora']) : null
      currentItems = Array.isArray(data?.manifest?.items)
        ? data.manifest.items.filter(item => kinds ? kinds.has(item.kind) : item.kind === kind)
        : []
      currentSearch = h('input', { className: 'c2m-input', type: 'search', placeholder: '搜索名称、架构或资料', 'aria-label': '搜索资源' })
      currentCount = h('span', { className: 'c2m-count' })
      currentList = h('div', { className: 'c2m-list' })
      currentSearch.oninput = renderInventoryList
      currentTabHost.append(
        h('div', { className: 'c2m-toolbar' }, currentSearch, currentCount),
        currentList,
      )
      renderInventoryList()
    }

    function renderOverviewTab() {
      const issues = Array.isArray(data?.manifest?.issues) ? data.manifest.issues : []
      const changes = Array.isArray(data?.manifest?.changes) ? data.manifest.changes : []
      const audit = Array.isArray(data?.audit) ? data.audit : []
      const roots = data?.roots || {}
      currentTabHost.append(
        h('div', { className: 'c2m-two-col' },
          h('section', { className: 'c2m-panel' },
            h('h3', { text: '模型目录' }),
            h('p', { className: 'c2m-meta', text: '底模目录：' + ((roots.base || []).map(item => item.label).join('、') || '未配置') }),
            h('p', { className: 'c2m-meta', text: 'LoRA 目录：' + ((roots.lora || []).map(item => item.label).join('、') || '未配置') }),
            h('div', { className: 'c2m-card-actions' },
              button('在设置里添加目录', () => win.B?.open?.('settings')),
            ),
            ...issues.map(issue => h('p', { className: 'c2m-warning', text: cleanText(issue.message || issue.code, 300) })),
          ),
          h('section', { className: 'c2m-panel' },
            h('h3', { text: '最近变化' }),
            changes.length
              ? h('ul', { className: 'c2m-plain-list' }, changes.slice(0, 16).map(change => h('li', { text: cleanText((change.type || '变化') + ' · ' + (KIND_LABELS[change.kind] || change.kind || '资源') + ' · ' + (change.name || ''), 220) })))
              : h('p', { className: 'c2m-empty', text: '相比上次清单没有新增或缺失变化。' }),
          ),
        ),
        detection ? renderDetection() : null,
        h('section', { className: 'c2m-panel' },
          h('h3', { text: '最近操作记录' }),
          audit.length
            ? h('div', { className: 'c2m-table-wrap' }, h('table', { className: 'c2m-table' },
              h('thead', {}, h('tr', {}, ['时间', '操作', '对象', '结果', '说明'].map(text => h('th', { text })))),
              h('tbody', {}, audit.slice(0, 30).map(row => h('tr', {},
                h('td', { text: formatTime(row.at || row.createdAt) }),
                h('td', { text: cleanText(row.action || '', 80) }),
                h('td', { text: cleanText(row.target || '', 120) }),
                h('td', { text: cleanText(row.result || '', 80) }),
                h('td', { text: cleanText(row.summary || '', 240) }),
              ))),
            ))
            : h('p', { className: 'c2m-empty', text: '暂无操作记录。' }),
        ),
      )
    }

    function renderDetection() {
      const summary = detection.summary || {}
      const changes = Array.isArray(detection.changes) ? detection.changes : []
      return h('section', { className: 'c2m-panel' },
        h('h3', { text: '快速检测' }),
        h('p', { className: 'c2m-meta', text: '新增 ' + (summary.new || 0) + ' · 缺失 ' + (summary.missing || 0) + ' · 变化 ' + (summary.changed || 0) + ' · 收件箱 ' + (summary.inbox || 0) }),
        detection.requiresFullScan ? h('p', { className: 'c2m-warning', text: '检测发现变化，请执行“更新档案”进行完整校验。' }) : null,
        changes.length ? h('ul', { className: 'c2m-plain-list' }, changes.slice(0, 30).map(change => h('li', { text: cleanText((change.type || '') + ' · ' + (change.name || ''), 220) }))) : null,
      )
    }

    function renderUpscaleTab() {
      currentTabHost.append(h('section', { className: 'c2m-panel' },
        h('h3', { text: '超分模型' }),
        h('div', { className: 'c2m-chip-list' }, h('span', { className: 'c2m-chip', text: 'SeedVR2 7B' })),
        upscaleError ? h('p', { className: 'c2m-warning', text: '超分服务暂不可用：' + upscaleError }) : null,
        h('h3', { text: '放大倍率' }),
        h('p', { className: 'c2m-hint', text: '仅使用 SeedVR2 7B，倍率在作品库或主预览的超分入口中选择。' }),
      ))
    }

    async function loadInbox() {
      showNotice(base.notice, '正在读取收件箱…')
      try {
        const result = await request('v2-admin', { action: 'inbox' })
        if (!ensureAlive()) return
        inbox = Array.isArray(result.items) ? result.items : []
        inboxLoaded = true
        showNotice(base.notice, inbox.length ? '已读取 ' + inbox.length + ' 个收件箱文件。' : '收件箱当前为空。')
      } catch (error) {
        if (!ensureAlive()) return
        inboxLoaded = true
        showNotice(base.notice, safeError(error), 'error')
      }
      renderInboxTab()
    }

    function renderInboxTab() {
      clear(currentTabHost)
      const refresh = button('刷新收件箱', () => void loadInbox())
      currentTabHost.append(h('div', { className: 'c2m-toolbar' }, h('strong', { text: '收件箱导入' }), refresh))
      if (!inboxLoaded) {
        currentTabHost.append(h('p', { className: 'c2m-empty', text: '正在读取收件箱…' }))
        return
      }
      if (!inbox.length) {
        currentTabHost.append(h('p', { className: 'c2m-empty', text: '收件箱为空。将本地文件放入受管收件箱后刷新，可先生成导入计划再确认。' }))
        return
      }
      currentTabHost.append(h('div', { className: 'c2m-list' }, inbox.map(item =>
        h('article', { className: 'c2m-card c2m-row-card' },
          h('div', {},
            h('strong', { text: cleanText(item.name, 240) }),
            h('p', { className: 'c2m-meta', text: (item.detected || '文件') + ' · ' + formatBytes(item.size) + ' · ' + formatTime(item.modifiedAt) }),
          ),
          item.supported ? button('生成导入计划', () => openImport(item), 'c2m-primary') : h('span', { className: 'c2m-badge is-warn', text: '类型不受支持' }),
        ))))
    }

    function renderArchiveTab() {
      const removed = Array.isArray(data?.removed) ? data.removed : []
      if (!removed.length) {
        currentTabHost.append(h('p', { className: 'c2m-empty', text: '当前没有已归档或已隔离资源。' }))
        return
      }
      currentTabHost.append(h('div', { className: 'c2m-list' }, removed.map(record =>
        h('article', { className: 'c2m-card' },
          h('div', { className: 'c2m-card-head' },
            h('div', { className: 'c2m-card-title' },
              h('strong', { text: cleanText(record.name, 220) }),
              h('div', { className: 'c2m-badges' },
                h('span', { className: 'c2m-badge', text: record.reason === 'quarantine' ? '已隔离' : record.reason === 'replace' ? '替换备份' : '已归档' }),
                h('span', { className: 'c2m-badge', text: KIND_LABELS[record.kind] || record.kind }),
              ),
            ),
          ),
          h('p', { className: 'c2m-meta', text: '归档 ' + shortHash(record.archiveId) + ' · ' + formatBytes(record.size) + ' · ' + formatTime(record.removedAt) }),
          record.dependencies?.length ? h('p', { className: 'c2m-warning', text: '当时引用：' + record.dependencies.map(dependencyLabel).join('；') }) : null,
          h('div', { className: 'c2m-card-actions' },
            button('生成恢复计划', () => void createArchivePlan('plan-restore', record)),
            button('生成永久删除计划', () => void createArchivePlan('plan-delete', record), 'c2m-danger'),
          ),
        ))))
    }

    function renderPlansTab() {
      const plans = Array.isArray(data?.plans) ? data.plans : []
      if (!plans.length) {
        currentTabHost.append(h('p', { className: 'c2m-empty', text: '没有待确认计划。请从资源、收件箱或归档区生成计划。' }))
        return
      }
      currentTabHost.append(h('div', { className: 'c2m-list' }, plans.map(renderPlanCard)))
    }

    function renderPlanCard(plan) {
      const confirmation = plan.confirmation || {}
      const dependencies = Array.isArray(confirmation.dependencies) ? confirmation.dependencies : []
      const notes = Array.isArray(confirmation.notes) ? confirmation.notes : []
      const issues = Array.isArray(plan.issues) ? plan.issues : []
      const ack = checkbox('我已核对可能断链的引用，并明确要求继续')
      const permanent = checkbox('我确认永久删除该归档，此操作不可恢复')
      const phrase = h('input', { className: 'c2m-input', type: 'text', placeholder: '输入：永久删除', 'aria-label': '永久删除确认短语' })
      const execute = button('确认执行', () => void executePlan(plan, { ack: ack.input, permanent: permanent.input, phrase }), 'c2m-primary')
      execute.disabled = plan.status === 'blocked' || busy
      return h('article', { className: 'c2m-card ' + (plan.status === 'blocked' ? 'is-blocked' : '') },
        h('div', { className: 'c2m-card-head' },
          h('div', { className: 'c2m-card-title' },
            h('strong', { text: PLAN_LABELS[plan.kind] || '结构化计划' }),
            h('div', { className: 'c2m-badges' },
              h('span', { className: 'c2m-badge ' + (plan.status === 'blocked' ? 'is-warn' : 'is-ok'), text: plan.status === 'blocked' ? '已阻塞' : '待确认' }),
              h('span', { className: 'c2m-badge', text: shortHash(plan.id) }),
            ),
          ),
        ),
        Array.isArray(plan.preview) && plan.preview.length
          ? h('ul', { className: 'c2m-plain-list' }, plan.preview.map(step => h('li', { text: cleanText(step, 300) })))
          : null,
        issues.length ? h('div', { className: 'c2m-warning-box' }, h('strong', { text: '阻塞项' }), ...issues.map(issue => h('p', { text: cleanText(issue.message || issue.code, 300) }))) : null,
        dependencies.length ? h('div', { className: 'c2m-warning-box' }, h('strong', { text: '引用影响' }), h('p', { text: dependencies.map(dependencyLabel).join('；') }), ack.wrap) : null,
        notes.length ? h('div', { className: 'c2m-warning-box' }, notes.map(note => h('p', { text: cleanText(note, 300) }))) : null,
        confirmation.permanent ? h('div', { className: 'c2m-danger-box' }, h('strong', { text: '永久删除确认' }), permanent.wrap, field('确认短语', phrase)) : null,
        h('div', { className: 'c2m-card-actions' },
          button('取消计划', () => void cancelPlan(plan)),
          execute,
        ),
      )
    }

    function renderTab() {
      tabBar.sync(tab)
      clear(currentTabHost)
      currentItems = []
      currentList = null
      currentCount = null
      currentSearch = null
      if (tab === 'overview') renderOverviewTab()
      else if (tab === 'models') renderInventoryTab('models')
      else if (tab === 'workflows') renderInventoryTab('workflow')
      else if (tab === 'skills') renderInventoryTab('skill')
      else if (tab === 'upscale') renderUpscaleTab()
      else if (tab === 'inbox') {
        if (!inboxLoaded) { clear(currentTabHost); currentTabHost.append(h('p', { className: 'c2m-empty', text: '正在读取收件箱…' })); void loadInbox() }
        else renderInboxTab()
      } else if (tab === 'archive') renderArchiveTab()
      else if (tab === 'plans') renderPlansTab()
    }

    async function refreshState(showMessage = false) {
      if (busy) return
      busy = true
      if (showMessage) showNotice(base.notice, '正在读取资源状态…')
      try {
        const results = await Promise.all([
          request('v2-admin', { action: 'state' }),
          request('upscale', { action: 'info' }).catch(error => ({ __error: safeError(error) })),
        ])
        if (!ensureAlive()) return
        data = results[0]
        if (results[1]?.__error) { upscaleInfo = null; upscaleError = results[1].__error }
        else { upscaleInfo = results[1]; upscaleError = '' }
        if (!data?.manifest) inboxLoaded = false
        renderSummary()
        renderTab()
        if (showMessage) showNotice(base.notice, '资源状态已刷新。')
      } catch (error) {
        if (!ensureAlive()) return
        showNotice(base.notice, safeError(error), 'error')
      } finally { busy = false }
    }

    async function scanNow() {
      if (busy) return
      busy = true
      showNotice(base.notice, '正在完整校验受管资源与文件校验值…')
      try {
        const result = await withBusy(scanButton, () => request('v2-admin', { action: 'scan' }))
        if (!ensureAlive()) return
        if (result?.manifest) {
          data = data || {}
          data.manifest = result.manifest
        }
        if (typeof win.B?.reloadCatalog === 'function') {
          try { await win.B.reloadCatalog() } catch {}
        }
        busy = false
        await refreshState(false)
        showNotice(base.notice, '更新档案完成：共 ' + (result?.manifest?.summary?.total ?? 0) + ' 项，新增 ' + (result?.manifest?.summary?.added ?? 0) + '，缺失 ' + (result?.manifest?.summary?.missing ?? 0) + '。')
      } catch (error) {
        if (!ensureAlive()) return
        showNotice(base.notice, safeError(error), 'error')
      } finally { busy = false }
    }

    async function detectNow() {
      if (busy) return
      busy = true
      showNotice(base.notice, '正在快速检测目录与文件身份…')
      try {
        detection = await withBusy(detectButton, () => request('v2-admin', { action: 'detect' }))
        if (!ensureAlive()) return
        showNotice(base.notice, detection.requiresFullScan ? '快速检测发现变化，请执行“更新档案”。' : '快速检测未发现变化。', detection.requiresFullScan ? 'warning' : 'info')
        if (tab !== 'overview') { tab = 'overview'; renderTab() }
        else renderTab()
      } catch (error) {
        if (!ensureAlive()) return
        showNotice(base.notice, safeError(error), 'error')
      } finally { busy = false }
    }

    async function createRemovePlan(mode, item) {
      if (busy) return
      busy = true
      showNotice(base.notice, mode === 'quarantine' ? '正在生成隔离计划…' : '正在生成归档计划…')
      try {
        const result = await request('v2-admin', { action: 'plan-remove', mode, id: item.id })
        if (!ensureAlive()) return
        busy = false
        await refreshState(false)
        tab = 'plans'
        renderTab()
        showNotice(base.notice, result?.plan?.issues?.length ? cleanText(result.plan.issues[0].message, 300) : '结构化计划已生成，请核对后手动确认。', result?.plan?.issues?.length ? 'warning' : 'info')
      } catch (error) {
        if (!ensureAlive()) return
        showNotice(base.notice, safeError(error), 'error')
      } finally { busy = false }
    }

    async function createArchivePlan(action, record) {
      if (busy) return
      busy = true
      showNotice(base.notice, action === 'plan-restore' ? '正在校验归档并生成恢复计划…' : '正在生成永久删除计划…')
      try {
        const result = await request('v2-admin', { action, archiveId: record.archiveId })
        if (!ensureAlive()) return
        busy = false
        await refreshState(false)
        tab = 'plans'
        renderTab()
        showNotice(base.notice, result?.plan?.issues?.length ? cleanText(result.plan.issues[0].message, 300) : '计划已生成，请核对后手动确认。', result?.plan?.issues?.length ? 'warning' : 'info')
      } catch (error) {
        if (!ensureAlive()) return
        showNotice(base.notice, safeError(error), 'error')
      } finally { busy = false }
    }

    async function cancelPlan(plan) {
      try {
        await request('v2-admin', { action: 'cancel-plan', planId: plan.id })
        if (!ensureAlive()) return
        await refreshState(false)
        showNotice(base.notice, '计划已取消，未修改资源。')
      } catch (error) {
        if (!ensureAlive()) return
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function executePlan(plan, controls) {
      const confirmation = plan.confirmation || {}
      const dependencies = Array.isArray(confirmation.dependencies) ? confirmation.dependencies : []
      if (plan.status === 'blocked') { showNotice(base.notice, '该计划存在阻塞项，不能执行。', 'error'); return }
      if (dependencies.length && controls.ack?.checked !== true) { showNotice(base.notice, '请先勾选确认引用断链影响。', 'error'); return }
      const body = { action: 'apply-plan', planId: plan.id, confirmed: true }
      if (dependencies.length) body.acknowledgeDependencies = true
      if (confirmation.permanent) {
        if (controls.permanent?.checked !== true || controls.phrase?.value?.trim() !== '永久删除') {
          showNotice(base.notice, '永久删除必须勾选确认并完整输入“永久删除”。', 'error')
          return
        }
        body.confirmPermanent = true
        body.phrase = '永久删除'
      }
      busy = true
      showNotice(base.notice, '正在按结构化计划执行并再次校验…')
      try {
        const result = await request('v2-admin', body)
        if (!ensureAlive()) return
        if (typeof win.B?.reloadCatalog === 'function') {
          try { await win.B.reloadCatalog() } catch {}
        }
        busy = false
        await refreshState(false)
        tab = 'overview'
        renderTab()
        const label = result?.result?.imported ? '导入完成' : result?.result?.removed ? '已隔离或归档' : result?.result?.restored ? '恢复完成' : result?.result?.deleted ? '永久删除完成' : '计划已执行'
        showNotice(base.notice, label + '，请核对最新资源清单。')
      } catch (error) {
        if (!ensureAlive()) return
        showNotice(base.notice, safeError(error), 'error')
      } finally { busy = false }
    }

    function openDetail(item) {
      const metadata = item.metadata || {}
      const titleInput = h('input', { className: 'c2m-input', type: 'text', value: metadata.title || '', maxLength: 120 })
      const authorInput = h('input', { className: 'c2m-input', type: 'text', value: metadata.author || '', maxLength: 120 })
      const versionInput = h('input', { className: 'c2m-input', type: 'text', value: metadata.version || '', maxLength: 80 })
      const sourceInput = h('input', { className: 'c2m-input', type: 'text', value: metadata.source || '', maxLength: 500 })
      const notesInput = h('textarea', { className: 'c2m-input', rows: 3, maxLength: 1200, value: metadata.notes || '' })
      const triggersInput = h('input', { className: 'c2m-input', type: 'text', value: Array.isArray(metadata.triggers) ? metadata.triggers.join('，') : '', maxLength: 800 })
      const suggestion = h('div', { className: 'c2m-suggestion', hidden: true })
      const body = h('div', {},
        h('div', { className: 'c2m-detail-grid' },
          labelValue('类型', KIND_LABELS[item.kind] || item.kind),
          labelValue('文件/标识', item.name),
          labelValue('架构', item.family),
          labelValue('大小', item.size ? formatBytes(item.size) : '未知'),
          labelValue('文件校验', item.fingerprint),
          labelValue('来源', item.source),
          labelValue('状态', item.available ? '本地可用' : '文件缺失'),
        ),
        Array.isArray(item.tags) && item.tags.length ? h('p', { className: 'c2m-meta', text: '标签：' + item.tags.join('、') }) : null,
        Array.isArray(item.triggerWords) && item.triggerWords.length ? h('p', { className: 'c2m-meta', text: '触发词：' + item.triggerWords.join('、') }) : null,
        Array.isArray(item.referencedBy) && item.referencedBy.length ? h('p', { className: 'c2m-warning', text: '引用关系：' + item.referencedBy.map(dependencyLabel).join('；') }) : null,
        h('h4', { text: '资源档案' }),
        h('div', { className: 'c2m-form-grid' },
          field('标题', titleInput), field('作者', authorInput), field('版本', versionInput),
          field('公开来源', sourceInput), field('触发词（逗号分隔）', triggersInput),
        ),
        field('说明', notesInput, '资料绑定当前文件校验值；文件变化后需要重新核对。'),
        suggestion,
      )
      const aiButton = button('AI 提供建议', () => void suggestMetadata())
      const saveButton = button('保存资料', () => void saveMetadata(), 'c2m-primary')
      const dlg = modal(host, '资源详情 · ' + cleanText(item.name, 80), body, [
        aiButton,
        item.managed ? button('隔离停用', () => { dlg.close(); void createRemovePlan('quarantine', item) }) : null,
        saveButton,
      ])
      activeDialog = dlg
      const fill = data => {
        titleInput.value = data.title || ''
        authorInput.value = data.author || ''
        versionInput.value = data.version || ''
        sourceInput.value = data.source || ''
        notesInput.value = data.notes || ''
        triggersInput.value = Array.isArray(data.triggers) ? data.triggers.join('，') : ''
      }
      async function suggestMetadata() {
        aiButton.disabled = true
        try {
          const result = await request('v2-admin', { action: 'ai-enrich', id: item.id })
          if (!ensureAlive()) return
          const next = result.suggestion || null
          clear(suggestion)
          suggestion.hidden = !next
          if (!next) return
          suggestion.append(
            h('p', { className: 'c2m-hint', text: result.notice || '建议尚未写入，请人工核对。' }),
            h('pre', { className: 'c2m-pre', text: jsonPretty(next) }),
            button('填入表单', () => fill(next)),
          )
          showNotice(base.notice, result.notice || '资料建议已生成，尚未保存。')
        } catch (error) {
          if (!ensureAlive()) return
          showNotice(base.notice, safeError(error), 'error')
        } finally { aiButton.disabled = false }
      }
      async function saveMetadata() {
        saveButton.disabled = true
        try {
          const fields = {
            title: titleInput.value.trim(),
            author: authorInput.value.trim(),
            version: versionInput.value.trim(),
            source: sourceInput.value.trim(),
            notes: notesInput.value.trim(),
            triggers: triggersInput.value.split(/[,，\n]/).map(value => value.trim()).filter(Boolean).slice(0, 16),
          }
          await request('v2-admin', { action: 'metadata', id: item.id, fields })
          if (!ensureAlive()) return
          dlg.close()
          await refreshState(false)
          showNotice(base.notice, '资料已按当前文件校验值保存。')
        } catch (error) {
          if (!ensureAlive()) return
          showNotice(base.notice, safeError(error), 'error')
        } finally { saveButton.disabled = false }
      }
    }

    function openImport(item) {
      const categories = item.detected === 'model'
        ? [['base', '底模'], ['lora', 'LoRA']]
        : item.detected === 'workflow'
          ? [['workflow', '工作流']]
          : [['skill', '专用 Skill']]
      const category = select(categories, categories[0][0], { 'aria-label': '导入类型' })
      const name = h('input', { className: 'c2m-input', type: 'text', value: item.detected === 'workflow' || item.detected === 'skill' ? String(item.baseName || item.name).replace(/\.(?:cwb\.zip|zip|json|md)$/i, '') : String(item.baseName || item.name), maxLength: 160 })
      const conflict = select([['reject', '同名冲突时拒绝'], ['version', '同名时使用新版本名'], ['replace', '替换并先归档原件']], 'reject')
      const target = select([], '')
      const targetField = field('目标模型目录', target)
      function syncCategory() {
        const kind = category.value
        const isModel = kind === 'base' || kind === 'lora'
        targetField.hidden = !isModel
        clear(target)
        if (isModel) {
          const roots = data?.roots?.[kind] || []
          target.append(h('option', { value: '', text: roots.length ? '请选择目录' : '未配置可用目录' }))
          for (const root of roots) target.append(h('option', { value: String(root.index), text: root.label || ('目录 ' + root.index) }))
        }
      }
      category.onchange = syncCategory
      syncCategory()
      const planButton = button('生成导入计划', () => void submit(), 'c2m-primary')
      const body = h('div', {},
        h('p', { className: 'c2m-meta', text: '源文件：' + cleanText(item.name, 240) + ' · ' + formatBytes(item.size) }),
        h('div', { className: 'c2m-form-grid' }, field('资源类型', category), field('目标名称', name), field('同名处理', conflict), targetField),
        h('p', { className: 'c2m-hint', text: '此处只生成结构化计划，不会立即复制、移动或覆盖文件。' }),
      )
      const dlg = modal(host, '生成导入计划', body, [planButton])
      activeDialog = dlg
      async function submit() {
        const payload = {
          action: 'plan-import',
          sourceId: item.id,
          category: category.value,
          name: name.value.trim(),
          onConflict: conflict.value,
        }
        if (category.value === 'base' || category.value === 'lora') {
          if (target.value === '') { showNotice(base.notice, '请先选择目标模型目录。', 'error'); return }
          payload.targetIndex = Number(target.value)
        }
        planButton.disabled = true
        try {
          const result = await request('v2-admin', payload)
          if (!ensureAlive()) return
          dlg.close()
          busy = false
          await refreshState(false)
          tab = 'plans'
          renderTab()
          showNotice(base.notice, result?.plan?.issues?.length ? cleanText(result.plan.issues[0].message, 300) : '导入计划已生成，请核对后确认执行。', result?.plan?.issues?.length ? 'warning' : 'info')
        } catch (error) {
          if (!ensureAlive()) return
          showNotice(base.notice, safeError(error), 'error')
        } finally { planButton.disabled = false }
      }
    }

    await refreshState(false)
    return () => { activeDialog?.close(); activeDialog = null }
  }

  async function renderMaterial(host, key, state) {
    const base = shell(host, '', '')
    const selected = new Map()
    const textSelection = new Map()
    let result = null
    let page = 0
    let loading = false
    let analyzeResult = null
    let composeResult = null
    let searchTimer = null
    let aiConfirmed = false

    const refresh = button('刷新素材', () => void loadList())
    base.page.append(pageHead(key === 'references' ? '参考图与素材' : '素材管理', '反推参考图特征、组合文字素材，并显式带入创作提示词。', [refresh]))
    const filters = h('div', { className: 'c2m-filter-grid' })
    const search = h('input', { className: 'c2m-input', type: 'search', placeholder: '搜索标题、分组、关键词或提示词', 'aria-label': '搜索素材' })
    const kind = select([['all', '全部类型'], ['image', '图片'], ['text', '文字素材']], 'all')
    const source = select([['all', '全部来源'], ['reference', '参考图'], ['gallery', '作品库'], ['text', '文字素材']], key === 'references' ? 'reference' : 'all')
    filters.append(field('搜索', search), field('类型', kind), field('来源', source))
    const selectionHost = h('div', { className: 'c2m-selection' })
    const notice = base.notice
    const listHost = h('div', { className: 'c2m-list' })
    const pager = h('div', { className: 'c2m-pager' })
    const analysisHost = h('div', { className: 'c2m-analysis' })
    const composeHost = h('div', { className: 'c2m-compose' })
    base.page.append(filters, selectionHost, listHost, pager, analysisHost, composeHost)

    function selectionKey(item) { return String(item.source || '') + '\u0000' + String(item.id || '') }

    function renderSelection() {
      clear(selectionHost)
      const entries = [...selected.values()]
      const textEntries = [...textSelection.values()]
      const aiReady = result?.ai?.ready === true
      const aiConfirm = aiReady
        ? checkbox('我确认仅将所选图片发送给已配置的视觉 AI 分析', { checked: aiConfirmed })
        : null
      if (aiConfirm) aiConfirm.input.onchange = () => { aiConfirmed = aiConfirm.input.checked }
      const analyzeButton = button('分析所选素材', () => void analyze(), 'c2m-primary')
      analyzeButton.disabled = entries.length === 0
      selectionHost.append(h('div', { className: 'c2m-panel' },
        h('div', { className: 'c2m-panel-head' }, h('h3', { text: '已选素材（图片 ' + entries.length + '/4 · 文字 ' + textEntries.length + '/8）' }), button('清空', () => {
          selected.clear()
          textSelection.clear()
          aiConfirmed = false
          analyzeResult = null
          composeResult = null
          renderSelection()
          renderList()
          renderAnalysis()
          renderCompose()
        })),
        entries.length
          ? h('div', { className: 'c2m-selected-list' }, entries.map(item => {
            const usage = select(((result?.usages || [])).map(entry => [entry.key, entry.label]), item.usage || 'composition', { 'aria-label': '素材用途' })
            if (!item.usage) item.usage = 'composition'
            usage.onchange = () => {
              item.usage = usage.value
              aiConfirmed = false
              if (aiConfirm) aiConfirm.input.checked = false
              analyzeResult = null
              composeResult = null
              renderAnalysis()
              renderCompose()
            }
            return h('div', { className: 'c2m-selected-item' },
              h('span', { text: cleanText(item.title || item.id, 100) }),
              usage,
              button('移除', () => {
                selected.delete(selectionKey(item))
                aiConfirmed = false
                analyzeResult = null
                composeResult = null
                renderSelection()
                renderList()
                renderAnalysis()
                renderCompose()
              }, 'c2m-ghost'),
            )
          }))
          : null,
        textEntries.length
          ? h('div', { className: 'c2m-selected-list' }, textEntries.map(item => h('div', { className: 'c2m-selected-item' },
            h('span', { text: cleanText(item.value || item.title || item.id, 100) }),
            h('span', { className: 'c2m-badge', text: '文字素材' }),
            button('移除', () => {
              textSelection.delete(selectionKey(item))
              composeResult = null
              renderSelection()
              renderList()
              renderAnalysis()
              renderCompose()
            }, 'c2m-ghost'),
          )))
          : null,
        !entries.length && !textEntries.length
          ? h('p', { className: 'c2m-empty', text: '从下方选择最多 4 张参考图或作品用于分析，也可选择最多 8 条文字素材参与融合。' })
          : null,
        aiConfirm ? aiConfirm.wrap : null,
        h('div', { className: 'c2m-card-actions' },
          analyzeButton,
        ),
      ))
    }

    function renderList() {
      clear(listHost)
      if (!result) {
        listHost.append(h('p', { className: 'c2m-empty', text: '正在读取素材…' }))
        return
      }
      const warnings = Array.isArray(result.warnings) ? result.warnings : []
      if (warnings.length) listHost.append(h('p', { className: 'c2m-warning', text: warnings.join('；') }))
      const items = Array.isArray(result.items) ? result.items : []
      if (!items.length) {
        listHost.append(h('p', { className: 'c2m-empty', text: '没有符合条件的素材。' }))
      } else {
        listHost.append(h('div', { className: 'c2m-card-grid' }, items.map(item => {
          const keyValue = selectionKey(item)
          const picked = selected.has(keyValue)
          const isImage = item.kind === 'image'
          const isText = item.kind === 'text'
          const pickedText = textSelection.has(keyValue)
          const src = isImage ? imageSrc(item.url || item.previewUrl || item.src) : ''
          const toggle = button(isText ? (pickedText ? '已添加' : '添加文字') : (picked ? '已选择' : '选择'), () => {
            if (isText) {
              if (textSelection.has(keyValue)) textSelection.delete(keyValue)
              else if (textSelection.size >= 8) { showNotice(notice, '最多选择 8 条文字素材。', 'warning'); return }
              else textSelection.set(keyValue, { ...item })
              composeResult = null
            } else {
              if (selected.has(keyValue)) selected.delete(keyValue)
              else if (selected.size >= 4) { showNotice(notice, '最多选择 4 个图片素材。', 'warning'); return }
              else selected.set(keyValue, { ...item, usage: 'composition' })
              aiConfirmed = false
              analyzeResult = null
              composeResult = null
            }
            renderSelection()
            renderList()
            renderAnalysis()
            renderCompose()
          }, picked || pickedText ? 'c2m-primary' : '')
          toggle.disabled = isImage ? !['reference', 'gallery'].includes(item.source) : !isText
          return h('article', { className: 'c2m-card' },
            h('div', { className: 'c2m-media' }, isImage ? safeImg(src, cleanText(item.title || '素材', 100)) : h('div', { className: 'c2m-text-preview', text: cleanText(item.prompt || item.title || '', 260) })),
            h('div', { className: 'c2m-badges' },
              h('span', { className: 'c2m-badge', text: item.source === 'reference' ? '参考图' : item.source === 'gallery' ? '作品库' : '文字素材' }),
              item.section ? h('span', { className: 'c2m-badge', text: item.section === 'experiment' ? '实验作品' : '日常作品' }) : null,
            ),
            h('strong', { text: cleanText(item.title || item.code || item.id, 160) }),
            item.keywords ? h('p', { className: 'c2m-meta', text: cleanText(item.keywords, 220) }) : null,
            h('div', { className: 'c2m-card-actions' }, toggle),
          )
        })))
      }
      clear(pager)
      const total = Number(result.total) || 0
      const limit = Number(result.limit) || 24
      const pages = Math.max(1, Math.ceil(total / limit))
      pager.append(
        button('上一页', () => { if (page > 0) { page -= 1; void loadList() } }),
        h('span', { className: 'c2m-count', text: '第 ' + (page + 1) + ' / ' + pages + ' 页 · 共 ' + total + ' 项' }),
        button('下一页', () => { if (page + 1 < pages) { page += 1; void loadList() } }),
      )
      pager.children[0].disabled = page === 0
      pager.children[2].disabled = page + 1 >= pages
    }

    async function loadList() {
      if (loading) return
      loading = true
      try {
        result = await request('v2-material', {
          action: 'list',
          kind: kind.value,
          source: source.value,
          q: search.value.trim(),
          page,
          limit: 24,
        })
        if (state.closed) return
        renderSelection()
        renderList()
        showNotice(notice, '共 ' + (result.total || 0) + ' 项素材，当前页显示 ' + (result.items?.length || 0) + ' 项。')
      } catch (error) {
        if (state.closed) return
        showNotice(notice, safeError(error), 'error')
        clear(listHost)
        listHost.append(h('p', { className: 'c2m-empty', text: '素材列表读取失败。' }))
      } finally { loading = false }
    }

    function renderAnalysis() {
      clear(analysisHost)
      if (!analyzeResult && textSelection.size === 0) return
      const fields = { ...(analyzeResult?.fields || {}) }
      const labels = {
        composition: '构图', lighting: '光影', style: '风格', color: '色彩',
        subject: '主体', camera: '镜头', atmosphere: '氛围', notes: '补充',
      }
      const inputs = {}
      const grid = h('div', { className: 'c2m-form-grid' })
      for (const [name, label] of Object.entries(labels)) {
        const input = h(name === 'notes' ? 'textarea' : 'input', { className: 'c2m-input', type: name === 'notes' ? undefined : 'text', rows: name === 'notes' ? 2 : undefined, value: fields[name] || '', maxLength: 160 })
        inputs[name] = input
        grid.append(field(label, input))
      }
      const prompt = h('textarea', { className: 'c2m-input', rows: 4, maxLength: 8000, placeholder: '输入原提示词；将只在末尾追加参考补充。' })
      const workflows = Array.isArray(result?.capabilities?.workflows) ? result.capabilities.workflows : []
      const workflow = select([['', '不指定工作流']].concat(workflows.map(item => [item.id, cleanText(item.title || item.id, 80) + (item.supportsImage ? ' · 支持图像输入' : ' · 仅文字')])), '')
      analysisHost.append(h('section', { className: 'c2m-panel' },
        h('div', { className: 'c2m-panel-head' },
          h('h3', { text: analyzeResult ? '参考特征' : '文字素材融合' }),
          h('span', { className: 'c2m-badge', text: analyzeResult ? (analyzeResult.usedAI ? '视觉 AI 提取' : '本地规则建议') : '文字素材组合' }),
        ),
        h('p', { className: 'c2m-hint', text: analyzeResult?.notice || '请填写原提示词或参考特征；所选文字素材会作为补充追加。' }),
        grid,
        h('div', { className: 'c2m-form-grid' }, field('原提示词', prompt), field('工作流', workflow)),
        h('div', { className: 'c2m-card-actions' },
          button('生成融合结果', () => void compose(inputs, prompt.value, workflow.value), 'c2m-primary'),
        ),
      ))
    }

    function renderCompose() {
      clear(composeHost)
      if (!composeResult) return
      const text = String(composeResult.text || '')
      const apply = button('带入创作', () => {
        if (!win.S || !win.U) { showNotice(notice, '创作页尚未就绪，无法带入。', 'warning'); return }
        win.S.prompt = text
        win.S.c2 = win.S.c2 || {}
        win.S.c2.override = ''
        try { win.U.auto?.() } catch {}
        try { win.U.sync?.() } catch {}
        showNotice(notice, '融合结果已带入创作页提示词。')
        if (typeof win.B?.open === 'function') win.B.open('create')
      }, 'c2m-primary')
      composeHost.append(h('section', { className: 'c2m-panel' },
        h('h3', { text: '融合结果' }),
        h('pre', { className: 'c2m-pre', text: text || '（空）' }),
        Array.isArray(composeResult.conflicts) && composeResult.conflicts.length
          ? h('p', { className: 'c2m-warning', text: '未写入的冲突项：' + composeResult.conflicts.map(item => item.label + '「' + item.term + '」').join('、') })
          : null,
        Array.isArray(composeResult.warnings) && composeResult.warnings.length
          ? h('p', { className: 'c2m-warning', text: composeResult.warnings.join('；') })
          : null,
        h('div', { className: 'c2m-card-actions' }, apply),
      ))
    }

    async function analyze() {
      const items = [...selected.values()].map(item => ({ source: item.source, id: item.id, usage: item.usage || 'composition' }))
      if (!items.length) { showNotice(notice, '请先选择至少一个素材。', 'warning'); return }
      const aiReady = result?.ai?.ready === true
      if (aiReady && !aiConfirmed) {
        showNotice(notice, '请先勾选确认，才会仅将所选图片发送给视觉 AI 分析。', 'warning')
        return
      }
      showNotice(notice, aiReady ? '正在请求视觉 AI 分析；仅发送所选图片。' : '视觉 AI 未就绪，正在按本地素材信息生成规则建议。')
      try {
        analyzeResult = await request('v2-material', { action: 'analyze', items, ...(aiReady ? { confirmed: true } : {}) })
        if (state.closed) return
        composeResult = null
        renderAnalysis()
        renderCompose()
        showNotice(notice, analyzeResult.notice || '特征建议已生成，尚未修改原提示词。')
      } catch (error) {
        if (state.closed) return
        showNotice(notice, safeError(error), 'error')
      }
    }

    async function compose(inputs, prompt, workflow) {
      const fields = Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.value.trim()]))
      const snippets = [...textSelection.values()]
        .map(item => cleanText(item.value || item.title || '', 80))
        .filter(Boolean)
      if (!prompt.trim() && !Object.values(fields).some(Boolean) && !snippets.length) { showNotice(notice, '请填写原提示词或至少一项参考特征。', 'warning'); return }
      try {
        composeResult = await request('v2-material', { action: 'compose', prompt: prompt.trim(), fields, snippets, workflow: workflow || '' })
        if (state.closed) return
        renderCompose()
        showNotice(notice, '融合结果已生成，原提示词主体会保留。')
      } catch (error) {
        if (state.closed) return
        showNotice(notice, safeError(error), 'error')
      }
    }

    search.oninput = () => {
      clearTimeout(searchTimer)
      searchTimer = setTimeout(() => { page = 0; void loadList() }, 220)
    }
    kind.onchange = () => { page = 0; void loadList() }
    source.onchange = () => { page = 0; void loadList() }
    renderSelection()
    await loadList()
    return () => { clearTimeout(searchTimer) }
  }

  async function renderTaste(host, key, state) {
    const base = shell(host, '', '')
    let data = null
    let busy = false
    const refresh = button('刷新', () => void load())
    base.page.append(pageHead('提示规则与个人偏好', '偏好只来自用户明确反馈；机器评分与 AI 推断不会自动写入。', [refresh]))
    const settingsHost = h('div', { className: 'c2m-settings-strip' })
    const suggestHost = h('div')
    const preferenceHost = h('div')
    const skillHost = h('div')
    base.page.append(settingsHost, suggestHost, preferenceHost, skillHost)

    function renderAll() {
      clear(settingsHost)
      const ignore = checkbox('全局忽略偏好记忆（不删除记录）', { checked: data.settings?.ignoreMemory === true })
      const saveSetting = button('保存设置', () => void saveSettings(ignore.input))
      settingsHost.append(
        h('span', { className: 'c2m-badge ' + (data.ai?.ready ? 'is-ok' : ''), text: data.ai?.ready ? '创作 AI 已就绪' : '创作 AI 未就绪，使用本地规则' }),
        ignore.wrap,
        saveSetting,
      )
      if (data.notice) showNotice(base.notice, data.notice, 'warning')
      renderSuggest()
      renderPreferences()
      renderSkills()
    }

    function renderSuggest() {
      clear(suggestHost)
      const prompt = h('textarea', { className: 'c2m-input', rows: 3, maxLength: 8000, placeholder: '粘贴需要检查的提示词；这里只生成建议，不会自动修改。' })
      const project = h('input', { className: 'c2m-input', type: 'text', maxLength: 96, placeholder: 'studio' })
      const topic = h('input', { className: 'c2m-input', type: 'text', maxLength: 96, placeholder: '可选，如人像' })
      const ignore = checkbox('本次忽略偏好记忆')
      const useAi = checkbox('使用创作 AI 筛选（须确认外发内容）', { disabled: !data.ai?.ready })
      const output = h('div', { className: 'c2m-suggest-output' })
      const buttonNode = button('分析提示词', () => void suggest(), 'c2m-primary')
      suggestHost.append(h('section', { className: 'c2m-panel' },
        h('h3', { text: '计划建议' }),
        h('p', { className: 'c2m-hint', text: '仅从白名单短语与已导入 Skill 候选中选择，缺省使用本地规则。' }),
        field('当前提示词', prompt),
        h('div', { className: 'c2m-form-grid' }, field('项目', project), field('题材', topic)),
        h('div', { className: 'c2m-inline-checks' }, ignore.wrap, useAi.wrap),
        h('div', { className: 'c2m-card-actions' }, buttonNode),
        output,
      ))
      async function suggest() {
        if (!prompt.value.trim()) { showNotice(base.notice, '请填写当前提示词。', 'warning'); return }
        const payload = {
          action: 'suggest',
          prompt: prompt.value.trim(),
          project: project.value.trim(),
          topic: topic.value.trim(),
          ignoreMemory: ignore.input.checked,
          useAi: useAi.input.checked,
        }
        if (useAi.input.checked) payload.confirmed = true
        buttonNode.disabled = true
        showNotice(base.notice, useAi.input.checked ? '正在调用所选创作 AI 筛选本地候选…' : '正在按本地明确偏好生成建议…')
        try {
          const reply = await request('v2-taste', payload)
          if (state.closed) return
          clear(output)
          const suggestions = Array.isArray(reply.suggestions) ? reply.suggestions : []
          output.append(
            h('p', { className: 'c2m-hint', text: reply.notice || reply.reason || '建议已生成。' }),
            suggestions.length
              ? h('div', { className: 'c2m-card-grid' }, suggestions.map(item => h('div', { className: 'c2m-mini-card' },
                h('strong', { text: item.phrase || '' }),
                h('p', { className: 'c2m-meta', text: (item.scopeLabel || '') + ' · ' + (item.polarityLabel || '') }),
                h('p', { className: 'c2m-meta', text: item.reason || '' }),
              )))
              : h('p', { className: 'c2m-empty', text: '本次没有可追加短语。' }),
          )
          showNotice(base.notice, reply.notice || reply.reason || '建议已生成，未自动修改提示词。')
        } catch (error) {
          showNotice(base.notice, safeError(error), 'error')
        } finally { buttonNode.disabled = false }
      }
    }

    function renderPreferences() {
      clear(preferenceHost)
      const scope = select(data.scopes?.map(item => [item.key, item.label]) || TASTE_SCOPES, 'project')
      const phrase = select(data.phrases || [], data.phrases?.[0] || '')
      const polarity = select([['prefer', '偏好采用'], ['avoid', '偏好避免']], 'prefer')
      const evidenceSource = select(Object.entries(EVIDENCE_LABELS), 'user')
      const project = h('input', { className: 'c2m-input', type: 'text', maxLength: 96, placeholder: '项目范围必填' })
      const topic = h('input', { className: 'c2m-input', type: 'text', maxLength: 96, placeholder: '题材范围必填' })
      const projectField = field('适用项目', project)
      const topicField = field('适用题材', topic)
      const evidence = h('textarea', { className: 'c2m-input', rows: 2, maxLength: 240, placeholder: '例如：我明确希望这组作品保持柔和侧光' })
      const note = h('input', { className: 'c2m-input', type: 'text', maxLength: 240, placeholder: '可选说明' })
      const skill = select([['', '不关联 Skill']].concat((data.skills || []).map(item => [item.id, item.name + ' v' + item.version])), '')
      function syncScope() {
        projectField.hidden = scope.value !== 'project'
        topicField.hidden = scope.value !== 'topic'
      }
      scope.onchange = syncScope
      syncScope()
      const add = button('记录明确偏好', () => void addPreference(), 'c2m-primary')
      const list = h('div', { className: 'c2m-list' })
      const prefs = Array.isArray(data.preferences) ? data.preferences : []
      if (!prefs.length) list.append(h('p', { className: 'c2m-empty', text: '尚未记录明确偏好。' }))
      else list.append(...prefs.map(pref => h('article', { className: 'c2m-card c2m-row-card' },
        h('div', {},
          h('div', { className: 'c2m-badges' },
            h('span', { className: 'c2m-badge', text: pref.scopeLabel || pref.scope }),
            h('span', { className: 'c2m-badge ' + (pref.status === 'active' ? 'is-ok' : 'is-warn'), text: pref.status === 'active' ? '生效中' : '已撤回' }),
            h('span', { className: 'c2m-badge', text: pref.polarityLabel || pref.polarity }),
          ),
          h('strong', { text: pref.phrase || '' }),
          h('p', { className: 'c2m-meta', text: (pref.project || pref.topic || pref.scopeLabel || '') + ' · ' + (pref.evidenceLabel || EVIDENCE_LABELS[pref.evidence?.source] || '') }),
          h('p', { className: 'c2m-meta', text: '依据：' + (pref.evidence?.text || pref.reason || '') }),
          pref.note ? h('p', { className: 'c2m-meta', text: '说明：' + pref.note }) : null,
        ),
        pref.status === 'active'
          ? button('撤回', () => void setPreference(pref.id, false))
          : button('恢复', () => void setPreference(pref.id, true)),
      )))
      preferenceHost.append(h('section', { className: 'c2m-panel' },
        h('h3', { text: '明确偏好' }),
        h('div', { className: 'c2m-form-grid' },
          field('作用范围', scope), field('白名单短语', phrase), field('方向', polarity), field('反馈来源', evidenceSource),
          projectField, topicField, field('关联 Skill 版本（可选）', skill),
        ),
        field('明确反馈依据（必填）', evidence, '不得填写机器推断；不能包含路径、链接或凭据。'),
        field('补充说明（可选）', note),
        h('div', { className: 'c2m-card-actions' }, add),
        list,
      ))
      async function addPreference() {
        if (!evidence.value.trim()) { showNotice(base.notice, '请填写明确反馈依据。', 'warning'); return }
        const payload = {
          action: 'addPreference',
          scope: scope.value,
          phrase: phrase.value,
          polarity: polarity.value,
          evidence: { source: evidenceSource.value, text: evidence.value.trim() },
          confirmed: true,
        }
        if (scope.value === 'project') payload.project = project.value.trim()
        if (scope.value === 'topic') payload.topic = topic.value.trim()
        if (note.value.trim()) payload.note = note.value.trim()
        if (skill.value) payload.skillId = skill.value
        add.disabled = true
        try {
          const reply = await request('v2-taste', payload)
          if (state.closed) return
          await load()
          if (state.closed) return
          showNotice(base.notice, reply.message || '偏好已记录。')
        } catch (error) {
          showNotice(base.notice, safeError(error), 'error')
        } finally { add.disabled = false }
      }
    }

    function renderSkills() {
      clear(skillHost)
      const name = h('input', { className: 'c2m-input', type: 'text', maxLength: 64, placeholder: 'Skill 名称' })
      const version = h('input', { className: 'c2m-input', type: 'text', maxLength: 32, value: '1.0.0' })
      const author = h('input', { className: 'c2m-input', type: 'text', maxLength: 64, placeholder: '可选' })
      const file = h('input', { className: 'c2m-input', type: 'file', accept: '.md,.markdown,.txt' })
      const content = h('textarea', { className: 'c2m-input', rows: 4, maxLength: 64000, placeholder: '或粘贴 SKILL.md / Markdown 提示规则' })
      const importBtn = button('安全导入 Skill', () => void importSkill(), 'c2m-primary')
      const list = h('div', { className: 'c2m-list' })
      const skills = Array.isArray(data.skills) ? data.skills : []
      if (!skills.length) list.append(h('p', { className: 'c2m-empty', text: '尚未导入提示 Skill。' }))
      else list.append(...skills.map(skill => h('article', { className: 'c2m-card' },
        h('div', { className: 'c2m-card-head' }, h('div', { className: 'c2m-card-title' },
          h('strong', { text: skill.name + ' v' + skill.version }),
          h('div', { className: 'c2m-badges' },
            h('span', { className: 'c2m-badge', text: (skill.rules?.length || 0) + ' 条规则' }),
            skill.author ? h('span', { className: 'c2m-badge', text: '作者 ' + skill.author }) : null,
          ),
        )),
        h('p', { className: 'c2m-meta', text: '校验值 ' + shortHash(skill.fingerprint) + ' · ' + formatTime(skill.createdAt) }),
        Array.isArray(skill.warnings) && skill.warnings.length ? h('p', { className: 'c2m-warning', text: skill.warnings.join('；') }) : null,
      )))
      skillHost.append(h('section', { className: 'c2m-panel' },
        h('h3', { text: '提示 Skill 安全导入' }),
        h('p', { className: 'c2m-hint', text: '仅提取提示规则作为候选，不执行文件内任何指令。' }),
        h('div', { className: 'c2m-form-grid' }, field('名称', name), field('版本', version), field('作者（可选）', author)),
        h('div', { className: 'c2m-form-grid' }, field('选择文本文件（与下方文本二选一）', file), field('粘贴规则文本', content)),
        h('div', { className: 'c2m-card-actions' }, importBtn),
        list,
      ))
      async function importSkill() {
        const payload = { action: 'importSkill', name: name.value.trim(), version: version.value.trim() }
        if (author.value.trim()) payload.author = author.value.trim()
        try {
          const chosen = file.files?.[0]
          if (chosen) {
            if (chosen.size > 64 * 1024) throw Error('Skill 文件不能超过 64 KB')
            payload.content = await chosen.text()
            if (!payload.name) payload.name = String(chosen.name || '').replace(/\.(?:md|markdown|txt)$/i, '').slice(0, 64)
          } else if (content.value.trim()) payload.content = content.value
          else throw Error('请选择 Skill 文件或粘贴规则文本')
          importBtn.disabled = true
          const reply = await request('v2-taste', payload)
          if (state.closed) return
          await load()
          if (state.closed) return
          showNotice(base.notice, reply.message || 'Skill 已安全导入。')
        } catch (error) {
          showNotice(base.notice, safeError(error), 'error')
        } finally { importBtn.disabled = false }
      }
    }

    async function saveSettings(input) {
      if (busy) return
      busy = true
      try {
        const reply = await request('v2-taste', { action: 'setSettings', ignoreMemory: input.checked === true })
        if (state.closed) return
        await load()
        if (state.closed) return
        showNotice(base.notice, reply.message || '设置已保存。')
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      } finally { busy = false }
    }

    async function setPreference(id, restore) {
      try {
        const reply = await request('v2-taste', { action: restore ? 'restorePreference' : 'revokePreference', id })
        if (state.closed) return
        await load()
        if (state.closed) return
        showNotice(base.notice, reply.message || (restore ? '偏好已恢复。' : '偏好已撤回。'))
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function load() {
      try {
        data = await request('v2-taste', { action: 'get' })
        if (state.closed) return
        renderAll()
        showNotice(base.notice, '已读取 ' + (data.counts?.activePreferences || 0) + ' 条生效偏好与 ' + (data.counts?.skills || 0) + ' 个 Skill。')
      } catch (error) {
        if (state.closed) return
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    await load()
    return () => {}
  }

  async function renderHouse(host, key, state) {
    const base = shell(host, '', '')
    let data = null
    let tab = 'cleanup'
    let busy = false
    const refresh = button('刷新整理状态', () => void load())
    const refreshGallery = button('扫描作品后刷新', () => void refreshWithGallery())
    const runAuto = button('运行一次自动规则', () => void runAutomation(), 'c2m-primary')
    base.page.append(pageHead('选片与文件整理', '清理预览只读；隔离、恢复、过期清理与自动规则均使用真实校验接口。', [refresh, refreshGallery, runAuto]))
    const summaryHost = h('div')
    const tabHost = h('div')
    const tabBar = tabs([
      ['cleanup', '清理预览'], ['quarantine', '隔离与恢复'], ['automation', '自动规则'], ['results', '结果与评价'],
    ], tab, next => { tab = next; renderTab() })
    base.page.append(summaryHost, tabBar.bar, tabHost)

    function renderSummary() {
      clear(summaryHost)
      const s = data.summary || {}
      const cleanup = data.cleanup || {}
      summaryHost.append(summaryGrid([
        ['作品总数', s.total || 0, '日常与实验'],
        ['待评', s.pendingReview || 0, '缺评不折算零分'],
        ['建议隔离', cleanup.totals?.suggested || 0, formatBytes(cleanup.totals?.suggestedBytes || 0)],
        ['隔离中', cleanup.totals?.quarantined || 0, '可恢复'],
        ['已过期', cleanup.totals?.expired || 0, '需显式确认后清理'],
        ['受保护', s.protected || 0, '采用、收藏、引用等'],
      ]))
      summaryHost.append(
        h('div', { className: 'c2m-status-box' },
          h('strong', { text: data.reviewer?.label || '在线视觉评价状态未知' }),
          h('span', { text: data.reviewer?.note || '' }),
        ),
        data.automation?.lastRun?.message
          ? h('p', { className: 'c2m-meta', text: '最近自动规则：' + data.automation.lastRun.message + ' · ' + formatTime(data.automation.lastRun.at) })
          : null,
      )
    }

    function renderTab() {
      tabBar.sync(tab)
      clear(tabHost)
      if (tab === 'cleanup') renderCleanup()
      else if (tab === 'quarantine') renderQuarantine()
      else if (tab === 'automation') renderAutomation()
      else renderResults()
    }

    function renderCleanup() {
      const cleanup = data.cleanup || {}
      const suggested = Array.isArray(cleanup.suggested) ? cleanup.suggested : []
      const expired = Array.isArray(cleanup.expired) ? cleanup.expired : []
      const selected = new Set()
      const confirm = checkbox('我已核对所选项目、保留期限与路径，确认隔离')
      const apply = button('隔离所选', () => void applyCleanup([...selected], confirm.input.checked), 'c2m-primary')
      apply.disabled = true
      confirm.input.onchange = () => { apply.disabled = selected.size === 0 || !confirm.input.checked }
      const list = h('div', { className: 'c2m-list' })
      if (!suggested.length) list.append(h('p', { className: 'c2m-empty', text: '当前没有建议隔离的项目。' }))
      else list.append(...suggested.map(item => {
        const pick = checkbox('选择', {})
        pick.input.onchange = () => {
          if (pick.input.checked) selected.add(item.uid)
          else selected.delete(item.uid)
          apply.disabled = selected.size === 0 || !confirm.input.checked
        }
        return h('article', { className: 'c2m-card c2m-row-card' },
          h('div', {},
            h('div', { className: 'c2m-badges' },
              h('span', { className: 'c2m-badge is-warn', text: item.reasonLabel || item.reason || '建议隔离' }),
              h('span', { className: 'c2m-badge', text: '保留 ' + (item.retentionDays || 0) + ' 日' }),
              item.section ? h('span', { className: 'c2m-badge', text: item.section === 'experiment' ? '实验' : '日常' }) : null,
            ),
            h('strong', { text: cleanText(item.label || item.uid, 180) }),
            h('p', { className: 'c2m-meta', text: formatBytes(item.bytes) + ' · ' + (item.reviewStatus ? '评价状态 ' + item.reviewStatus + ' · ' : '') + '校验值 ' + (item.shaShort || '') }),
          ),
          pick.wrap,
        )
      }))
      const expiredBox = expired.length
        ? h('section', { className: 'c2m-panel c2m-danger-box' },
          h('h3', { text: '已过期隔离项（' + expired.length + '）' }),
          h('p', { className: 'c2m-warning', text: '过期清理会永久删除隔离文件及关联元数据，必须显式确认。' }),
          (() => {
            const expireConfirm = checkbox('我确认永久清理这些已过期隔离项，此操作不可恢复')
            const expireButton = button('清理全部过期项', () => void expireItems(expired.map(item => item.uid), expireConfirm.input.checked), 'c2m-danger')
            expireButton.disabled = true
            expireConfirm.input.onchange = () => { expireButton.disabled = !expireConfirm.input.checked }
            return h('div', {}, expireConfirm.wrap, h('div', { className: 'c2m-card-actions' }, expireButton))
          })(),
          h('ul', { className: 'c2m-plain-list' }, expired.map(item => h('li', { text: cleanText(item.uid, 120) + ' · 到期 ' + formatTime(item.expiresAt) }))),
        )
        : null
      const protectedInfo = cleanup.protected?.counts || {}
      const protectedText = Object.entries(protectedInfo).filter(([, count]) => count > 0).map(([reason, count]) => (cleanup.protected?.labels?.[reason] || reason) + ' ' + count).join(' · ')
      tabHost.append(
        protectedText ? h('p', { className: 'c2m-meta', text: '受保护项目：' + protectedText }) : null,
        h('section', { className: 'c2m-panel' }, h('h3', { text: '建议隔离（' + suggested.length + '）' }), list),
        h('div', { className: 'c2m-confirm-row' }, confirm.wrap, apply),
        expiredBox,
        Array.isArray(cleanup.attention) && cleanup.attention.length
          ? h('section', { className: 'c2m-panel' }, h('h3', { text: '需人工核对' }), h('ul', { className: 'c2m-plain-list' }, cleanup.attention.map(item => h('li', { text: cleanText((item.label || item.uid || '') + ' · ' + (item.reason || ''), 240) }))))
          : null,
      )
    }

    function renderQuarantine() {
      const items = Array.isArray(data.cleanup?.quarantined) ? data.cleanup.quarantined : []
      if (!items.length) { tabHost.append(h('p', { className: 'c2m-empty', text: '当前没有隔离中的项目。' })); return }
      tabHost.append(h('div', { className: 'c2m-list' }, items.map(item =>
        h('article', { className: 'c2m-card c2m-row-card' },
          h('div', {},
            h('div', { className: 'c2m-badges' },
              h('span', { className: 'c2m-badge', text: item.expired ? '已过期' : '隔离保留中' }),
              h('span', { className: 'c2m-badge', text: '到期 ' + formatTime(item.expiresAt) }),
            ),
            h('strong', { text: cleanText(item.label || item.uid, 180) }),
            h('p', { className: 'c2m-meta', text: '原因：' + cleanText(item.reason || item.kind || '隔离', 160) + ' · 校验值 ' + shortHash(item.sha256) }),
          ),
          item.expired ? null : button('恢复', () => void restore(item.uid), 'c2m-primary'),
        ))))
    }

    function renderAutomation() {
      const config = data.automation?.config || {}
      const enabled = checkbox('启用自动规则', { checked: config.enabled === true })
      const onStart = checkbox('启动时运行一次', { checked: config.onStart === true })
      const expire = checkbox('允许清理过期隔离项', { checked: config.expire === true })
      const interval = h('input', { className: 'c2m-input', type: 'number', min: 0, max: 1440, value: String(config.intervalMinutes ?? 0) })
      const maxItems = h('input', { className: 'c2m-input', type: 'number', min: 1, max: 100, value: String(config.maxItemsPerRun ?? 20) })
      const ruleInputs = {}
      const rules = HOUSE_RULES.map(([name, label]) => {
        const item = checkbox(label, { checked: config.rules?.[name] === true })
        ruleInputs[name] = item.input
        return item.wrap
      })
      const save = button('保存自动规则', () => void setConfig({
        enabled: enabled.input.checked,
        onStart: onStart.input.checked,
        intervalMinutes: Number(interval.value),
        maxItemsPerRun: Number(maxItems.value),
        rules: Object.fromEntries(Object.entries(ruleInputs).map(([name, input]) => [name, input.checked])),
        expire: expire.input.checked,
      }), 'c2m-primary')
      tabHost.append(h('section', { className: 'c2m-panel' },
        h('h3', { text: '自动整理规则' }),
        h('p', { className: 'c2m-hint', text: '自动规则默认关闭；启用后只处理启用时刻之后产生且归属明确的受管文件。单次处理数量最多 100。' }),
        data.automation?.error ? h('p', { className: 'c2m-warning', text: data.automation.error }) : null,
        h('div', { className: 'c2m-inline-checks' }, enabled.wrap, onStart.wrap, expire.wrap),
        h('div', { className: 'c2m-form-grid' }, field('执行间隔（分钟，0 表示不定时）', interval), field('单次最多处理', maxItems)),
        h('div', { className: 'c2m-rule-list' }, rules),
        h('div', { className: 'c2m-card-actions' }, save),
      ))
    }

    function renderResults() {
      const picks = Array.isArray(data.dailyPicks) ? data.dailyPicks : []
      const pending = Array.isArray(data.pendingReview) ? data.pendingReview : []
      const groups = [
        ['通过评价的日常成片', picks],
        ['待评作品', pending],
      ]
      for (const [title, items] of groups) {
        const section = h('section', { className: 'c2m-panel' }, h('h3', { text: title + '（' + items.length + '）' }))
        if (!items.length) section.append(h('p', { className: 'c2m-empty', text: '当前没有记录。' }))
        else section.append(h('div', { className: 'c2m-card-grid' }, items.slice(0, 80).map(item => {
          const source = item.galleryId ? 'gallery-image?id=' + encodeURIComponent(item.galleryId) : item.imageId ? 'image?id=' + encodeURIComponent(item.imageId) : ''
          const src = source ? imageSrc(source) : ''
          return h('article', { className: 'c2m-card' },
            h('div', { className: 'c2m-media' }, safeImg(src, item.label || '作品')),
            h('strong', { text: cleanText(item.label || item.id, 140) }),
            h('p', { className: 'c2m-meta', text: '评分 ' + (item.review?.score ?? '未评分') + ' · 状态 ' + (item.verdict || '待评') }),
            h('p', { className: 'c2m-meta', text: item.protectionLabels?.join('、') || '无额外保护标记' }),
            h('div', { className: 'c2m-card-actions' },
              button('采用', () => void verdict(item.id, 'adopted')),
              button('收藏', () => void verdict(item.id, 'kept')),
              button('拒绝', () => void verdict(item.id, 'rejected')),
              button('清除评价', () => void verdict(item.id, 'pending', true), 'c2m-ghost'),
            ),
          )
        })))
        tabHost.append(section)
      }
    }

    async function load() {
      try {
        data = await request('v2-house', { action: 'state' })
        if (state.closed) return
        renderSummary()
        renderTab()
        showNotice(base.notice, '已刷新文件整理预览；作品 ' + (data.summary?.total || 0) + '，建议隔离 ' + (data.cleanup?.totals?.suggested || 0) + '。')
      } catch (error) {
        if (state.closed) return
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function refreshWithGallery() {
      try {
        data = await request('v2-house', { action: 'refresh' })
        if (state.closed) return
        renderSummary()
        renderTab()
        showNotice(base.notice, '已扫描作品库并刷新整理预览。')
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function applyCleanup(ids, checked) {
      if (!checked || !ids.length) { showNotice(base.notice, '请先勾选确认并选择要隔离的项目。', 'warning'); return }
      try {
        const reply = await request('v2-house', { action: 'applyCleanup', planId: data.cleanup?.planId, ids })
        if (state.closed) return
        await load()
        if (state.closed) return
        showNotice(base.notice, reply.message || ('已隔离 ' + (reply.quarantined || 0) + ' 项。'))
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function expireItems(ids, checked) {
      if (!checked || !ids.length) { showNotice(base.notice, '请先显式确认永久清理过期项。', 'warning'); return }
      try {
        const reply = await request('v2-house', { action: 'expire', planId: data.cleanup?.planId, ids })
        if (state.closed) return
        await load()
        if (state.closed) return
        showNotice(base.notice, reply.message || ('已清理 ' + (reply.expired || 0) + ' 项。'), 'warning')
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function restore(id) {
      try {
        const reply = await request('v2-house', { action: 'restore', id })
        if (state.closed) return
        await load()
        if (state.closed) return
        showNotice(base.notice, reply.message || '已恢复。')
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function setConfig(automation) {
      try {
        const reply = await request('v2-house', { action: 'setConfig', automation })
        if (state.closed) return
        await load()
        if (state.closed) return
        showNotice(base.notice, reply.message || '自动规则配置已保存。')
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function runAutomation() {
      if (busy) return
      busy = true
      await withBusy(runAuto, async () => {
        try {
          const reply = await request('v2-house', { action: 'runAutomation' })
          if (state.closed) return
          await load()
          if (state.closed) return
          showNotice(base.notice, reply.message || '自动规则执行完成。')
        } catch (error) {
          showNotice(base.notice, safeError(error), 'error')
        }
      })
      busy = false
    }

    async function verdict(id, next, remove = false) {
      try {
        const reply = await request('v2-house', { action: 'verdict', id, verdict: next })
        if (state.closed) return
        await load()
        if (state.closed) return
        showNotice(base.notice, reply.message || (remove ? '已清除手动评价。' : '评价已保存。'))
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    await load()
    return () => {}
  }

  async function renderIterate(host, key, state) {
    const base = shell(host, '', '')
    let projectDefault = 'studio'
    try {
      if (typeof win.S?.project === 'function') projectDefault = win.S.project() || 'studio'
      else if (typeof win.S?.project === 'string' && win.S.project) projectDefault = win.S.project
    } catch {}
    let detail = null
    let busy = false
    const refresh = button('刷新历史', () => void loadList())
    base.page.append(pageHead('自动多轮创作', '规划和登记只记录目标与预算；页面不会自动派发或推进 GPU 任务。', [refresh]))
    const project = h('input', { className: 'c2m-input', type: 'text', maxLength: 96, value: projectDefault })
    const goal = h('textarea', { className: 'c2m-input', rows: 3, maxLength: 2000, placeholder: '一句话描述创作目标与停止条件' })
    const budgetInputs = {
      maxImages: h('input', { className: 'c2m-input', type: 'number', min: 1, value: '2' }),
      maxRounds: h('input', { className: 'c2m-input', type: 'number', min: 1, value: '2' }),
      maxSeconds: h('input', { className: 'c2m-input', type: 'number', min: 1, value: '120' }),
      maxBytes: h('input', { className: 'c2m-input', type: 'number', min: 1, value: '134217728' }),
      maxCost: h('input', { className: 'c2m-input', type: 'number', min: 0, value: '0' }),
      targetScore: h('input', { className: 'c2m-input', type: 'number', min: 0, max: 100, step: '0.1', value: '75' }),
      maxFailures: h('input', { className: 'c2m-input', type: 'number', min: 1, value: '2' }),
    }
    const formPanel = h('section', { className: 'c2m-panel' },
      h('h3', { text: '目标与预算' }),
      field('项目标识', project, '记录按项目隔离；不能包含路径或网址。'),
      field('一句话创作目标', goal),
      h('div', { className: 'c2m-form-grid' },
        field('最多图片', budgetInputs.maxImages), field('最多轮数', budgetInputs.maxRounds),
        field('最多秒数', budgetInputs.maxSeconds), field('最多字节', budgetInputs.maxBytes),
        field('费用上限（微单位）', budgetInputs.maxCost), field('目标分数（0-100）', budgetInputs.targetScore),
        field('连续失败上限', budgetInputs.maxFailures),
      ),
      h('div', { className: 'c2m-card-actions' },
        button('预览方案', () => void submit('plan')),
        button('登记多轮', () => void submit('start'), 'c2m-primary'),
      ),
    )
    const preview = h('div')
    const list = h('div', { className: 'c2m-list' })
    const detailHost = h('div')
    base.page.append(formPanel, preview, h('section', { className: 'c2m-panel' }, h('h3', { text: '多轮记录' }), list), detailHost)

    function projectValue() {
      const value = project.value.trim()
      if (!value) throw Error('请填写项目标识')
      return value
    }

    function budgetValue() {
      const output = {}
      for (const [name, input] of Object.entries(budgetInputs)) {
        const value = input.value.trim() === '' ? NaN : Number(input.value)
        if (!Number.isFinite(value)) throw Error('预算必须是有效数字')
        output[name] = value
      }
      return output
    }

    function replyMessage(reply, fallback) {
      return cleanText(reply?.message || reply?.code || fallback, 420)
    }

    function renderPreview(reply) {
      clear(preview)
      if (!reply) return
      preview.append(h('section', { className: 'c2m-panel' },
        h('h3', { text: '方案预览（未登记）' }),
        h('p', { text: replyMessage(reply, '预览完成。') }),
        reply.goal ? h('p', { className: 'c2m-goal', text: cleanText(reply.goal, 500) }) : null,
        h('div', { className: 'c2m-detail-grid' },
          labelValue('状态', ITERATE_STATUS[reply.status] || reply.status),
          labelValue('项目', reply.project),
          labelValue('预算', reply.budget ? jsonPretty(reply.budget) : ''),
          labelValue('已用', reply.used ? jsonPretty(reply.used) : ''),
        ),
        reply.recipe ? h('pre', { className: 'c2m-pre', text: typeof reply.recipe === 'string' ? reply.recipe : jsonPretty(reply.recipe) }) : null,
        reply.change ? h('pre', { className: 'c2m-pre', text: typeof reply.change === 'string' ? reply.change : jsonPretty(reply.change) }) : null,
      ))
    }

    function renderDetail() {
      clear(detailHost)
      if (!detail) return
      const rounds = Array.isArray(detail.rounds) ? detail.rounds : []
      const actions = h('div', { className: 'c2m-card-actions' })
      if (['registered', 'queued', 'running', 'planning', 'iterating', 'active'].includes(detail.status)) actions.append(button('暂停后续', () => void control('pause')))
      if (detail.status === 'paused') actions.append(button('恢复允许推进', () => void control('resume')))
      if (!['completed', 'cancelled', 'failed', 'stopped'].includes(detail.status)) actions.append(button('取消', () => void control('cancel'), 'c2m-danger'))
      detailHost.append(h('section', { className: 'c2m-panel' },
        h('div', { className: 'c2m-panel-head' },
          h('h3', { text: '记录详情' }),
          h('span', { className: 'c2m-badge', text: ITERATE_STATUS[detail.status] || detail.status || '状态未知' }),
        ),
        h('p', { className: 'c2m-meta', text: '编号：' + cleanText(detail.id, 100) }),
        h('p', { className: 'c2m-goal', text: detail.goal || '未返回目标文本' }),
        detail.reason ? h('p', { className: 'c2m-warning', text: '原因：' + cleanText(detail.reason, 300) }) : null,
        h('p', { className: 'c2m-meta', text: '已用：' + jsonPretty(detail.used || {}) + ' · 预算：' + jsonPretty(detail.budget || {}) }),
        actions,
        rounds.length
          ? h('div', { className: 'c2m-round-list' }, rounds.map(round => h('article', { className: 'c2m-mini-card' },
            h('div', { className: 'c2m-badges' },
              h('span', { className: 'c2m-badge', text: '第 ' + (Number(round.index) + 1) + ' 轮' }),
              detail.best?.index === round.index ? h('span', { className: 'c2m-badge is-ok', text: '最佳' }) : null,
            ),
            h('p', { className: 'c2m-meta', text: '分数 ' + (round.score ?? '未评') + ' · 硬条件 ' + (round.hardPass === true ? '通过' : round.hardPass === false ? '未通过' : '未记录') }),
            round.change ? h('p', { text: cleanText(round.change, 500) }) : null,
            round.reason ? h('p', { className: 'c2m-meta', text: cleanText(round.reason, 300) }) : null,
          )))
          : h('p', { className: 'c2m-empty', text: '尚无轮次证据。可信宿主每次推进至多生成一个样本。' }),
      ))
    }

    async function send(body) {
      return await request('iterate', body)
    }

    async function submit(action) {
      if (busy) return
      busy = true
      try {
        const payload = { action, project: projectValue(), goal: goal.value.trim(), budget: budgetValue() }
        if (!payload.goal) throw Error('请填写一句话创作目标')
        showNotice(base.notice, action === 'plan' ? '正在请求只读预览…' : '正在登记多轮记录；不会直接启动生成…')
        const reply = await send(payload)
        if (state.closed) return
        if (reply?.ok === false) {
          showNotice(base.notice, replyMessage(reply, action === 'plan' ? '预览未完成。' : '登记未完成。'), 'error')
          return
        }
        if (action === 'plan') {
          renderPreview(reply)
          showNotice(base.notice, replyMessage(reply, '预览已返回，尚未登记。'))
        } else {
          clear(preview)
          showNotice(base.notice, '已登记记录 ' + cleanText(reply?.id || '', 80) + '，等待可信宿主推进。')
          await loadList()
          if (reply?.id) await openDetail(reply.id)
        }
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      } finally { busy = false }
    }

    async function loadList() {
      try {
        const reply = await send({ action: 'list', project: projectValue() })
        if (state.closed) return
        clear(list)
        if (reply?.ok === false) {
          list.append(h('p', { className: 'c2m-empty', text: replyMessage(reply, '无法读取记录。') }))
          return
        }
        const items = Array.isArray(reply?.items) ? reply.items : []
        if (!items.length) { list.append(h('p', { className: 'c2m-empty', text: '当前项目暂无可展示的多轮记录。' })); return }
        list.append(...items.map(item => h('button', { type: 'button', className: 'c2m-list-button', onclick: () => void openDetail(item.id) },
          h('span', { className: 'c2m-badge', text: ITERATE_STATUS[item.status] || item.status || '状态未知' }),
          h('strong', { text: cleanText(item.goal || item.id, 180) }),
          h('small', { text: cleanText(item.id, 100) }),
        )))
      } catch (error) {
        clear(list)
        list.append(h('p', { className: 'c2m-empty', text: safeError(error) }))
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function openDetail(id) {
      try {
        const reply = await send({ action: 'detail', project: projectValue(), id })
        if (state.closed) return
        if (reply?.ok === false) { showNotice(base.notice, replyMessage(reply, '详情读取失败。'), 'error'); return }
        detail = reply
        renderDetail()
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function control(action) {
      if (!detail?.id) return
      try {
        const reply = await send({ action, project: projectValue(), id: detail.id })
        if (state.closed) return
        showNotice(base.notice, replyMessage(reply, '操作回执已返回。'), reply?.ok === false ? 'error' : 'info')
        await openDetail(detail.id)
        await loadList()
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    await loadList()
    return () => {}
  }

  async function renderResearch(host, key, state) {
    const base = shell(host, '', '')
    let models = []
    let entries = []
    let detail = null
    let requestId = newRequestId()
    base.page.append(pageHead('实验历史与研究记录', '研究对照只支持计划预览、显式入队、详情和控制；页面不会推进样本或启动 GPU。', [
      button('刷新模型与队列', () => void loadModelsAndList()),
    ]))
    const project = h('input', { className: 'c2m-input', type: 'text', maxLength: 96, value: 'studio' })
    const hypothesis = h('textarea', { className: 'c2m-input', rows: 3, maxLength: 4000, placeholder: '可核验的研究假设' })
    const workflow = select([['', '请选择可用工作流']], '')
    const baseSelect = select([['', '请选择底模']], '')
    const loraSelect = select([['', '请选择对照 LoRA']], '')
    const weights = h('input', { className: 'c2m-input', type: 'text', placeholder: '例如 0.4, 0.7, 1.0（1-5 个非零权重）' })
    const seeds = h('input', { className: 'c2m-input', type: 'text', placeholder: '例如 1001, 1002（1-5 个非负整数）' })
    const prompt = h('textarea', { className: 'c2m-input', rows: 3, maxLength: 20000, placeholder: '实验固定提示词' })
    const budget = {
      maxImages: h('input', { className: 'c2m-input', type: 'number', min: 1, value: '6' }),
      maxSeconds: h('input', { className: 'c2m-input', type: 'number', min: 1, value: '300' }),
      maxBytes: h('input', { className: 'c2m-input', type: 'number', min: 1, value: '536870912' }),
    }
    const requestKey = h('input', { className: 'c2m-input', type: 'text', maxLength: 128, value: requestId })
    const refreshList = button('刷新当前项目队列', () => void loadList())
    const list = h('div', { className: 'c2m-list' })
    const detailHost = h('div')
    base.page.append(
      h('section', { className: 'c2m-panel' },
        h('h3', { text: '研究草稿' }),
        h('div', { className: 'c2m-form-grid' }, field('项目', project), field('工作流', workflow), field('底模', baseSelect), field('对照 LoRA', loraSelect)),
        field('研究假设', hypothesis),
        field('固定提示词', prompt),
        h('div', { className: 'c2m-form-grid' }, field('对照权重', weights), field('固定种子', seeds)),
        h('div', { className: 'c2m-form-grid' }, field('最多图片', budget.maxImages), field('最多秒数', budget.maxSeconds), field('最多字节', budget.maxBytes)),
        field('入队唯一键', requestKey, '失败重试沿用同一键；成功入队后自动换新。'),
        h('div', { className: 'c2m-card-actions' },
          button('预览计划（不入队）', () => void submit('plan')),
          button('显式入队（不启动）', () => void submit('enqueue'), 'c2m-primary'),
          button('换新键', () => { requestId = newRequestId(); requestKey.value = requestId }),
        ),
      ),
      h('section', { className: 'c2m-panel' },
        h('div', { className: 'c2m-panel-head' }, h('h3', { text: '实验队列与历史' }), refreshList),
        list,
      ),
      detailHost,
    )

    function newRequestId() {
      try { return 'research-' + win.crypto.randomUUID() } catch { return 'research-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12) }
    }

    function parseList(value, label) {
      const items = String(value || '').trim().split(/[\s,，]+/).filter(Boolean)
      if (!items.length) throw Error('请填写' + label)
      return items
    }

    async function loadModels() {
      try {
        const [modelReply, catalogReply] = await Promise.all([
          request('models', null),
          request('catalog', null).catch(() => ({ entries: [] })),
        ])
        if (state.closed) return
        models = Array.isArray(modelReply.models) ? modelReply.models.filter(item => item.available !== false) : []
        entries = Array.isArray(catalogReply.entries) ? catalogReply.entries.filter(item => item.ready !== false) : []
        clear(workflow)
        workflow.append(h('option', { value: '', text: entries.length ? '请选择可用工作流' : '当前无可用工作流' }))
        for (const entry of entries) workflow.append(h('option', { value: entry.id, text: cleanText(entry.id + (entry.ready ? '' : ' · 未就绪'), 100) }))
        clear(baseSelect)
        baseSelect.append(h('option', { value: '', text: '请选择底模' }))
        for (const model of models.filter(item => item.kind === 'base')) baseSelect.append(h('option', { value: model.id, text: cleanText(model.name + ' · ' + (model.family || '未知架构'), 120) }))
        clear(loraSelect)
        loraSelect.append(h('option', { value: '', text: '请选择对照 LoRA' }))
        for (const model of models.filter(item => item.kind === 'lora')) loraSelect.append(h('option', { value: model.id, text: cleanText(model.name + ' · ' + (model.family || '未知架构'), 120) }))
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    function buildPayload(action) {
      const projectValue = project.value.trim()
      if (!projectValue) throw Error('请填写项目标识')
      const workflowId = workflow.value
      const entry = entries.find(item => item.id === workflowId)
      const hash = entry?.hash || entry?.workflowHash || ''
      if (!workflowId || !hash) throw Error('请选择带有模板哈希的可用工作流')
      const baseId = baseSelect.value
      const loraId = loraSelect.value
      const baseModel = models.find(item => item.id === baseId)
      const loraModel = models.find(item => item.id === loraId)
      if (!baseModel || !loraModel) throw Error('请选择底模与对照 LoRA')
      if (baseModel.family !== loraModel.family) throw Error('底模与 LoRA 架构不一致')
      const payload = {
        action,
        project: projectValue,
        hypothesis: hypothesis.value.trim(),
        workflow: workflowId,
        hash,
        prompt: prompt.value.trim(),
        baseId,
        loraId,
        weights: parseList(weights.value, '对照权重').map(value => {
          const number = Number(value)
          if (!Number.isFinite(number) || number === 0 || number < -20 || number > 20) throw Error('权重需为 -20 至 20 的非零数字')
          return number
        }),
        seeds: parseList(seeds.value, '固定种子').map(value => {
          if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('种子必须是非负整数')
          return Number(value)
        }),
        budget: {
          maxImages: Number(budget.maxImages.value),
          maxSeconds: Number(budget.maxSeconds.value),
          maxBytes: Number(budget.maxBytes.value),
        },
      }
      if (!payload.hypothesis || !payload.prompt) throw Error('请填写研究假设和固定提示词')
      if (action === 'enqueue') payload.requestId = requestKey.value.trim()
      return payload
    }

    async function submit(action) {
      try {
        const payload = buildPayload(action)
        showNotice(base.notice, action === 'plan' ? '正在请求只读计划预览…' : '正在显式入队；不会启动样本…')
        const reply = await request('research', payload)
        if (state.closed) return
        if (action === 'plan') {
          clear(detailHost)
          detailHost.append(renderExperiment(reply, true))
          showNotice(base.notice, '计划预览已返回；未写入、未入队。')
        } else {
          detail = reply
          requestId = newRequestId()
          requestKey.value = requestId
          renderDetail()
          await loadList()
          showNotice(base.notice, '已显式入队，状态：' + (RESEARCH_STATUS[reply.status] || reply.status || '未知') + '。')
        }
      } catch (error) {
        showNotice(base.notice, safeError(error), action === 'enqueue' ? 'warning' : 'error')
      }
    }

    function renderExperiment(experiment, preview = false) {
      const steps = Array.isArray(experiment.steps) ? experiment.steps : []
      const actions = h('div', { className: 'c2m-card-actions' })
      if (!preview) {
        if (['queued', 'running'].includes(experiment.status)) actions.append(button('暂停', () => void control('pause')))
        if (experiment.status === 'paused') actions.append(button('恢复', () => void control('resume')))
        if (['queued', 'running', 'paused', 'uncertain'].includes(experiment.status)) actions.append(button('取消', () => void control('cancel'), 'c2m-danger'))
      }
      return h('section', { className: 'c2m-panel' },
        h('div', { className: 'c2m-panel-head' },
          h('h3', { text: preview ? '计划预览 · 未入队' : '实验详情' }),
          h('span', { className: 'c2m-badge', text: RESEARCH_STATUS[experiment.status] || experiment.status || '状态未知' }),
        ),
        h('p', { className: 'c2m-meta', text: '编号：' + cleanText(experiment.id, 100) }),
        h('p', { className: 'c2m-goal', text: cleanText(experiment.hypothesis || '', 800) }),
        experiment.reason ? h('p', { className: 'c2m-warning', text: '原因：' + cleanText(experiment.reason, 300) }) : null,
        h('p', { className: 'c2m-meta', text: '工作流 ' + cleanText(experiment.workflow || '', 100) + ' · 模板哈希 ' + shortHash(experiment.hash) }),
        h('p', { className: 'c2m-meta', text: '预算：' + jsonPretty(experiment.budget || {}) + ' · 已用：' + jsonPretty(experiment.used || {}) }),
        actions,
        steps.length
          ? h('div', { className: 'c2m-card-grid' }, steps.map(step => {
            const image = step.imageId ? imageSrc('image?id=' + encodeURIComponent(step.imageId)) : ''
            const scores = step.assessment?.scores && typeof step.assessment.scores === 'object'
              ? Object.entries(step.assessment.scores).map(([name, score]) => name + ' ' + Math.round(Number(score) * 100) + '%').join(' · ')
              : ''
            return h('article', { className: 'c2m-card' },
              h('div', { className: 'c2m-media' }, safeImg(image, '实验样图')),
              h('div', { className: 'c2m-badges' },
                h('span', { className: 'c2m-badge', text: STEP_STATUS[step.status] || step.status || '状态未知' }),
                step.weight === 0 ? h('span', { className: 'c2m-badge is-ok', text: '基准' }) : h('span', { className: 'c2m-badge', text: '权重 ' + step.weight }),
              ),
              h('p', { className: 'c2m-meta', text: 'Seed ' + (step.seed ?? '未提供') + ' · 步骤 ' + (Number(step.index) + 1) }),
              scores ? h('p', { className: 'c2m-meta', text: '机器评分：' + scores }) : h('p', { className: 'c2m-meta', text: '机器评价：待人工核对' }),
              step.reason ? h('p', { className: 'c2m-meta', text: cleanText(step.reason, 260) }) : null,
            )
          }))
          : h('p', { className: 'c2m-empty', text: '尚无样本步骤。' }),
      )
    }

    function renderDetail() {
      clear(detailHost)
      if (detail) detailHost.append(renderExperiment(detail, false))
    }

    async function loadList() {
      clear(list)
      try {
        const reply = await request('research', { action: 'list', project: project.value.trim() || 'studio' })
        if (state.closed) return
        const items = Array.isArray(reply?.items) ? reply.items : []
        if (!items.length) { list.append(h('p', { className: 'c2m-empty', text: '当前项目暂无实验记录。' })); return }
        list.append(...items.map(item => h('button', { type: 'button', className: 'c2m-list-button', onclick: () => void openDetail(item.id) },
          h('span', { className: 'c2m-badge', text: RESEARCH_STATUS[item.status] || item.status || '状态未知' }),
          h('strong', { text: cleanText(item.hypothesis || item.id, 180) }),
          h('small', { text: '完成 ' + (item.completed ?? '未知') + ' / ' + (item.total ?? '未知') + ' · ' + cleanText(item.id, 80) }),
        )))
      } catch (error) {
        list.append(h('p', { className: 'c2m-empty', text: safeError(error) }))
      }
    }

    async function openDetail(id) {
      try {
        const reply = await request('research', { action: 'detail', project: project.value.trim() || 'studio', id })
        if (state.closed) return
        detail = reply
        renderDetail()
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function control(action) {
      if (!detail?.id) return
      try {
        const reply = await request('research', { action, project: detail.project || project.value.trim(), id: detail.id })
        if (state.closed) return
        detail = reply
        renderDetail()
        await loadList()
        showNotice(base.notice, (action === 'pause' ? '暂停' : action === 'resume' ? '恢复' : '取消') + '回执：' + (RESEARCH_STATUS[reply.status] || reply.status || '状态未确认'))
      } catch (error) {
        showNotice(base.notice, safeError(error), 'warning')
      }
    }

    async function loadModelsAndList() {
      await loadModels()
      await loadList()
      showNotice(base.notice, '已读取模型档案与当前项目实验队列。')
    }

    await loadModels()
    await loadList()
    return () => {}
  }

  async function renderDiscovery(host, key, state) {
    const base = shell(host, '', '')
    let last = { ok: false, mode: 'offline', sites: [], local: [], candidates: [], installed: [] }
    base.page.append(pageHead('本地优先的 LoRA 发现', '默认仅检索本地；联网、下载与研究入队均由后端逐项核验授权，不自动执行。', [
      button('刷新本地状态', () => void run({ action: 'list', project: project.value.trim() || 'studio' })),
    ]))
    const project = h('input', { className: 'c2m-input', type: 'text', maxLength: 96, value: 'studio' })
    const keywords = h('input', { className: 'c2m-input', type: 'text', placeholder: '关键词，用逗号分隔，最多 12 个' })
    const architecture = select([['', '全部架构']].concat(DISCOVERY_ARCHITECTURES.map(item => [item, item])), '')
    const site = h('input', { className: 'c2m-input', type: 'text', placeholder: '可选：精确小写主机名' })
    const explicit = checkbox('本次明确允许联网检索（仅限授权站点）')
    const authHost = h('div', { className: 'c2m-status-box' })
    const localHost = h('div')
    const remoteHost = h('div')
    const installedHost = h('div')
    base.page.append(
      h('section', { className: 'c2m-panel' },
        h('div', { className: 'c2m-form-grid' }, field('项目', project), field('关键词', keywords), field('架构', architecture), field('站点', site)),
        explicit.wrap,
        h('div', { className: 'c2m-card-actions' }, button('检索', () => void search(), 'c2m-primary')),
        authHost,
      ),
      localHost, remoteHost, installedHost,
    )

    function knownLicense(value) {
      const text = String(value || '').toLowerCase().replace(/\s+/g, ' ').trim()
      return Boolean(text) && !/^(?:unknown(?:\b|[-_].*)?|unlicensed|none|n\/?a|noassertion|not specified)$/.test(text)
    }

    function candidateKey(item) { return String(item.site || '') + '\u0000' + String(item.id || '') }

    function isInstalled(item) {
      return (last.installed || []).some(row => row.sha256 === item.sha256 || candidateKey(row) === candidateKey(item))
    }

    function renderAuth() {
      clear(authHost)
      const manual = last.ok === true && last.mode === 'manual'
      authHost.append(
        h('strong', { text: manual ? '已取得可信手动授权' : '当前离线或仅本地检索' }),
        h('span', { text: manual ? '授权站点：' + ((last.sites || []).join('、') || '无') : '未提供可信下载或入队授权；远程操作保持禁用。' }),
      )
    }

    function renderCandidates() {
      renderAuth()
      const sections = [
        [localHost, '本地模型', last.local || [], 'local'],
        [remoteHost, '远程候选', last.candidates || [], 'remote'],
        [installedHost, '当前项目已安装', last.installed || [], 'installed'],
      ]
      for (const [hostNode, title, items, section] of sections) {
        clear(hostNode)
        const panel = h('section', { className: 'c2m-panel' }, h('h3', { text: title + '（' + items.length + '）' }))
        if (!items.length) panel.append(h('p', { className: 'c2m-empty', text: section === 'remote' ? '暂无远程候选；未授权时不会访问远程站点。' : '暂无记录。' }))
        else panel.append(h('div', { className: 'c2m-card-grid' }, items.slice(0, 120).map(item => {
          const manual = last.ok === true && last.mode === 'manual' && (last.sites || []).includes(item.site)
          const installed = isInstalled(item)
          const compatible = item.compatible === true
          const licensed = knownLicense(item.license)
          const reason = !manual ? '尚未取得可信手动授权' : !compatible ? '架构不兼容' : !licensed ? '许可未知' : ''
          const download = button('下载并安装', () => void mutate('download', item), 'c2m-primary')
          download.disabled = !manual || !compatible || !licensed || installed || Boolean(reason)
          if (section !== 'remote' && section !== 'local') download.hidden = true
          const enqueue = button('申请研究入队', () => void mutate('enqueue', item))
          enqueue.disabled = !manual || !compatible || !licensed || !installed || Boolean(reason)
          if (section !== 'installed') enqueue.hidden = true
          return h('article', { className: 'c2m-card' },
            h('div', { className: 'c2m-badges' },
              h('span', { className: 'c2m-badge ' + (compatible ? 'is-ok' : 'is-warn'), text: compatible ? '兼容' : '不兼容' }),
              h('span', { className: 'c2m-badge ' + (licensed ? 'is-ok' : 'is-warn'), text: licensed ? '许可明确' : '许可未知' }),
              installed ? h('span', { className: 'c2m-badge is-ok', text: '已安装' }) : null,
            ),
            h('strong', { text: cleanText(item.name || item.id, 160) }),
            h('p', { className: 'c2m-meta', text: cleanText(item.site || '本机', 60) + ' · ' + cleanText(item.architecture || '未知架构', 40) + ' · ' + formatBytes(item.bytes) }),
            h('p', { className: 'c2m-meta', text: '许可 ' + cleanText(item.license || '未知', 60) + ' · 版本 ' + cleanText(item.version || '未声明', 40) + ' · SHA ' + shortHash(item.sha256) }),
            reason ? h('p', { className: 'c2m-hint', text: reason }) : null,
            h('div', { className: 'c2m-card-actions' }, download.hidden ? null : download, enqueue.hidden ? null : enqueue),
          )
        })))
        hostNode.append(panel)
      }
    }

    function applyReply(reply) {
      last = {
        ok: reply?.ok === true,
        code: cleanText(reply?.code || '', 60),
        message: cleanText(reply?.message || '', 400),
        mode: reply?.mode === 'manual' ? 'manual' : 'offline',
        sites: Array.isArray(reply?.sites) ? reply.sites.filter(item => typeof item === 'string') : [],
        local: Array.isArray(reply?.local) ? reply.local : [],
        candidates: Array.isArray(reply?.candidates) ? reply.candidates : [],
        installed: Array.isArray(reply?.installed) ? reply.installed : [],
        enqueued: reply?.enqueued || null,
      }
      renderCandidates()
    }

    async function run(payload) {
      showNotice(base.notice, payload.action === 'search' && payload.explicit ? '正在按明确授权检索授权站点…' : '正在读取本地候选项…')
      try {
        const reply = await request('discover', payload)
        if (state.closed) return reply
        if (reply?.ok === false) {
          showNotice(base.notice, cleanText(reply.message || reply.code || '发现请求未完成', 500), 'warning')
          return reply
        }
        applyReply(reply)
        showNotice(base.notice, reply.message || (reply.code === 'local_results' ? '已完成本地检索。' : '请求完成。'))
        return reply
      } catch (error) {
        if (state.closed) return null
        showNotice(base.notice, safeError(error), 'error')
        return null
      }
    }

    async function search() {
      const payload = { action: 'search', project: project.value.trim() || 'studio' }
      const keywordList = keywords.value.split(/[,，]/).map(value => value.trim()).filter(Boolean)
      if (keywordList.length) payload.keywords = keywordList
      if (architecture.value) payload.architecture = architecture.value
      if (site.value.trim()) payload.site = site.value.trim().toLowerCase()
      if (explicit.input.checked) payload.explicit = true
      await run(payload)
    }

    async function mutate(action, item) {
      if (!item?.site || !item?.id) return
      const reply = await run({ action, project: project.value.trim() || 'studio', site: item.site, candidateId: item.id })
      if (reply?.ok === true && action === 'enqueue' && reply.enqueued) {
        showNotice(base.notice, '已申请研究入队：' + cleanText(reply.enqueued.id || '', 100) + ' · ' + cleanText(reply.enqueued.status || '', 60), 'info')
      }
    }

    renderCandidates()
    await run({ action: 'list', project: project.value.trim() || 'studio' })
    return () => {}
  }

  async function renderSettings(host, key, state) {
    const base = shell(host, '', '')
    let data = null
    let upscaleMode = 'manual'
    try {
      const saved = win.localStorage?.getItem('studio22.upscale.mode')
      if (UPSCALE_MODES.some(([value]) => value === saved)) upscaleMode = saved
    } catch {}
    base.page.append(pageHead('设置', 'AI 角色、服务状态与超分自动模式统一在工作台设置里配置。'))
    const nav = h('section', { className: 'c2m-panel' },
      h('h3', { text: '原生功能入口' }),
      h('div', { className: 'c2m-card-actions' },
        button('资源管理', () => win.B?.open?.('admin')),
        button('参考图与素材', () => win.B?.open?.('material')),
        button('个人偏好', () => win.B?.open?.('taste')),
        button('文件整理', () => win.B?.open?.('house')),
        button('多轮创作', () => win.B?.open?.('iterate')),
        button('研究记录', () => win.B?.open?.('research')),
        button('候选发现', () => win.B?.open?.('discovery')),
        button('资源目录与首次自检', () => {
          onboardPanel.scrollIntoView?.({ block: 'start' })
          onboardPanel.focus?.()
        }),
      ),
    )
    const upscalePanel = h('section', { className: 'c2m-panel' },
      h('h3', { text: '超分自动触发' }),
      h('p', { className: 'c2m-hint', text: '仅使用 SeedVR2 7B，由超分入口选择倍率。手动为默认模式；只有已有真实评价时才会触发“最佳结果自动”。' }),
    )
    const upscaleSelect = select(UPSCALE_MODES, upscaleMode)
    upscaleSelect.onchange = () => {
      upscaleMode = upscaleSelect.value
      try { win.localStorage?.setItem('studio22.upscale.mode', upscaleMode) } catch {}
      showNotice(base.notice, '超分自动模式已保存为：' + (UPSCALE_MODES.find(item => item[0] === upscaleMode)?.[1] || upscaleMode))
    }
    upscalePanel.append(field('自动触发策略', upscaleSelect))
    const rolePanel = h('section', { className: 'c2m-panel' }, h('h3', { text: 'AI 角色与服务' }), h('p', { className: 'c2m-empty', text: '正在读取 DSH 配置…' }))
    const dirsPanel = h('section', {
      className: 'c2m-panel',
      tabindex: '-1',
      dataset: { c2mPanel: 'model-dirs' },
    }, h('h3', { text: '资源目录' }), h('p', { className: 'c2m-empty', text: '正在读取目录配置…' }))
    const onboardPanel = h('section', {
      className: 'c2m-panel',
      tabindex: '-1',
      dataset: { c2mPanel: 'onboarding' },
    }, h('h3', { text: '首次启动自检' }), h('p', { className: 'c2m-empty', text: '正在自检…' }))
    base.page.append(nav, onboardPanel, dirsPanel, upscalePanel, rolePanel)

    const ONBOARD_SKIP_KEY = 'artsense.onboarding.dismissed'
    const CHECK_LABELS = { ok: '通过', warn: '待处理', error: '未通过', unknown: '待检测' }
    const CHECK_TONES = { ok: 'is-ok', warn: 'is-warn', error: 'is-err', unknown: 'is-unknown' }
    const SOURCE_LABELS = { studio: '工作台', comfy: 'ComfyUI', experiment: '实验', legacy: '历史' }
    const SECTION_LABELS = { daily: '日常', experiment: '实验' }
    let checkStatus = null
    let checkHost = null
    let checkSkip = null
    let dirStatus = null
    let modelDirsHost = null
    let galleryDirsHost = null
    let modelKind = null
    let modelDirInput = null
    let galleryDirInput = null
    let gallerySource = null
    let gallerySection = null
    let scanProgress = null

    function buildOnboardPanel(panel) {
      checkStatus = h('p', { className: 'c2m-hint', text: '正在检测 ComfyUI 连接、节点、模型与目录…' })
      checkHost = h('div', { className: 'c2m-check-grid' })
      checkSkip = checkbox('以后不再自动弹出（仍可从设置重新打开）')
      // 勾选/取消即刻生效：不再要求再点一次「保存跳过」。
      checkSkip.input.addEventListener('change', () => void saveSkip())
      panel.append(
        h('p', { className: 'c2m-hint', text: '首次启动检查 4 项：ComfyUI 连接、节点、模型、目录。检测到问题时按卡片上的按钮处理。' }),
        checkStatus,
        checkHost,
        h('div', { className: 'c2m-card-actions' }, button('重新检测', () => void runCheck(), 'c2m-primary')),
        h('div', { className: 'c2m-card-actions' }, checkSkip.wrap, button('保存跳过', () => void saveSkip())),
      )
    }

    function buildDirsPanel(panel) {
      dirStatus = h('p', { className: 'c2m-hint', text: '正在读取数据目录…' })
      modelDirsHost = h('div', { className: 'c2m-dir-list' })
      galleryDirsHost = h('div', { className: 'c2m-dir-list' })
      modelKind = select([['model-base', '底模目录'], ['model-lora', 'LoRA 目录']], 'model-base')
      modelDirInput = h('input', { className: 'c2m-input', type: 'text', placeholder: '绝对路径，例如 D:\\ComfyUI\\models\\checkpoints', 'aria-label': '模型目录路径' })
      galleryDirInput = h('input', { className: 'c2m-input', type: 'text', placeholder: '绝对路径，例如 E:\\作品库', 'aria-label': '作品目录路径' })
      gallerySource = select([['studio', '工作台'], ['comfy', 'ComfyUI'], ['experiment', '实验'], ['legacy', '历史']], 'studio')
      gallerySection = select([['daily', '日常'], ['experiment', '实验']], 'daily')
      scanProgress = h('p', { className: 'c2m-hint', text: '模型扫描会先让新模型可用，再在后台计算文件校验值。' })
      panel.append(
        dirStatus,
        h('h4', { className: 'c2m-subhead', text: '模型目录' }),
        modelDirsHost,
        h('div', { className: 'c2m-dir-form' },
          field('类型', modelKind),
          field('目录路径', modelDirInput),
          button('添加模型目录', () => void changeDir({ action: 'dir-add', kind: modelKind.value, dir: modelDirInput.value }), 'c2m-primary'),
          button('重新扫描模型', () => void rescanModels(), 'c2m-primary'),
        ),
        scanProgress,
        h('h4', { className: 'c2m-subhead', text: '作品目录' }),
        galleryDirsHost,
        h('div', { className: 'c2m-dir-form' },
          field('目录路径', galleryDirInput),
          field('来源', gallerySource),
          field('分区', gallerySection),
          button('添加作品目录', () => void changeDir({ action: 'dir-add', kind: 'gallery', dir: galleryDirInput.value, source: gallerySource.value, section: gallerySection.value }), 'c2m-primary'),
        ),
        h('p', { className: 'c2m-hint', text: '目录保存后立即生效；用 ARTSENSE_DATA_DIR 环境变量可让独立版与 MCP 共用同一数据目录。' }),
      )
    }

    function renderDirs(reply) {
      if (!reply || !dirStatus) return
      const dir = reply.dataDir || {}
      dirStatus.textContent = '数据目录：' + cleanText(dir.name || 'local-data', 120)
        + (dir.source === 'env' ? '（来自 ARTSENSE_DATA_DIR）' : '（默认位置）')
        + (dir.ok === false ? ' · 当前不可写' : '')
      clear(modelDirsHost)
      const rows = [...(reply.model?.base || []), ...(reply.model?.lora || [])]
      if (!rows.length) {
        modelDirsHost.append(h('p', { className: 'c2m-empty', text: '还没有模型目录。添加底模与 LoRA 目录后即可扫描模型。' }))
      } else {
        modelDirsHost.append(...rows.map(item => h('div', { className: 'c2m-dir-row' },
          h('span', { className: 'c2m-dir-name', text: cleanText(item.label, 160) }),
          h('span', { className: 'c2m-badge ' + (item.ok ? 'is-ok' : 'is-warn'), text: item.ok ? '可用' : '已失效' }),
          // 移除按目录身份（dir）执行：只传 index 会在外部改动配置后误删另一行。
          button('移除', () => void changeDir({
            action: 'dir-remove',
            kind: item.kind === 'base' ? 'model-base' : 'model-lora',
            dir: item.dir,
            index: item.index,
          }), 'c2m-danger'),
        )))
      }
      clear(galleryDirsHost)
      const gallery = Array.isArray(reply.gallery) ? reply.gallery : []
      if (!gallery.length) {
        galleryDirsHost.append(h('p', { className: 'c2m-empty', text: '还没有作品目录。添加后会收录其中的图片。' }))
      } else {
        galleryDirsHost.append(...gallery.map(item => h('div', { className: 'c2m-dir-row' },
          h('span', { className: 'c2m-dir-name', text: cleanText(item.label, 140) + ' · ' + (SOURCE_LABELS[item.source] || item.source) + ' / ' + (SECTION_LABELS[item.section] || item.section) }),
          h('span', { className: 'c2m-badge ' + (item.ok ? 'is-ok' : 'is-warn'), text: item.ok ? '可用' : '已失效' }),
          button('移除', () => void changeDir({
            action: 'dir-remove',
            kind: 'gallery',
            dir: item.dir,
            index: item.index,
          }), 'c2m-danger'),
        )))
      }
    }

    function renderCheck(reply) {
      if (!checkHost || !checkStatus) return
      const items = Array.isArray(reply?.items) ? reply.items : []
      checkStatus.textContent = reply?.ok ? '4 项检查全部通过。' : '有需要处理的检查项，卡片下方给出对应入口。'
      if (checkSkip) checkSkip.input.checked = reply?.dismissed === true
      clear(checkHost)
      if (!items.length) {
        checkHost.append(h('p', { className: 'c2m-empty', text: '没有拿到自检结果，请重新检测。' }))
        return
      }
      checkHost.append(...items.map(item => {
        const tone = CHECK_TONES[item.status] || 'is-warn'
        const card = h('article', { className: 'c2m-check-card ' + tone },
          h('div', { className: 'c2m-check-head' },
            h('strong', { text: cleanText(item.title || item.key || '检查项', 40) }),
            h('span', { className: 'c2m-badge ' + tone, text: CHECK_LABELS[item.status] || '待检测' }),
          ),
          h('p', { className: 'c2m-meta', text: cleanText(item.summary || '', 300) }),
        )
        if (item.detail) card.append(h('p', { className: 'c2m-hint', text: cleanText(item.detail, 300) }))
        if (item.fix?.label) {
          card.append(h('div', { className: 'c2m-card-actions' }, button(cleanText(item.fix.label, 24), () => void guide(item.fix))))
        }
        return card
      }))
    }

    async function runCheck() {
      try {
        const reply = await request('v2-settings', { action: 'onboarding' })
        if (state.closed) return
        renderCheck(reply)
      } catch (error) {
        if (state.closed) return
        if (checkStatus) checkStatus.textContent = safeError(error)
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function changeDir(payload) {
      try {
        const reply = await request('v2-settings', payload)
        if (state.closed) return
        renderDirs(reply)
        showNotice(base.notice, payload.action === 'dir-add' ? '目录已添加并生效。' : '目录已移除。')
        await runCheck()
      } catch (error) {
        if (!state.closed) showNotice(base.notice, safeError(error), 'error')
      }
    }

    function scanProgressText(scan) {
      if (!scan) return '模型扫描会先让新模型可用，再在后台计算文件校验值。'
      if (scan.error) return '扫描未完成：' + cleanText(scan.error, 200)
      const warnings = Array.isArray(scan.warningCodes) ? scan.warningCodes.length : 0
      if (scan.scanning) {
        const pendingCount = Math.max(0, (Number(scan.total) || 0) - (Number(scan.done) || 0))
        return '扫描中（' + cleanText(scan.phase || 'hashing', 20) + '）：已入库 '
          + (Number(scan.models) || 0) + ' 个 · 待算校验值 ' + pendingCount
          + ' · 已完成 ' + (Number(scan.percent) || 0) + '%'
          + (warnings ? ' · ' + warnings + ' 项告警' : '')
      }
      const total = Number(scan.total) || 0
      const done = Number(scan.done) || 0
      // 读取失败的文件不会被标成"缺失"（保留原有档案），所以这里也不能宣称全部入库。
      if (warnings > 0 || (total > 0 && done < total)) {
        const failed = Math.max(0, total - done)
        return '扫描完成：共 ' + (Number(scan.models) || 0) + ' 个模型；'
          + (failed > 0 ? failed + ' 个文件的校验值未能读取' : '部分文件校验时出现告警')
          + '（' + (warnings || 1) + ' 项告警），已保留原有档案，可稍后重试。'
      }
      return '扫描完成：共 ' + (Number(scan.models) || 0) + ' 个模型，校验值已全部入库。'
    }

    async function pollModelScan() {
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const reply = await request('v2-settings', { action: 'model-scan-state' })
        if (state.closed) return
        const scan = reply?.scan || null
        if (scanProgress) scanProgress.textContent = scanProgressText(scan)
        if (!scan || scan.scanning !== true) return
        await new Promise(resolve => setTimeout(resolve, 900))
      }
    }

    async function rescanModels() {
      try {
        if (scanProgress) scanProgress.textContent = '正在扫描模型目录（先入库）…'
        const reply = await request('v2-settings', { action: 'model-scan' })
        if (state.closed) return
        if (scanProgress) scanProgress.textContent = scanProgressText(reply?.scan)
        showNotice(base.notice, '模型已可用，后台继续计算文件校验值。')
        await pollModelScan()
        await runCheck()
      } catch (error) {
        if (state.closed) return
        if (scanProgress) scanProgress.textContent = '扫描失败：' + safeError(error)
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function saveSkip() {
      try {
        const dismissed = checkSkip?.input?.checked === true
        await request('v2-settings', { action: 'onboarding-dismiss', dismissed })
        if (state.closed) return
        try {
          if (dismissed) win.localStorage?.setItem(ONBOARD_SKIP_KEY, '1')
          else win.localStorage?.removeItem(ONBOARD_SKIP_KEY)
        } catch {}
        showNotice(base.notice, dismissed ? '以后不再自动弹出首次自检。' : '已恢复首次自检提示。')
      } catch (error) {
        if (!state.closed) showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function guide(fix) {
      const action = String(fix?.action || '')
      const hint = cleanText(fix?.hint || '', 300)
      try {
        if (action === 'start-service') {
          showNotice(base.notice, '正在请求启动 ComfyUI…')
          await request('service', { action: 'start' })
        } else if (action === 'scan-models') {
          await rescanModels()
          return
        } else if (action === 'recheck') {
          await runCheck()
          return
        } else if (action === 'open-admin') {
          win.B?.open?.('admin')
          return
        } else if (action === 'add-model-dir') {
          modelDirInput?.focus?.()
          dirsPanel.scrollIntoView?.({ block: 'start' })
        } else if (action === 'open-dirs') {
          dirsPanel.scrollIntoView?.({ block: 'start' })
          modelDirInput?.focus?.()
        }
        showNotice(base.notice, hint || ('已执行：' + (fix?.label || action)), action === 'comfy-help' ? 'warning' : 'info')
        await runCheck()
      } catch (error) {
        if (!state.closed) showNotice(base.notice, safeError(error), 'error')
      }
    }

    buildOnboardPanel(onboardPanel)
    buildDirsPanel(dirsPanel)

    async function load() {
      try {
        data = await request('v2-settings', { action: 'get' })
        if (state.closed) return
        clear(rolePanel)
        const badgeText = data.standalone
          ? (data.ready ? '独立 API 已就绪' : '待配置独立 API')
          : (data.ready ? 'DSH 服务已就绪' : 'DSH 服务未就绪')
        const hintText = data.standalone
          ? '独立运行模式：填写兼容 OpenAI 的 API 地址（如 DeepSeek、Gemini OpenAI 端点、OpenRouter 或本地 Ollama）与密钥即可启用全部 5 个 AI 角色，无需启动 DSH。'
          : '使用 DSH 已配置的供应商与模型标识。强化会发送创作文本；测试只发送短文本。'
        rolePanel.append(
          h('div', { className: 'c2m-panel-head' }, h('h3', { text: 'AI 角色与服务' }), h('span', { className: 'c2m-badge ' + (data.ready ? 'is-ok' : 'is-warn'), text: badgeText })),
          h('p', { className: 'c2m-hint', text: hintText }),
        )
        const form = h('form', { className: 'c2m-role-form' })
        let apiBaseInput = null
        let apiKeyInput = null
        let apiModelInput = null
        if (data.standalone) {
          const cfg = data.apiConfig || {}
          apiBaseInput = h('input', {
            className: 'c2m-input',
            type: 'url',
            placeholder: '例如 https://api.deepseek.com/v1 或 http://127.0.0.1:11434/v1',
            value: cfg.baseUrl || '',
            'aria-label': '独立 API 地址',
          })
          apiKeyInput = h('input', {
            className: 'c2m-input',
            type: 'password',
            autocomplete: 'off',
            placeholder: cfg.hasKey ? '已保存（尾号 ' + (cfg.keyHint || '****') + '），留空保持不变' : '填写 API Key（本地 Ollama 可留空）',
            value: '',
            'aria-label': '独立 API 密钥',
          })
          apiModelInput = h('input', {
            className: 'c2m-input',
            type: 'text',
            placeholder: '可选：留空则按下方各角色的模型名调用（如 deepseek-chat / gemini-2.5-flash）',
            value: cfg.defaultModel || '',
            'aria-label': '统一默认模型',
          })
          const presets = [
            { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', provider: 'deepseek' },
            { label: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', provider: 'gemini' },
            { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemini-2.5-flash', provider: 'openrouter' },
            { label: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5vl:7b', provider: 'ollama' },
          ]
          const presetBar = h('div', { className: 'c2m-card-actions' }, h('span', { className: 'c2m-hint', text: '一键填入模板：' }))
          for (const preset of presets) {
            presetBar.append(button(preset.label, () => {
              apiBaseInput.value = preset.baseUrl
              apiModelInput.value = preset.model
              for (const roleInput of Object.values(inputs)) {
                roleInput.provider.value = preset.provider
                roleInput.model.value = preset.model
              }
              showNotice(base.notice, '已填入 ' + preset.label + ' 模板，填写 API Key 后点击保存即可。')
            }))
          }
          form.append(
            presetBar,
            field('独立 API 地址（Base URL）', apiBaseInput),
            field('API Key（本地安全保存，不回传明文）', apiKeyInput),
            field('统一默认模型（可选，填写后覆盖下方所有角色模型）', apiModelInput),
          )
        }
        const inputs = {}
        for (const [role, label] of Object.entries(ROLE_LABELS)) {
          const route = data.routes?.[role] || {}
          const provider = h('input', { className: 'c2m-input', type: 'text', required: true, value: route.provider || '', 'aria-label': label + '供应商' })
          const model = h('input', { className: 'c2m-input', type: 'text', required: true, value: route.model || '', 'aria-label': label + '模型' })
          inputs[role] = { provider, model }
          const test = button('测试', () => void testRole(role, test))
          form.append(h('div', { className: 'c2m-role-row' }, h('strong', { text: label }), provider, model, test))
        }
        const automatic = checkbox('定时检测资源变化', { checked: data.automatic === true })
        const save = h('button', { type: 'submit', className: 'c2m-button c2m-primary', text: '保存 AI 角色' })
        form.append(h('div', { className: 'c2m-card-actions' }, automatic.wrap, save))
        form.onsubmit = async event => {
          event.preventDefault()
          save.disabled = true
          try {
            const routes = Object.fromEntries(Object.entries(inputs).map(([role, item]) => [role, { provider: item.provider.value.trim(), model: item.model.value.trim() }]))
            const payload = { action: 'save', routes, automatic: automatic.input.checked }
            if (data.standalone && apiBaseInput) {
              payload.apiConfig = {
                baseUrl: apiBaseInput.value.trim(),
                defaultModel: apiModelInput ? apiModelInput.value.trim() : '',
              }
              if (apiKeyInput && apiKeyInput.value.trim()) {
                payload.apiConfig.apiKey = apiKeyInput.value.trim()
              }
            }
            const reply = await request('v2-settings', payload)
            if (state.closed) return
            data.routes = reply.routes || routes
            data.ready = reply.ready === true
            if (reply.apiConfig) data.apiConfig = reply.apiConfig
            const badgeEl = rolePanel.querySelector('.c2m-badge')
            if (badgeEl && data.standalone) {
              badgeEl.className = 'c2m-badge ' + (data.ready ? 'is-ok' : 'is-warn')
              badgeEl.textContent = data.ready ? '独立 API 已就绪' : '待配置独立 API'
            }
            if (apiKeyInput && data.apiConfig) {
              apiKeyInput.value = ''
              apiKeyInput.placeholder = data.apiConfig.hasKey ? '已保存（尾号 ' + (data.apiConfig.keyHint || '****') + '），留空保持不变' : '填写 API Key（本地 Ollama 可留空）'
            }
            data.automatic = automatic.input.checked
            showNotice(base.notice, 'AI 角色设置已保存，下一次调用生效。')
          } catch (error) {
            showNotice(base.notice, safeError(error), 'error')
          } finally { save.disabled = false }
        }
        rolePanel.append(form)
        try {
          renderDirs(await request('v2-settings', { action: 'onboarding-dirs' }))
          if (!state.closed) await runCheck()
        } catch (error) {
          if (!state.closed) showNotice(base.notice, safeError(error), 'error')
        }
        showNotice(base.notice, '设置已读取。')
      } catch (error) {
        if (state.closed) return
        rolePanel.append(h('p', { className: 'c2m-warning', text: safeError(error) }))
        showNotice(base.notice, safeError(error), 'error')
      }
    }

    async function testRole(role, node) {
      node.disabled = true
      try {
        const reply = await request('v2-settings', { action: 'test', role })
        if (state.closed) return
        showNotice(base.notice, ROLE_LABELS[role] + (reply.ok ? '测试已响应。' : '测试未响应。'), reply.ok ? 'info' : 'warning')
      } catch (error) {
        showNotice(base.notice, safeError(error), 'error')
      } finally { node.disabled = false }
    }

    await load()
    return () => {}
  }

  const ROUTES = {
    resources: renderAdmin,
    models: renderAdmin,
    flows: renderAdmin,
    admin: renderAdmin,
    material: renderMaterial,
    references: renderMaterial,
    taste: renderTaste,
    house: renderHouse,
    iterate: renderIterate,
    research: renderResearch,
    discovery: renderDiscovery,
    settings: renderSettings,
  }

  async function mount(host, key = 'resources', options = {}) {
    if (!host || typeof host.append !== 'function') throw TypeError('C2Manage.mount 需要有效容器')
    ensureCss()
    const route = ROUTES[key] ? key : 'resources'
    const state = { closed: false, key: route, options: options || {} }
    let cleanup = null
    try {
      cleanup = await ROUTES[route](host, route, state)
    } catch (error) {
      state.closed = true
      throw error
    }
    // 首次自检未通过或从空状态点击「去资源库扫描」时，设置页直接落到对应面板。
    const focusPanel = options && (options.focus === 'onboarding' || options.focus === 'model-dirs')
      ? options.focus
      : ''
    if (!state.closed && focusPanel) {
      try {
        const panel = host.querySelector?.(`[data-c2m-panel="${focusPanel}"]`)
        panel?.scrollIntoView?.({ block: 'start' })
        panel?.focus?.({ preventScroll: true })
      } catch {}
    }
    return () => {
      if (state.closed) return
      state.closed = true
      try { cleanup?.() } catch {}
    }
  }

  win.C2Manage = { mount, routes: Object.keys(ROUTES) }
})()
