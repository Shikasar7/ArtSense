;(() => {
  'use strict'

  const win = window
  const doc = document
  const byId = id => doc.getElementById(id)
  const toast = message => {
    if (typeof win.B?.toast === 'function') win.B.toast(message)
  }
  const callApi = (route, body) => {
    if (typeof win.B?.api !== 'function') throw Error('Studio 接口尚未就绪')
    return win.B.api(route, body)
  }

  const main = byId('c2Create')
  const page = doc.createElement('div')
  page.id = 'c2Page'
  page.hidden = true
  if (main?.after) main.after(page)
  else (doc.querySelector?.('.c-workspace') || doc.body).append(page)

  const NAV_VIEWS = new Set([
    'create', 'gallery', 'pending', 'reference', 'resources', 'models', 'flows', 'admin',
    'material', 'references', 'taste', 'house', 'iterate', 'research', 'discovery', 'settings', 'lab',
  ])
  const MANAGE_VIEWS = new Set([
    'resources', 'models', 'flows', 'admin', 'material', 'references',
    'taste', 'house', 'iterate', 'research', 'discovery', 'settings',
  ])
  const LEGACY_MAP = {
    home: 'create', gallery: 'gallery', pending: 'pending', reference: 'reference', references: 'references',
    resources: 'resources', models: 'models', flows: 'flows', admin: 'admin', material: 'material',
    taste: 'taste', house: 'house', iterate: 'iterate', research: 'research', discovery: 'discovery',
    settings: 'settings', lab: 'lab',
  }

  let current = 'create'
  let dispose = null
  let token = 0
  let ready = false
  let pending = ''
  let catalogToken = 0

  function needsTaskRefresh(key) {
    return key === 'create' || key === 'gallery' || key === 'reference'
  }

  function refreshTasks() {
    if (typeof win.U?.refreshTasks === 'function') return win.U.refreshTasks({ preserveActive: true })
    if (typeof win.U?.refreshState === 'function') return win.U.refreshState({ preserveActive: true })
    return callApi('state', null)
  }

  function normalizeKey(value) {
    const key = String(value || '').trim()
    if (!key) return 'create'
    if (key === 'home') return 'create'
    if (key === 'discover') return 'discovery'
    return NAV_VIEWS.has(key) ? key : 'create'
  }

  function activeNav(key) {
    if (['gallery', 'pending', 'reference'].includes(key)) return 'gallery'
    if (key === 'lab') return 'lab'
    if (['resources', 'models', 'flows', 'admin', 'material', 'references'].includes(key)) return 'resources'
    if (['settings', 'taste', 'house', 'iterate', 'research', 'discovery'].includes(key)) return 'settings'
    return 'create'
  }

  function syncNavigation(key) {
    const active = activeNav(key)
    doc.querySelectorAll('header [data-action]').forEach(button => {
      const action = button.dataset.action
      if (!['gallery', 'resources', 'create', 'lab', 'settings'].includes(action)) return
      const selected = action === active
      button.classList.toggle('is-active', selected)
      if (selected) button.setAttribute('aria-current', 'page')
      else button.removeAttribute('aria-current')
    })
  }

  function errorView(message) {
    const box = doc.createElement('div')
    box.className = 'cb-directory'
    const title = doc.createElement('h2')
    title.textContent = '页面加载失败'
    const detail = doc.createElement('p')
    detail.className = 'cb-error'
    detail.textContent = String(message?.message || message || '请稍后重试')
    const retry = doc.createElement('button')
    retry.type = 'button'
    retry.textContent = '重试'
    retry.onclick = () => win.location?.reload?.()
    box.append(title, detail, retry)
    return box
  }

  async function open(value = 'create', options = {}) {
    const key = normalizeKey(value)
    if (!ready && key !== 'create') {
      pending = key
      return false
    }
    const serial = ++token
    current = key
    try { dispose?.() } catch {}
    dispose = null
    if (typeof page.replaceChildren === 'function') page.replaceChildren()
    else page.textContent = ''
    if (main) main.hidden = key !== 'create'
    page.hidden = key === 'create'
    page.dataset.page = key
    page.scrollTop = 0
    syncNavigation(key)

    if (needsTaskRefresh(key)) {
      try { await refreshTasks() } catch {}
      if (serial !== token) return false
    }

    if (key === 'create') {
      try { win.U?.sync?.() } catch {}
      return true
    }

    const host = doc.createElement('div')
    host.className = 'cb-host'
    page.append(host)
    try {
      let cleanup = null
      if (['gallery', 'pending', 'reference'].includes(key)) {
        if (!win.C2Gallery?.mount) throw Error('作品库尚未加载')
        cleanup = await win.C2Gallery.mount(host, key)
      } else if (key === 'lab') {
        if (!win.C2Lab?.mount) throw Error('AI 实验室尚未加载')
        cleanup = await win.C2Lab.mount(host)
      } else if (MANAGE_VIEWS.has(key)) {
        if (!win.C2Manage?.mount) throw Error('原生管理模块尚未加载，请刷新页面')
        cleanup = await win.C2Manage.mount(host, key, options && typeof options === 'object' ? options : {})
      } else {
        throw Error('暂不支持打开该页面')
      }
      if (serial === token) dispose = typeof cleanup === 'function' ? cleanup : null
      else if (typeof cleanup === 'function') cleanup()
      return true
    } catch (error) {
      if (serial !== token) return false
      if (typeof page.replaceChildren === 'function') page.replaceChildren(errorView(error))
      else page.append(errorView(error))
      return false
    }
  }

  function legacy(key = '') {
    const target = LEGACY_MAP[String(key || '').trim()] || normalizeKey(key)
    return open(target)
  }

  async function reloadCatalog() {
    const serial = ++catalogToken
    const [models, catalog, profiles] = await Promise.all([
      callApi('models', null),
      callApi('catalog', null),
      callApi('c2-profiles', null),
    ])
    if (serial !== catalogToken) {
      return { models: win.S?.models || [], entries: win.S?.entries || [], profiles: win.S?.profiles || [] }
    }
    const nextModels = Array.isArray(models?.models) ? models.models : win.S?.models
    const nextEntries = Array.isArray(catalog?.entries) ? catalog.entries : win.S?.entries
    const nextProfiles = Array.isArray(profiles?.profiles) ? profiles.profiles : win.S?.profiles
    if (win.S) {
      win.S.models = nextModels || win.S.models
      win.S.entries = nextEntries || win.S.entries
      win.S.profiles = nextProfiles || win.S.profiles
    }
    const refreshed = {
      models: Array.isArray(nextModels) ? nextModels : [],
      entries: Array.isArray(nextEntries) ? nextEntries : [],
      profiles: Array.isArray(nextProfiles) ? nextProfiles : [],
    }
    if (typeof win.U?.reloadCatalog === 'function') await win.U.reloadCatalog(refreshed)
    else if (typeof win.U?.refreshCatalog === 'function') await win.U.refreshCatalog()
    try { win.U?.sync?.() } catch {}
    return { models: win.S?.models || [], entries: win.S?.entries || [], profiles: win.S?.profiles || [] }
  }

  function draft() {
    try {
      const raw = win.localStorage?.getItem('studio:shell-draft')
      if (!raw) return
      const value = JSON.parse(raw)
      if (!value?.prompt || Date.now() - Number(value.at || 0) > 300000) return
      const prompt = String(value.prompt).trim().slice(0, 8000)
      if (!prompt) return
      if (win.S?.prompt && win.S.prompt !== prompt && typeof win.confirm === 'function' && !win.confirm('侧栏有一份新草稿。替换当前画面需求？')) return
      if (win.S) {
        win.S.prompt = prompt
        if (win.S.c2) win.S.c2.override = ''
      }
      try { win.U?.auto?.() } catch {}
      try { win.U?.sync?.() } catch {}
      win.localStorage?.removeItem('studio:shell-draft')
    } catch (error) {
      toast(error)
    }
  }

  const svc = byId('serviceTools')

  // 「检查服务」失败时必须显式弹窗（不能只写在 hover title 里）。
  function serviceDialog(title, detail, actions = []) {
    // 挂在 body 上：创作页时 #c2Page 是隐藏的，挂进去会看不见。
    const host = document.body || doc.body
    const previous = doc.querySelector('.cb-service-dialog')
    if (previous) previous.remove()
    const backdrop = doc.createElement('div')
    backdrop.className = 'cb-service-backdrop'
    const box = doc.createElement('section')
    box.className = 'cb-service-dialog'
    box.setAttribute('role', 'dialog')
    box.setAttribute('aria-modal', 'true')
    box.setAttribute('aria-label', title)
    const heading = doc.createElement('h2')
    heading.textContent = title
    const body = doc.createElement('p')
    body.textContent = String(detail || '').slice(0, 600)
    const footer = doc.createElement('div')
    footer.className = 'cb-service-dialog-actions'
    const close = doc.createElement('button')
    close.type = 'button'
    close.textContent = '知道了'
    close.onclick = () => backdrop.remove()
    footer.append(close)
    for (const action of actions) {
      const button = doc.createElement('button')
      button.type = 'button'
      button.className = 'cb-service-primary'
      button.textContent = action.label
      button.onclick = () => { backdrop.remove(); action.run() }
      footer.append(button)
    }
    box.append(heading, body, footer)
    backdrop.append(box)
    backdrop.onclick = event => { if (event.target === backdrop) backdrop.remove() }
    host.append(backdrop)
    try { footer.lastElementChild?.focus?.() } catch {}
  }

  async function checkService() {
    if (!svc) return
    const statusButton = svc.querySelector?.('[data-svc]')
    if (!statusButton) return
    try {
      const reply = await callApi('health', null)
      const canvas = svc.querySelector?.('a')
      if (canvas && typeof reply.baseUrl === 'string' && /^https?:\/\//i.test(reply.baseUrl)) {
        canvas.href = reply.baseUrl.replace(/\/+$/, '') + '/'
      }
      statusButton.textContent = reply.online ? '● 在线' : reply.canStart ? '启动 ComfyUI' : reply.state === 'starting' ? '正在启动…' : '检查服务'
      statusButton.dataset.online = reply.online ? 'yes' : 'no'
      statusButton.title = String(reply.message || 'ComfyUI 服务状态')
      statusButton.onclick = async () => {
        if (reply.online) { await checkService(); return }
        if (!reply.canStart) {
          // 未连接且无法自动启动：明确告知原因与下一步，而不是静默重试。
          serviceDialog(
            'ComfyUI 还没有连接',
            String(reply.message || '工作台没有检测到可用的 ComfyUI 服务。')
              + ' 可以先手动启动 ComfyUI，或在「设置 → 首次启动自检」里按提示处理。',
            [
              {label: '打开首次自检', run: () => void open('settings', {focus: 'onboarding'})},
              {label: '重新检查', run: () => void checkService()},
            ],
          )
          return
        }
        statusButton.disabled = true
        try {
          await callApi('service', { action: 'start' })
          await checkService()
        } catch (error) {
          serviceDialog('启动 ComfyUI 失败', String(error?.message || error || '启动命令没有成功执行。'), [
            {label: '打开首次自检', run: () => void open('settings', {focus: 'onboarding'})},
          ])
        } finally { statusButton.disabled = false }
      }
    } catch (error) {
      statusButton.textContent = '重新连接'
      statusButton.onclick = () => {
        serviceDialog('暂时连不上本机服务', String(error?.message || error || '工作台服务没有响应，请确认它还在运行。'), [
          {label: '重新检查', run: () => void checkService()},
        ])
        void checkService()
      }
    }
  }

  if (svc) {
    if (typeof svc.replaceChildren === 'function') svc.replaceChildren()
    else svc.textContent = ''
    const serviceButton = doc.createElement('button')
    serviceButton.type = 'button'
    serviceButton.dataset.svc = ''
    serviceButton.textContent = '检查服务'
    const canvasLink = doc.createElement('a')
    canvasLink.href = 'http://127.0.0.1:8188/'
    canvasLink.target = '_blank'
    canvasLink.rel = 'noopener noreferrer'
    canvasLink.title = '打开 ComfyUI 原生画布'
    canvasLink.textContent = '画布'
    svc.append(serviceButton, canvasLink)
    void checkService()
    win.setInterval?.(() => { if (!doc.hidden) void checkService() }, 15000)
  }

  win.addEventListener?.('message', event => {
    if (event.origin !== win.location?.origin || event.source !== win.parent) return
    if (event.data?.type !== 'dsh-studio:navigate') return
    const view = normalizeKey(event.data.view)
    if (!NAV_VIEWS.has(view)) return
    if (ready && view === 'create') draft()
    void open(view)
  })

  Object.assign(win.B || (win.B = {}), { open, legacy, reloadCatalog })

  // 首次启动：自检没有全部通过且用户没选「以后不再弹出」时，直接落到设置页的自检面板；
  // 选择跳过后只在本地记住（服务端 onboarding.json 也有记录，换浏览器同样生效）。
  const ONBOARD_SKIP_KEY = 'artsense.onboarding.dismissed'
  async function firstRunCheck() {
    try {
      if (win.localStorage?.getItem(ONBOARD_SKIP_KEY) === '1') return false
      const reply = await callApi('v2-settings', { action: 'onboarding' })
      if (!reply || reply.ok === true) return false
      if (reply.dismissed === true) return false
      return true
    } catch { return false }
  }

  async function boot() {
    try {
      if (typeof win.U?.init !== 'function') throw Error('创作核心尚未加载')
      await win.U.init()
      if (typeof win.C2Shell?.init === 'function') win.C2Shell.init()
      ready = true
      draft()
      if (win.parent !== win) win.parent?.postMessage?.({ type: 'dsh-studio:ready' }, win.location.origin)
      if (pending) {
        const target = pending
        pending = ''
        await open(target)
      } else if (await firstRunCheck()) {
        // 首次自检未通过：直接跳到设置页的自检面板。
        await open('settings', {focus: 'onboarding'})
      }
    } catch (error) {
      ready = false
      page.hidden = false
      if (main) main.hidden = true
      if (typeof page.replaceChildren === 'function') page.replaceChildren(errorView(error))
    }
  }

  void boot()
})()
