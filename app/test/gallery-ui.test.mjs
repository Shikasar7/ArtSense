import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  GALLERY_PAGE_SIZE,
  GALLERY_SECTION_LABELS,
  GALLERY_SOURCE_LABELS,
  galleryImageUrl,
  initGallery,
  normalizeGalleryItem,
  normalizeGalleryPage,
} from './fixtures/v21/gallery.js'

const ID_A = 'a'.repeat(64)
const ID_B = 'b'.repeat(64)
const ID_C = 'c'.repeat(64)
const ID_D = 'd'.repeat(64)
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/

class FakeClassList {
  constructor(node) {
    this.node = node
  }
  values() {
    return new Set(String(this.node.className || '').split(/\s+/).filter(Boolean))
  }
  write(values) {
    this.node.className = [...values].join(' ')
  }
  add(...names) {
    const values = this.values()
    for (const name of names) values.add(name)
    this.write(values)
  }
  remove(...names) {
    const values = this.values()
    for (const name of names) values.delete(name)
    this.write(values)
  }
  toggle(name, force) {
    const values = this.values()
    const next = force === undefined ? !values.has(name) : Boolean(force)
    if (next) values.add(name)
    else values.delete(name)
    this.write(values)
    return next
  }
  contains(name) {
    return this.values().has(name)
  }
}

class FakeNode {
  constructor(tag, ownerDocument) {
    this.tagName = String(tag).toUpperCase()
    this.ownerDocument = ownerDocument
    this.children = []
    this.parent = null
    this.dataset = {}
    this.attributes = {}
    this.className = ''
    this.id = ''
    this.textContent = ''
    this.value = ''
    this.disabled = false
    this.hidden = false
    this.title = ''
    this.type = ''
    this.src = ''
    this.alt = ''
    this.loading = ''
    this.decoding = ''
    this.open = false
    this.onclick = null
    this.oninput = null
    this.onerror = null
    this.onclose = null
    this.classList = new FakeClassList(this)
    Object.defineProperty(this, 'innerHTML', {
      configurable: true,
      get() {
        return ''
      },
      set() {
        throw Error('gallery UI must not assign innerHTML')
      },
    })
  }
  append(...items) {
    for (const item of items) {
      if (item === null || item === undefined) continue
      if (typeof item === 'string') {
        this.children.push(item)
        continue
      }
      if (item.parent) item.parent.children = item.parent.children.filter(child => child !== item)
      item.parent = this
      this.children.push(item)
    }
  }
  replaceChildren(...items) {
    this.children = []
    this.append(...items)
  }
  setAttribute(key, value) {
    this.attributes[key] = String(value)
    if (key === 'id') this.id = String(value)
  }
  getAttribute(key) {
    return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null
  }
  removeAttribute(key) {
    delete this.attributes[key]
    if (key === 'src') this.src = ''
  }
  showModal() {
    this.open = true
  }
  close() {
    if (!this.open) return
    this.open = false
    if (typeof this.onclose === 'function') this.onclose()
  }
  click() {
    if (this.disabled) return undefined
    return typeof this.onclick === 'function' ? this.onclick() : undefined
  }
}

function createDom() {
  const doc = {
    elements: new Map(),
    createElement(tag) {
      return new FakeNode(tag, doc)
    },
    getElementById(id) {
      return doc.elements.get(id) || null
    },
  }
  const add = (tag, id, props = {}) => {
    const node = new FakeNode(tag, doc)
    node.id = id
    Object.assign(node, props)
    doc.elements.set(id, node)
    return node
  }
  add('section', 'galleryView', { hidden: true })
  add('button', 'galleryDaily', { className: 'on' })
  add('button', 'galleryExperiment')
  add('span', 'galleryDailyCount')
  add('span', 'galleryExperimentCount')
  add('input', 'gallerySearch')
  add('button', 'galleryScan')
  add('button', 'galleryTasks')
  add('p', 'gallerySummary')
  add('p', 'galleryStatus')
  add('div', 'galleryGrid')
  add('nav', 'galleryPager')
  add('button', 'galleryPrev')
  add('button', 'galleryNext')
  add('span', 'galleryPageInfo')
  add('dialog', 'galleryDetail')
  add('h2', 'galleryDetailSubtitle')
  add('div', 'galleryDetailInfo')
  add('img', 'galleryDetailImage')
  add('button', 'galleryDetailImageButton')
  add('button', 'galleryDetailOriginal')
  add('button', 'galleryDetailJump')
  add('button', 'galleryDetailClose')
  add('dialog', 'viewer')
  add('img', 'large')
  return doc
}

