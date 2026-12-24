import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import {fileURLToPath} from 'node:url'
import {loadUi, textOf, findAll} from './ui-harness.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(APP_ROOT, '..')
const readText = file => fs.readFileSync(file, 'utf8')
const repoFile = (...parts) => path.join(REPO_ROOT, ...parts)
const uiFile = name => path.join(APP_ROOT, 'ui', name)

/**
 * 这些用例不再「抽函数体 + 假依赖 eval」：直接把真实的 app/ui/c2-api.js、
 * c2-shell.js、c2-controls.js 载进 node:vm（最小 window/document/localStorage
 * 影子），调用真实实现（真实 safeError、真实状态机、真实渲染函数）。
 */
const ui = loadUi({controls: true})
const API = ui.U.__test
const SHELL = ui.C2Shell.__test

const shellSource = readText(uiFile('c2-shell.js'))
const controlsSource = readText(uiFile('c2-controls.js'))
const bridgeSource = readText(uiFile('c2-bridge.js'))

/** 把真实的 c2-manage.js 载进同一个 vm 上下文（设置/资源页真实渲染）。 */
let manageCache = null
function loadManage() {
  if (manageCache) return manageCache
  vm.runInContext(readText(uiFile('c2-manage.js')), ui.context, {filename: 'c2-manage.js'})
  manageCache = ui.window.C2Manage
  return manageCache
}

test('失败任务不占版本号：版本号只统计真正出图的记录', () => {
  const versionNumber = SHELL.versionNumber
  const items = [
    {id: 'v3', src: 'image?id=img-3'},
    {id: 'failed-1', failed: true},
    {id: 'v2', src: 'image?id=img-2'},
    {id: 'failed-0', failed: true},
    {id: 'v1', src: 'image?id=img-1'},
  ]
  // 最新一条是 v3（首页），失败项不编号，v2/v1 依次递减。
  assert.equal(versionNumber(items, 0), 3)
  // 失败项本身不占号：它所在位置的计数只等于其后仍有的成品数量。
  assert.equal(versionNumber(items, 1), 2, '失败项不额外占号')
  assert.equal(versionNumber(items, 2), 2)
  assert.equal(versionNumber(items, 4), 1)
  assert.equal(versionNumber(items, -1), 0)
  assert.equal(versionNumber([], 0), 0)
})

test('版本号在全部失败时不会造出 v1', () => {
  const items = [{id: 'a', failed: true}, {id: 'b', failed: true}]
  assert.equal(SHELL.versionNumber(items, 0), 0)
  assert.equal(SHELL.versionNumber(items, 1), 0)
  // 只有失败卡的占位（失败 + 无图 + 无 imageId）同样不编号。
  assert.equal(SHELL.versionNumber([{id: 'x', imageId: ''}, {id: 'y'}], 0), 0)
  // 真实成品：有 src 或 imageId 才算，且失败标记优先。
  assert.equal(SHELL.versionNumber([{id: 'x', imageId: 'img-9'}], 0), 1)
  assert.equal(SHELL.versionNumber([{id: 'x', imageId: 'img-9', failed: true}], 0), 0)
})

test('运行中的无图任务不出失败卡，只有真正的失败才有卡片', () => {
  // 排队 / 运行中（没有 end、没有 error、没有图）：绝不能出失败卡。
  const running = API.itemFromJob({id: 'job-run', stage: '运行中', prompt: '雪山'}, null, -1)
  assert.equal(running.failed, false)
  assert.equal(running.uncertain, false)
  assert.equal(running.failure, null)
  assert.equal(API.jobFailure({id: 'job-run', stage: '运行中', prompt: '雪山'}, null), null)
  // 有 error 但任务还没结束（无 end）也仍是 pending：这是 B-05 的误判来源。
  assert.equal(API.jobFailure({id: 'job-q', stage: '排队中', error: '仍在重试'}, null), null)

  // 终态 + 非空 error + 无图：失败卡。
  const failed = API.itemFromJob({id: 'job-fail', end: Date.now(), error: '无法连接 ComfyUI', prompt: '雪山'}, null, -1)
  assert.equal(failed.failed, true)
  assert.equal(failed.failure.title, '生成失败')
  assert.match(failed.failure.reason, /ComfyUI/)
  assert.match(failed.failure.advice, /首次启动自检/)

  // 终态有 error 但已有可用图：不算失败。
  const done = API.itemFromJob({id: 'job-done', end: Date.now(), error: '部分失败', prompt: '雪山'}, {image_id: 'img-1'}, 0)
  assert.equal(done.failed, false)
  assert.equal(done.failure, null)
  assert.equal(API.jobFailure({id: 'job-done', end: Date.now(), error: '部分失败'}, {image_id: 'img-1'}), null)
})

