// 测试专用：把 app/ui 下真实的 c2-api.js / c2-shell.js / c2-controls.js 载入
// node:vm，配一个最小 window/document/localStorage/fetch 影子环境，让测试直接
// 调用真实实现（真实 safeError、真实状态机、真实渲染函数），而不是抽函数体再用
// 假依赖 eval。
//
// 这不是测试文件（不以 .test.mjs 结尾），不会被 `node --test test/*.test.mjs` 收集。
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import {fileURLToPath} from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const APP_ROOT = path.resolve(HERE, '..')
export const uiFile = name => path.join(APP_ROOT, 'ui', name)

const VOID_PROPS = new Set(['style', 'dataset', 'children', 'innerHTML', 'textContent', 'hidden', 'open', 'value'])

/** 极简 DOM 节点：够 c2-api / c2-shell / c2-controls / c2-manage 真实渲染用。 */
export function makeNode(tagName = 'div') {
  const node = {
    tagName: String(tagName || 'div').toUpperCase(),
    nodeName: String(tagName || 'div').toUpperCase(),
    id: '',
    className: '',
    rel: '',
    href: '',
    src: '',
    alt: '',
    title: '',
    type: '',
    role: '',
    checked: false,
    disabled: false,
    isConnected: true,
    style: {},
    dataset: {},
    children: [],
    childElementCount: 0,
    innerHTML: '',
    textContent: '',
    hidden: false,
    open: false,
    value: '',
    scrollTop: 0,
    scrollLeft: 0,
    scrollWidth: 0,
    clientWidth: 0,
    scrollIntoViewCalls: 0,
    focusCalls: 0,
    classList: {
      _set: new Set(),
      add(...names) { names.forEach(n => this._set.add(String(n))) },
      remove(...names) { names.forEach(n => this._set.delete(String(n))) },
      toggle(name, force) {
        const on = force === undefined ? !this._set.has(String(name)) : Boolean(force)
        if (on) this._set.add(String(name))
        else this._set.delete(String(name))
        return on
      },
      contains(name) { return this._set.has(String(name)) }
    },
    attributes: {},
    handlers: {},
    listeners: {},
    setAttribute(name, value) { this.attributes[String(name)] = String(value); if (name === 'id') this.id = String(value) },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, String(name)) ? this.attributes[String(name)] : null },
    removeAttribute(name) { delete this.attributes[String(name)] },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, String(name)) },
    addEventListener(type, fn) {
      const key = String(type)
      ;(this.handlers[key] = this.handlers[key] || []).push(fn)
      this.listeners[key] = this.handlers[key]
    },
    removeEventListener(type, fn) {
      const list = this.handlers[String(type)] || []
      const index = list.indexOf(fn)
      if (index >= 0) list.splice(index, 1)
    },
    dispatch(type, event) {
      const list = (this.handlers[String(type)] || []).slice()
      for (const fn of list) fn.call(this, Object.assign({type: String(type), target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}}, event || {}))
      return list.length
    },
    appendChild(child) {
      if (child && typeof child === 'object') child.parent = this
      this.children.push(child)
      this.childElementCount = this.children.length
      return child
    },
    append(...items) {
      for (const item of items) {
        if (item === null || item === undefined) continue
        if (item && typeof item === 'object') item.parent = this
        this.children.push(item)
      }
      this.childElementCount = this.children.length
    },
    prepend(...items) {
      for (const item of items) if (item && typeof item === 'object') item.parent = this
      this.children.unshift(...items)
      this.childElementCount = this.children.length
    },
    remove() { this.isConnected = false },
    replaceChildren(...items) {
      this.children = items.filter(item => item !== null && item !== undefined)
      for (const item of this.children) if (item && typeof item === 'object') item.parent = this
      this.childElementCount = this.children.length
    },
    replaceWith(replacement) { this.replacement = replacement; this.isConnected = false },
    scrollIntoView() { this.scrollIntoViewCalls += 1 },
    scrollBy() {},
    focus() { this.focusCalls += 1 },
    blur() {},
    click() { this.dispatch('click') },
    contains(candidate) {
      if (candidate === this) return true
      return this.children.some(child => child && typeof child.contains === 'function' && child.contains(candidate))
    },
    closest() { return null },
    matches() { return false },
    querySelector(selector) { return descendants(this).find(node => matches(node, selector)) || null },
    querySelectorAll(selector) { return descendants(this).filter(node => matches(node, selector)) },
    cloneNode() { return makeNode(tagName) },
    setSelectionRange() {}
  }
  for (const prop of VOID_PROPS) void prop
  return node
}

function descendants(node, out = []) {
  for (const child of node.children || []) {
    if (!child || typeof child !== 'object') continue
    out.push(child)
    descendants(child, out)
  }
  return out
}

/** 只支持测试里实际用到的选择器形态：#id、tag、.class、[attr="value"]、[attr]。 */
function matches(node, selector) {
  const text = String(selector || '').trim()
  if (!text) return false
  const attribute = /^\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]$/.exec(text)
  if (attribute) {
    const name = attribute[1]
    const wanted = attribute[2] !== undefined ? attribute[2] : attribute[3] !== undefined ? attribute[3] : attribute[4]
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      const actual = node.dataset ? node.dataset[key] : undefined
      if (wanted === undefined) return actual !== undefined
      return String(actual) === String(wanted)
    }
    const actual = node.getAttribute ? node.getAttribute(name) : undefined
    if (wanted === undefined) return actual !== null && actual !== undefined
    return String(actual) === String(wanted)
  }
  if (text.startsWith('#')) return node.id === text.slice(1)
  if (text.startsWith('.')) return Boolean(node.classList && node.classList.contains(text.slice(1)))
  return node.nodeName === text.toUpperCase()
}