function descendants(root, predicate) {
  const found = []
  const visit = node => {
    if (!node || typeof node === 'string') return
    if (predicate(node)) found.push(node)
    for (const child of node.children) visit(child)
  }
  visit(root)
  return found
}

function byClass(root, className) {
  return descendants(root, node => node.classList?.contains(className))
}

function byTag(root, tagName) {
  const wanted = tagName.toUpperCase()
  return descendants(root, node => node.tagName === wanted)
}

function textOf(node) {
  if (typeof node === 'string') return node
  if (!node) return ''
  return [node.textContent, ...node.children.map(textOf)].filter(Boolean).join(' ')
}

function fixtureItem(overrides = {}) {
  return {
    id: ID_A,
    section: 'daily',
    source: 'studio',
    sources: ['studio'],
    createdAt: 1735689600000,
    jobId: 'job-1',
    imageId: 'image-1',
    feedback: 'adopted',
    meta: {
      prompt: 'film grain portrait',
      negative: 'blurry',
      seed: 42,
      base: 'film.safetensors',
      loras: [{ name: 'grain.safetensors', strength: 0.55 }],
      steps: 28,
      cfg: 6.5,
      sampler: 'euler',
      workflow: 'template-demo',
    },
    ...overrides,
  }
}

function fixturePage(items, extras = {}) {
  return {
    items,
    total: items.length,
    daily: items.filter(item => item.section === 'daily').length,
    experiment: items.filter(item => item.section === 'experiment').length,
    scanning: false,
    error: null,
    ...extras,
  }
}

function flush() {
  return new Promise(resolve => setImmediate(resolve))
}