test('失败卡在真实渲染里写出原因与处理办法，并给出重试入口', () => {
  const item = API.normalizeItem(API.itemFromJob(
    {id: 'job-fail-render', end: Date.now(), error: '无法连接 ComfyUI，服务未就绪', prompt: '雪山'},
    null,
    -1,
  ), ui.S)
  ui.S.items = [item]
  ui.S.active = item.id
  ui.S.image = ''
  SHELL.renderViewerBody([item], item, 0, null)
  const body = ui.element('viewerBody')
  const html = String(body.innerHTML)
  assert.match(html, /data-viewer-failure/, '失败卡必须有 data-viewer-failure 标记')
  assert.match(html, /生成失败/)
  assert.match(html, /原因<\/span>/)
  assert.match(html, /处理办法<\/span>/)
  assert.match(html, /data-action="retry-failed"/)
  assert.match(html, /首次启动自检/, 'ComfyUI 类失败要指向自检面板')
  // 绝不能把失败记录写成"仍在处理/待核对"。
  assert.doesNotMatch(html, /该记录可能仍在处理/)
  assert.doesNotMatch(html, /待核对/)
})

test('失败信息由任务错误生成，并按原因给出对应处理办法', () => {
  // 真实 safeError：空串会返回非空兜底文案，所以判定必须先看终态。
  assert.equal(API.safeError(''), '请求未完成，请稍后重试')
  const jobFailure = API.jobFailure

  const serviceFailure = jobFailure({error: '无法连接 ComfyUI，服务未就绪', end: Date.now()}, null)
  assert.equal(serviceFailure.title, '生成失败')
  assert.match(serviceFailure.reason, /ComfyUI/)
  assert.match(serviceFailure.advice, /首次启动自检/)

  const modelFailure = jobFailure({error: '缺少模型 moss_image_8_steps_lora.safetensors', end: Date.now()}, null)
  assert.match(modelFailure.advice, /重新扫描模型/)

  const promptFailure = jobFailure({error: '提示词内容过长', end: Date.now()}, null)
  assert.match(promptFailure.advice, /调整需求/)

  const timeoutFailure = jobFailure({error: '网络超时', end: Date.now()}, null)
  assert.match(timeoutFailure.advice, /稍等片刻/)

  // 成功任务与"有 error 但已有图"都返回 null，不误报失败。
  assert.equal(jobFailure({error: '', end: Date.now()}, null), null)
  assert.equal(jobFailure({}, null), null)
  assert.equal(jobFailure({error: 'x', end: Date.now()}, {image_id: 'abc'}), null)
  assert.equal(jobFailure(null, null), null)
  // 关键回归：真实 safeError('') 是非空的，但排队/运行中仍然不能出失败卡。
  assert.equal(jobFailure({error: ''}, null), null)
  assert.equal(jobFailure({error: undefined, stage: '排队中'}, null), null)
})

test('缩略图与失败标记接线：失败项显示「生成失败」而不是「图片不可用」', () => {
  const thumbImage = SHELL.thumbImage
  assert.match(thumbImage({src: '', failed: true}), /is-failed/)
  assert.match(thumbImage({src: '', failed: true}), /生成失败/)
  assert.match(thumbImage({src: ''}), /图片不可用/)
  // 待核对单独标记，不混进失败。
  const review = thumbImage({src: '', uncertain: true})
  assert.match(review, /待核对/)
  assert.doesNotMatch(review, /生成失败/)
  // 有图时正常出 img。
  assert.match(thumbImage({src: 'image?id=img-1'}), /<img /)
})