export function textOf(node) {
  if (!node) return ''
  const own = String(node.textContent || '')
  const nested = (node.children || []).map(child => textOf(child)).join('')
  return own + nested
}

/** 节点的可见文案，含 label 里的兄弟文本（勾选框这类控件用）。 */
export function labelTextOf(node) {
  if (!node) return ''
  return textOf(node.parent || node)
}

export function findAll(node, predicate) {
  return [node, ...descendants(node)].filter(item => item && typeof item === 'object' && predicate(item))
}

/**
 * 载入真实 UI 代码。
 * @param {{policy?: boolean, shell?: boolean, controls?: boolean}} options
 */
export function loadUi(options = {}) {
  const document = {
    body: makeNode('body'),
    head: makeNode('head'),
    documentElement: makeNode('html'),
    activeElement: null,
    getElementById(id) { return registry.get(String(id)) || null },
    querySelector() { return null },
    querySelectorAll() { return [] },
    createElement(tag) { return makeNode(tag) },
    createTextNode(value) { const node = makeNode('#text'); node.textContent = String(value); return node },
    createEvent() { return {initEvent() {}} },
    addEventListener() {},
    removeEventListener() {}
  }
  const registry = new Map()
  const ensure = id => {
    if (!registry.has(id)) registry.set(id, makeNode('div'))
    return registry.get(id)
  }
  for (const id of [
    'viewerBody', 'stageToolbar', 'viewerFoot', 'thumbRail', 'railPrev', 'railNext', 'historyHint',
    'liveRegion', 'iterationPanel', 'thread', 'leftScroll', 'prompt', 'studio-c', 'aiStateBadge',
    'generateBtn', 'generateProgress', 'progressText', 'progressTrack', 'progressFill', 'generateSubline',
    'alternativesBtn', 'localMaskFile',
  ]) ensure(id)

  const storage = new Map()
  const toasts = []
  const timers = []
  const localStorage = {
    getItem: key => (storage.has(String(key)) ? storage.get(String(key)) : null),
    setItem: (key, value) => { storage.set(String(key), String(value)) },
    removeItem: key => { storage.delete(String(key)) },
    clear: () => storage.clear()
  }
  const win = {
    document,
    localStorage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true },
    setTimeout(fn) { if (typeof fn === 'function') timers.push(fn); return timers.length },
    clearTimeout() {},
    setInterval() { return 0 },
    clearInterval() {},
    requestAnimationFrame(fn) { if (typeof fn === 'function') timers.push(fn); return timers.length },
    cancelAnimationFrame() {},
    location: {href: 'http://127.0.0.1:18944/', origin: 'http://127.0.0.1:18944'},
    crypto: {randomUUID: () => 'uuid-test'},
    URL,
    confirm: () => true,
    getComputedStyle: () => ({getPropertyValue: () => ''})
  }
  win.window = win
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]))
  win.B = {
    esc,
    image: value => (typeof value === 'string' && value.trim() ? value.trim() : ''),
    toast: message => { toasts.push(String(message)) },
  }

  const sandbox = {
    window: win,
    document,
    localStorage,
    console,
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    setInterval: win.setInterval,
    clearInterval: win.clearInterval,
    requestAnimationFrame: win.requestAnimationFrame,
    URL,
    Event: class Event { constructor(type) { this.type = type } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init && init.detail } },
    JSON, Math, Date, Number, String, Object, Array, Boolean, Set, Map, Error, RegExp, Promise, Symbol,
    isNaN, parseInt, parseFloat, structuredClone: value => (value === undefined ? value : JSON.parse(JSON.stringify(value))),
  }
  sandbox.globalThis = sandbox
  const context = vm.createContext(sandbox)
  const run = (file, name) => vm.runInContext(fs.readFileSync(file, 'utf8'), context, {filename: name})

  if (options.policy !== false) run(uiFile('c2-policy.js'), 'c2-policy.js')
  run(uiFile('c2-api.js'), 'c2-api.js')
  win.S = win.U.__test.state()
  if (options.shell !== false) run(uiFile('c2-shell.js'), 'c2-shell.js')
  if (options.controls) run(uiFile('c2-controls.js'), 'c2-controls.js')

  return {
    window: win,
    document,
    context,
    S: win.S,
    U: win.U,
    C2Shell: win.C2Shell,
    C2Controls: win.C2Controls,
    localStorage,
    toasts,
    element: ensure,
    flushTimers() {
      const list = timers.splice(0, timers.length)
      for (const fn of list) {
        try { fn() } catch {}
      }
    },
    /** 板块级 api 桩：记录每次请求体，按 route 返回预设回复。 */
    installApi(handler) {
      const requests = []
      win.B.api = (route, body) => {
        const record = {route, body}
        requests.push(record)
        try {
          return Promise.resolve(handler(route, body, record))
        } catch (error) {
          return Promise.reject(error)
        }
      }
      return requests
    },
  }
}