test('作品标准化只保留白名单字段，剥离路径与控制字符并限制分页条目', () => {
  assert.equal(GALLERY_PAGE_SIZE, 24)
  assert.deepEqual(GALLERY_SECTION_LABELS, { daily: '日常', experiment: '实验' })
  assert.deepEqual(GALLERY_SOURCE_LABELS, {
    comfy: 'Comfy',
    studio: 'Studio',
    experiment: '实验',
    legacy: '旧版资料',
  })
  assert.equal(galleryImageUrl(ID_A), `gallery-image?id=${ID_A}`)
  assert.equal(galleryImageUrl(ID_A.toUpperCase()), '')
  assert.equal(galleryImageUrl(`../${ID_A}`), '')

  const longPrompt = `第一行\u0000\u0007\n第二行 ${'x'.repeat(2100)}`
  const loras = Array.from({ length: 20 }, (_, index) => ({
    name: index === 0 ? '../secret/lora.safetensors' : `C:\\models\\lora-${index}.safetensors`,
    strength: index === 1 ? 'not-a-number' : String(index / 10),
    hidden: 'DROP_ME',
  }))
  const clean = normalizeGalleryItem({
    id: ID_A,
    section: 'daily',
    source: 'studio',
    sources: ['studio', 'comfy', 'studio', 'javascript:alert(1)'],
    createdAt: 123.9,
    jobId: ' job-1\u0007 ',
    imageId: 'image-1',
    feedback: 'ADOPTED',
    secret: 'DROP_SECRET',
    meta: {
      prompt: longPrompt,
      negative: 'bad\u0007words',
      seed: '42',
      steps: '28',
      cfg: '6.5',
      base: 'C:\\models\\SDXL\\film.safetensors',
      sampler: 'D:\\samplers\\euler.safetensors',
      workflow: 'https://example.invalid/workflows/demo.json',
      loras,
      secret: 'DROP_META_SECRET',
    },
  })
  assert.deepEqual(Object.keys(clean).sort(), [
    'createdAt', 'feedback', 'id', 'imageId', 'jobId', 'meta', 'section', 'source', 'sources',
  ])
  assert.deepEqual(clean.sources, ['studio', 'comfy'])
  assert.equal(clean.createdAt, 123)
  assert.equal(clean.jobId, 'job-1')
  assert.equal(clean.feedback, 'ADOPTED')
  assert.equal(clean.meta.prompt.length <= 2000, true)
  assert.equal(CONTROL.test(clean.meta.prompt), false)
  assert.match(clean.meta.prompt, /\n/)
  assert.equal(clean.meta.negative, 'bad words')
  assert.equal(clean.meta.seed, 42)
  const largeSeed = '12345678901234567890123456789012'
  assert.equal(normalizeGalleryItem({
    ...fixtureItem(),
    meta: { seed: largeSeed },
  }).meta.seed, largeSeed)
  assert.equal(normalizeGalleryItem({
    ...fixtureItem(),
    meta: { seed: '1'.repeat(33) },
  }).meta.seed, undefined)
  assert.equal(clean.meta.steps, 28)
  assert.equal(clean.meta.cfg, 6.5)
  assert.equal(clean.meta.base, 'film.safetensors')
  assert.equal(clean.meta.sampler, 'euler.safetensors')
  assert.equal(clean.meta.workflow, 'demo.json')
  assert.equal(clean.meta.loras.length, 16)
  assert.deepEqual(Object.keys(clean.meta.loras[0]), ['name', 'strength'])
  assert.equal(clean.meta.loras[0].name, 'lora.safetensors')
  assert.deepEqual(clean.meta.loras[1], { name: 'lora-1.safetensors' })
  assert.equal('secret' in clean, false)
  assert.equal('secret' in clean.meta, false)

  assert.equal(normalizeGalleryItem({ ...fixtureItem(), id: ID_A.toUpperCase() }), null)
  assert.equal(normalizeGalleryItem({ ...fixtureItem(), id: '../not-a-hash' }), null)
  assert.equal(normalizeGalleryItem({ ...fixtureItem(), section: 'other' }), null)
  const unknownSource = normalizeGalleryItem({ ...fixtureItem(), source: 'remote', sources: ['remote'] })
  assert.equal(unknownSource.source, '')
  assert.deepEqual(unknownSource.sources, [])

  const many = Array.from({ length: 70 }, (_, index) => {
    const hex = index.toString(16).padStart(2, '0').repeat(32)
    return fixtureItem({ id: hex })
  })
  const page = normalizeGalleryPage({
    items: [fixtureItem(), fixtureItem(), ...many, { id: 'bad' }],
    total: -1,
    daily: '9',
    experiment: 7,
    scanning: 1,
    error: 'C:\\private\\gallery.sqlite',
  })
  assert.equal(page.items.length, 60)
  assert.equal(new Set(page.items.map(item => item.id)).size, 60)
  assert.equal(page.total, 60)
  assert.equal(page.daily, 0)
  assert.equal(page.experiment, 7)
  assert.equal(page.scanning, false)
  assert.equal(page.error, '作品库请求失败')
})