test('空状态引导：未扫模型给入口与预置工作流计数，模型列表给扫描/清筛选', () => {
  assert.match(shellSource, /去资源库扫描模型/)
  assert.match(shellSource, /action === "open-resources"/)
  assert.match(shellSource, /内置 " \+ presetCount \+ " 个预置工作流/)

  assert.match(controlsSource, /data-ct-action="open-resources"/)
  assert.match(controlsSource, /data-ct-action="clear-model-filter"/)
  assert.match(controlsSource, /内置 " \+ presetCount \+ " 个预置工作流/)
  assert.match(controlsSource, /action === "open-resources"/)
  assert.match(controlsSource, /action === "clear-model-filter"/)
  assert.match(controlsSource, /ct-empty-primary/)
})

test('检查服务失败显式弹窗，而不是只在悬停提示里', () => {
  assert.match(bridgeSource, /function serviceDialog\(/)
  assert.match(bridgeSource, /role', 'dialog'/)
  assert.match(bridgeSource, /ComfyUI 还没有连接/)
  assert.match(bridgeSource, /启动 ComfyUI 失败/)
  assert.match(bridgeSource, /暂时连不上本机服务/)
  assert.match(bridgeSource, /打开首次自检/)
  const css = readText(uiFile('c2-bridge.css'))
  assert.match(css, /\.cb-service-dialog/)
  assert.match(css, /\.c-viewer-failure/)
})

test('创作页默认精简：需求 + 画幅 + 生成，其余收进「高级」', () => {
  // 断言真实 render() 的输出：一级只有需求卡与画幅卡，「高级」折叠包住其余卡片。
  const html = ui.C2Controls.render()
  const advancedAt = html.indexOf('data-ct-details="advanced"')
  assert.ok(advancedAt > 0, '必须渲染「高级」折叠区')
  assert.ok(html.indexOf('ct-prompt-card') < advancedAt, '需求卡在「高级」之外')
  assert.ok(html.indexOf('ct-quick-card') < advancedAt, '画幅卡在「高级」之外')
  const advancedBlock = html.slice(advancedAt)
  assert.match(advancedBlock, /ct-advanced-body/)
  for (const card of ['ct-ai-card', 'data-ct-details="strategy"', 'data-ct-details="model"', 'data-ct-details="manual"']) {
    assert.ok(advancedBlock.includes(card), `${card} 应位于「高级」内部渲染`)
    assert.ok(html.indexOf(card) === advancedAt + advancedBlock.indexOf(card), `${card} 不应在「高级」之外再出现`)
  }
})

test('模型卡片展示真实识别架构名，识别不到时说明原因', () => {
  // 真实 renderModel()：有 family 写架构名，unknown/空写「待识别」。
  ui.S.models = [
    {id: 'b1', kind: 'base', name: 'krea2-v1.safetensors', family: 'krea2', available: true},
    {id: 'b2', kind: 'base', name: 'mystery.safetensors', family: 'unknown', available: true},
  ]
  ui.S.profiles = []
  ui.S.base = 'krea2-v1.safetensors'
  ui.S.c2 = Object.assign({}, ui.S.c2, {baseMode: '手动', family: '自动'})
  const html = ui.C2Controls.render()
  assert.match(html, /架构：Krea2/, '识别到架构时必须展示真实架构名')
  assert.match(html, /架构：待识别（扫描模型后自动判断）/, '识别不到时必须说明原因')
})

test('红色「归档移除」收进卡片「更多」菜单', async () => {
  const manage = loadManage()
  const item = {
    id: 'm1', kind: 'lora', name: 'style.safetensors', family: 'krea2',
    fingerprint: 'abcdef0123456789', available: true, managed: true, referencedBy: [], metadata: {},
  }
  ui.installApi((route, body) => {
    if (route === 'v2-admin' && body && body.action === 'state') {
      return {manifest: {summary: {byKind: {base: 1, lora: 1, workflow: 2, skill: 0}, digest: 'ffff'}, items: [item]}, plans: [], removed: [], inboxCount: 0}
    }
    if (route === 'upscale') return {ok: true}
    return {}
  })
  const host = ui.document.createElement('div')
  await manage.mount(host, 'models', {})
  const panels = findAll(host, node => String(node.className || '').includes('c2m-more-panel'))
  const moreButtons = findAll(host, node => String(node.textContent || '').trim() === '更多')
  assert.equal(panels.length >= 1, true, '卡片必须渲染「更多」折叠面板')
  assert.equal(moreButtons.length >= 1, true, '卡片主操作行必须有「更多」按钮')
  // 致命操作默认隐藏，只在「更多」里；展开后才出现「归档移除」。
  assert.equal(panels[0].hidden, true, '「更多」面板默认收起')
  assert.equal(moreButtons[0].getAttribute('aria-expanded'), 'false')
  assert.match(textOf(panels[0]), /归档移除/)
  // button() 把 handler 包进 Promise.resolve().then(...)，所以要等一个微任务。
  await moreButtons[0].onclick()
  await Promise.resolve()
  assert.equal(panels[0].hidden, false, '点「更多」后展开')
  assert.equal(moreButtons[0].getAttribute('aria-expanded'), 'true')
  // 主操作行里不能直接出现「归档移除」。
  const actionsRow = findAll(host, node => String(node.className || '').includes('c2m-card-actions'))[0]
  assert.ok(actionsRow, '卡片必须有主操作行')
  assert.doesNotMatch(textOf(actionsRow), /归档移除/, '红色「归档移除」不能平铺在主操作行')
  assert.match(textOf(actionsRow), /更多/)
  const css = readText(uiFile('c2-manage.css'))
  assert.match(css, /\.c2m-more-panel/)
})

test('界面文案去工程化：开发术语已替换为可读中文', () => {
  const files = ['c2-api.js', 'c2-shell.js', 'c2-controls.js', 'c2-manage.js', 'c2-gallery.js', 'c2-lab.js']
  const jargon = ['骨干', '共用参数策略', '内容指纹', '预检', '受信', '原生 C2', '槽位']
  for (const file of files) {
    const text = readText(uiFile(file))
    for (const word of jargon) {
      assert.ok(!text.includes(word), `${file} 仍包含开发术语「${word}」`)
    }
  }
})

test('版本与文档：发布版本 1.2.0 且 README 覆盖新特性', () => {
  const plugin = JSON.parse(readText(repoFile('plugin.json')))
  assert.equal(plugin.version, '1.2.0')
  const server = readText(repoFile('server', 'mcp-server.mjs'))
  assert.match(server, /version: '1\.2\.0'/)

  const readme = readText(repoFile('README.md'))
  assert.match(readme, /失败任务直接出现在画布上/)
  assert.match(readme, /不占用 v1\/v2\/v3 版本号/)
  assert.match(readme, /统一收进「\*\*高级\*\*」/)
  assert.match(readme, /4x-UltraSharp/)
  assert.match(readme, /ARTSENSE_DATA_DIR/)
  assert.match(readme, /COMFYUI_START_CMD/)
})

test('无隐私残留：界面与 README 不含本机绝对路径或密钥', () => {
  const targets = [
    uiFile('c2-api.js'), uiFile('c2-shell.js'), uiFile('c2-controls.js'),
    uiFile('c2-manage.js'), uiFile('c2-bridge.js'), uiFile('c2-gallery.js'),
    uiFile('c2-lab.js'), uiFile('c2-upscale.js'), uiFile('c2.html'),
    repoFile('README.md'), repoFile('plugin.json'),
  ]
  const allowlist = [
    /D:\\{1,2}ComfyUI\\{1,2}models\\{1,2}checkpoints/, // 输入框占位示例
    /D:\\{1,2}ComfyUI\\{1,2}models\\{1,2}lora/,
    /E:\\{1,2}作品库/,
    /D:\\{1,2}ComfyUI\\{1,2}run\.bat/, // COMFYUI_START_CMD 示例
    /C:\/Windows/,
    /https?:\/\//,
  ]
  for (const file of targets) {
    const lines = readText(file).split(/\r?\n/)
    for (const [index, line] of lines.entries()) {
      if (!/[A-Za-z]:[\\/]/.test(line)) continue
      if (allowlist.some(pattern => pattern.test(line))) continue
      assert.fail(`${path.basename(file)}:${index + 1} 含疑似本机绝对路径：${line.trim().slice(0, 120)}`)
    }
  }
  const secret = /(?:api[_-]?key|token|secret)\s*[:=]\s*['"][A-Za-z0-9_-]{16,}['"]/i
  for (const file of targets) {
    assert.doesNotMatch(readText(file), secret, `${path.basename(file)} 含疑似密钥`)
  }
})