test('作品库初始加载、分区切换、搜索防抖、分页、刷新及懒加载缩略图', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const doc = createDom()
  const calls = []
  const dailyItems = [
    fixtureItem(),
    fixtureItem({ id: ID_B, jobId: 'job-2', meta: { prompt: 'second daily work', seed: 7 } }),
  ]
  const experimentItems = [
    fixtureItem({ id: ID_C, section: 'experiment', source: 'experiment', sources: ['experiment'] }),
  ]
  const api = (url, body) => {
    calls.push({ url, body })
    if (url === 'gallery-scan') return { ok: true, scanning: false, error: null }
    const parsed = new URL(url, 'http://local/')
    assert.equal(parsed.pathname, '/gallery')
    const section = parsed.searchParams.get('section')
    const q = parsed.searchParams.get('q')
    const source = section === 'experiment' ? experimentItems : dailyItems
    const items = q ? source.filter(item => textOf({ textContent: item.meta.prompt, children: [] }).includes(q)) : source
    return fixturePage(items, {
      total: q ? items.length : 30,
      daily: 5,
      experiment: 3,
    })
  }
  const gallery = initGallery(api, { document: doc })
  await gallery.open()

  assert.equal(doc.getElementById('galleryView').hidden, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'gallery?section=daily&q=&offset=0&limit=24')
  assert.equal(calls[0].body, undefined)
  assert.equal(doc.getElementById('galleryDailyCount').textContent, '5')
  assert.equal(doc.getElementById('galleryExperimentCount').textContent, '3')
  assert.equal(doc.getElementById('gallerySummary').textContent, '共 30 张 · 日常 5 张 · 实验 3 张')
  assert.equal(doc.getElementById('galleryPageInfo').textContent, '第 1 / 2 页 · 共 30 张')
  assert.equal(doc.getElementById('galleryPrev').disabled, true)
  assert.equal(doc.getElementById('galleryNext').disabled, false)
  assert.equal(byClass(doc.getElementById('galleryGrid'), 'galleryCard').length, 2)

  const thumbs = byClass(doc.getElementById('galleryGrid'), 'galleryThumb')
  assert.equal(thumbs.length, 2)
  const thumbImage = byTag(thumbs[0], 'img')[0]
  assert.equal(thumbImage.src, `gallery-image?id=${ID_A}`)
  assert.equal(thumbImage.loading, 'lazy')
  assert.equal(thumbImage.decoding, 'async')
  assert.equal(doc.getElementById('galleryDetailImage').src, '')

  doc.getElementById('galleryExperiment').onclick()
  await flush()
  assert.equal(calls.at(-1).url, 'gallery?section=experiment&q=&offset=0&limit=24')
  assert.equal(doc.getElementById('galleryExperiment').classList.contains('on'), true)
  assert.equal(doc.getElementById('galleryDaily').classList.contains('on'), false)
  assert.equal(gallery.state().section, 'experiment')

  doc.getElementById('galleryDaily').onclick()
  await flush()
  doc.getElementById('galleryNext').onclick()
  await flush()
  assert.match(calls.at(-1).url, /offset=24/)
  assert.equal(gallery.state().offset, 24)
  assert.equal(doc.getElementById('galleryPrev').disabled, false)
  assert.equal(doc.getElementById('galleryNext').disabled, true)

  const beforeSearch = calls.length
  doc.getElementById('gallerySearch').value = '  film   grain  '
  doc.getElementById('gallerySearch').oninput()
  t.mock.timers.tick(249)
  assert.equal(calls.length, beforeSearch)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(calls.length, beforeSearch + 1)
  assert.match(calls.at(-1).url, /section=daily&q=film\+grain&offset=0&limit=24/)
  assert.equal(gallery.state().q, 'film grain')
  assert.equal(gallery.state().offset, 0)

  const beforeScan = calls.length
  const refreshed = await gallery.refresh()
  assert.equal(refreshed.total, 1)
  assert.equal(calls[beforeScan].url, 'gallery-scan')
  assert.deepEqual(calls[beforeScan].body, {})
  assert.equal(calls[beforeScan + 1].url.includes('gallery?section=daily&q=film+grain&offset=0&limit=24'), true)
  assert.equal(doc.getElementById('galleryStatus').textContent, '作品库已刷新。')
  const beforeClose = calls.length
  doc.getElementById('gallerySearch').value = 'portrait'
  doc.getElementById('gallerySearch').oninput()
  gallery.close()
  t.mock.timers.tick(250)
  await flush()
  assert.equal(calls.length, beforeClose)
  gallery.destroy()
  assert.equal(await gallery.load(), null)
})

test('作品详情安全展示来源反馈参数，查看原图、跳转原任务和旧任务入口可用', async () => {
  const doc = createDom()
  const calls = []
  const opened = []
  const jumped = []
  let taskOpened = 0
  const malicious = '<img src=x onerror=alert(1)> <script>alert(2)</script>'
  const items = [
    fixtureItem({
      meta: {
        prompt: malicious,
        negative: 'blurry',
        seed: 42,
        base: 'film.safetensors',
        loras: [{ name: 'grain.safetensors', strength: 0.55 }],
        steps: 28,
        cfg: 6.5,
        sampler: 'euler',
        workflow: 'template-demo',
      },
    }),
    fixtureItem({ id: ID_B, jobId: '', meta: { prompt: 'no task' } }),
    fixtureItem({ id: ID_C, jobId: 'job-missing', meta: { prompt: 'missing task' } }),
  ]
  const api = url => {
    calls.push(url)
    return fixturePage(items, { total: 3, daily: 3, experiment: 0 })
  }
  const gallery = initGallery(api, {
    document: doc,
    openViewer(src) {
      opened.push(src)
    },
    onOpenTasks() {
      taskOpened += 1
    },
    async onJumpTask(jobId) {
      jumped.push(jobId)
      return jobId === 'job-1'
    },
  })
  await gallery.open()

  const cards = byClass(doc.getElementById('galleryGrid'), 'galleryCard')
  byClass(cards[0], 'galleryThumb')[0].onclick()
  const detail = doc.getElementById('galleryDetail')
  assert.equal(detail.open, true)
  assert.match(doc.getElementById('galleryDetailSubtitle').textContent, /日常/)
  assert.equal(doc.getElementById('galleryDetailImage').src, `gallery-image?id=${ID_A}`)
  assert.equal(doc.getElementById('galleryDetailJump').disabled, false)
  assert.equal(doc.getElementById('galleryDetailOriginal').disabled, false)

  const detailInfo = doc.getElementById('galleryDetailInfo')
  const infoText = textOf(detailInfo)
  for (const expected of ['Studio', '采用', '28', '6.5', 'euler', 'grain.safetensors × 0.55', malicious]) {
    assert.equal(infoText.includes(expected), true, `详情应展示 ${expected}`)
  }
  assert.equal(byTag(detailInfo, 'img').length, 0)
  assert.equal(byTag(detailInfo, 'script').length, 0)
  assert.equal(byTag(detailInfo, 'a').length, 0)
  assert.equal(byClass(detailInfo, 'galleryDetailRow').length >= 5, true)

  doc.getElementById('galleryDetailOriginal').onclick()
  assert.deepEqual(opened, [`gallery-image?id=${ID_A}`])

  doc.getElementById('galleryDetailJump').onclick()
  await flush()
  assert.deepEqual(jumped, ['job-1'])
  assert.equal(detail.open, false)
  assert.equal(doc.getElementById('galleryStatus').textContent, '')

  byClass(cards[1], 'galleryThumb')[0].onclick()
  assert.equal(doc.getElementById('galleryDetailJump').disabled, true)
  assert.equal(byTag(doc.getElementById('galleryDetailInfo'), 'img').length, 0)
  doc.getElementById('galleryDetailClose').onclick()
  assert.equal(detail.open, false)

  byClass(cards[2], 'galleryThumb')[0].onclick()
  doc.getElementById('galleryDetailJump').onclick()
  await flush()
  assert.deepEqual(jumped, ['job-1', 'job-missing'])
  assert.match(doc.getElementById('galleryStatus').textContent, /未找到原任务/)

  doc.getElementById('galleryTasks').onclick()
  assert.equal(taskOpened, 1)
  gallery.destroy()
})

test('旧响应不覆盖新请求，离线或脱敏错误不会泄露路径', async () => {
  const doc = createDom()
  const pending = []
  const api = url => {
    if (url === 'gallery-scan') return { ok: false, scanning: false, error: 'C:\\private\\gallery.sqlite' }
    return new Promise(resolve => pending.push(resolve))
  }
  const gallery = initGallery(api, { document: doc })
  const first = gallery.load()
  const second = gallery.load()
  assert.equal(pending.length, 2)
  pending[1](fixturePage([fixtureItem({ id: ID_B, meta: { prompt: 'new result' } })]))
  await flush()
  pending[0](fixturePage([fixtureItem({ id: ID_A, meta: { prompt: 'old result' } })]))
  await Promise.all([first, second])
  assert.equal(gallery.state().items.length, 1)
  assert.equal(gallery.state().items[0].id, ID_B)
  assert.match(textOf(doc.getElementById('galleryGrid')), /new result/)
  assert.equal(textOf(doc.getElementById('galleryGrid')).includes('old result'), false)

  const failed = await gallery.refresh()
  assert.equal(failed, null)
  assert.equal(doc.getElementById('galleryStatus').textContent, '刷新失败：作品库请求失败')
  assert.equal(textOf(doc.getElementById('galleryView')).includes('gallery.sqlite'), false)
  assert.equal(textOf(doc.getElementById('galleryView')).includes('private'), false)

  const failedDoc = createDom()
  const failing = initGallery(() => {
    throw Error('D:\\secret\\gallery.sqlite')
  }, { document: failedDoc })
  assert.equal(await failing.load(), null)
  assert.equal(failedDoc.getElementById('galleryStatus').textContent, '作品库暂不可用：作品库请求失败')
  assert.equal(textOf(failedDoc.getElementById('galleryView')).includes('secret'), false)
  failing.destroy()

  let reloadFails = false
  const reloadDoc = createDom()
  const reloading = initGallery(url => {
    if (url === 'gallery-scan') return { ok: true, scanning: false, error: null }
    if (reloadFails) throw Error('E:\\private\\gallery.sqlite')
    return fixturePage([fixtureItem()])
  }, { document: reloadDoc })
  await reloading.open()
  reloadFails = true
  assert.equal(await reloading.refresh(), null)
  assert.equal(reloadDoc.getElementById('galleryStatus').textContent, '作品库暂不可用：作品库请求失败')
  reloading.destroy()
  gallery.destroy()
})

test('静态接线：作品库主视图、旧任务入口、相对图片路由和响应式样式均已接入', async () => {
  const [html, app, css, gallery] = await Promise.all([
    './fixtures/v21/index.html',
    './fixtures/v21/app.js',
    './fixtures/v21/style.css',
    './fixtures/v21/gallery.js',
  ].map(file => readFile(new URL(file, import.meta.url), 'utf8')))

  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1])
  assert.equal(new Set(ids).size, ids.length, 'HTML 控件 ID 必须唯一')
  for (const id of [
    'galleryView', 'galleryDaily', 'galleryExperiment', 'galleryDailyCount', 'galleryExperimentCount',
    'gallerySearch', 'galleryScan', 'galleryTasks', 'galleryStatus', 'gallerySummary', 'galleryGrid',
    'galleryPager', 'galleryPrev', 'galleryNext', 'galleryPageInfo', 'galleryDetail',
    'galleryDetailSubtitle', 'galleryDetailImage', 'galleryDetailImageButton', 'galleryDetailOriginal',
    'galleryDetailInfo', 'galleryDetailJump', 'galleryDetailClose',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少 #${id}`)
  }
  assert.match(html, /<section id="galleryView"[^>]*hidden/)
  assert.match(html, /id="gallerySearch"[^>]*maxlength="160"/)
  assert.match(html, /按页加载，点击图片查看详情/)
  assert.equal(html.includes('原图只在查看时读取'), false)
  assert.match(html, /<script type="module" src="app\.js"><\/script>/)

  assert.match(app, /await import\('\.\/gallery\.js'\)/)
  assert.match(app, /return initGallery\(api,\{onOpenTasks:/)
  assert.match(app, /gallery=await initGalleryView\(\)/)
  assert.match(app, /\$\('galleryTasks'\)\.onclick=\(\)=>\{switchTab\(true\)\}/)
  assert.match(app, /onJumpTask:jumpToTask/)
  assert.match(app, /switchView\('gallery'\)/)
  assert.match(app, /switchTab\(true\)/)
  assert.match(app, /\$\('galleryView'\)\.hidden=view!=='gallery'/)
  assert.match(app, /window\.addEventListener\('pagehide',\(\)=>gallery\?\.destroy\(\)\)/)

  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval)\b/.test(gallery), false)
  assert.equal(/https?:\/\//.test(gallery), false)
  assert.match(gallery, /gallery\?/)
  assert.match(gallery, /gallery-image\?id=/)
  assert.match(gallery, /gallery-scan/)
  assert.match(gallery, /\.loading='lazy'/)
  assert.match(gallery, /\.decoding='async'/)
  assert.match(gallery, /\.textContent=/)
  assert.match(gallery, /replaceChildren\(\)/)

  for (const selector of [
    'main.gallery', '#galleryView', '.galleryGrid', '.galleryCard', '.galleryThumb',
    '.galleryPager', '.galleryDetail', ':root[data-theme=dark]', '@media(max-width:740px)',
    '@media(max-width:460px)', '@media(forced-colors:active)',
  ]) {
    assert.equal(css.includes(selector), true, `缺少样式 ${selector}`)
  }
})
