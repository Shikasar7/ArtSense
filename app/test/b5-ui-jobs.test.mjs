// B-05 / B-06 / B-01(web) / B-10(web) / 建议 5 / 建议 7 的 UI 行为回归。
//
// 全部走真实实现：app/ui/c2-api.js、c2-shell.js、c2-controls.js、c2-manage.js
// 被载入 node:vm（最小 window/document/localStorage 影子），断言直接打在真实的
// 状态机（jobState/jobFailure/normalizeItem）、真实的渲染函数（renderViewerBody/
// renderThumbRail/renderIteration/renderPlanLabel）和真实的请求体上。
// 没有"抽函数体 + 假依赖 eval"，也没有跟源码做正则比对来代替行为断言。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import {loadUi, textOf, labelTextOf, findAll, uiFile} from './ui-harness.mjs'

const ui = loadUi({controls: true})
const API = ui.U.__test
const SHELL = ui.C2Shell.__test
const CONTROLS = ui.C2Controls.__test

let manageCache = null
function loadManage() {
  if (manageCache) return manageCache
  vm.runInContext(fs.readFileSync(uiFile('c2-manage.js'), 'utf8'), ui.context, {filename: 'c2-manage.js'})
  manageCache = ui.window.C2Manage
  return manageCache
}

/** 把一条 job 变成真实 store 里的当前作品（走真实 itemFromJob + normalizeItem）。 */
function activateJob(job, image) {
  const raw = API.itemFromJob(job, image || null, image ? 0 : -1)
  const item = API.normalizeItem(raw, ui.S)
  ui.S.items = [item]
  ui.S.active = item.id
  ui.S.image = item.src || ''
  return item
}

function setActiveItems(items) {
  ui.S.items = items
  ui.S.active = items.length ? String(items[0].id) : ''
}

/** 把一个 async 事件处理器（button().onclick 包了 Promise.resolve().then）跑到落定。 */
async function flush(turns = 12) {
  for (let index = 0; index < turns; index += 1) await Promise.resolve()
}

// ---------------------------------------------------------------- 1. 失败卡边界

test('排队/运行中任务（无 end 无图）不出失败卡', () => {
  for (const job of [
    {id: 'job-queued', stage: '排队中', prompt: '雪山'},
    {id: 'job-running', stage: '运行中', prompt: '雪山'},
    // 有 error 但还没结束：仍然不算失败（这是 B-05 误判的根因）。
    {id: 'job-retrying', stage: '运行中', error: '本轮未拿到图，正在重试', prompt: '雪山'},
    {id: 'job-nostage'},
  ]) {
    const state = API.jobState(job, null)
    assert.equal(state.status, 'pending', `${job.id} 必须是 pending`)
    assert.equal(state.failure, null, `${job.id} 不能有失败说明`)
    assert.equal(API.jobFailure(job, null), null)
    // 真实渲染：画布上没有任何失败/待核对卡片。
    const item = activateJob(job, null)
    assert.equal(item.failed, false)
    assert.equal(item.failure, null)
    SHELL.renderViewerBody([item], item, 0, null)
    const html = String(ui.element('viewerBody').innerHTML)
    assert.doesNotMatch(html, /data-viewer-failure/, `${job.id} 不能渲染失败卡`)
    assert.doesNotMatch(html, /data-viewer-review/, `${job.id} 不能渲染待核对卡`)
  }
})

test('终态 + 非空 error + 无图 => 失败卡（原因/处理办法/标题 生成失败）', () => {
  const job = {id: 'job-fail', end: Date.now(), error: '无法连接 ComfyUI，服务未就绪', prompt: '雪山'}
  const state = API.jobState(job, null)
  assert.equal(state.status, 'failed')
  assert.equal(state.failure.title, '生成失败')
  assert.match(state.failure.reason, /ComfyUI/)
  assert.match(state.failure.advice, /首次启动自检/)

  const item = activateJob(job, null)
  assert.equal(item.failed, true)
  assert.equal(item.uncertain, false)
  SHELL.renderViewerBody([item], item, 0, null)
  const html = String(ui.element('viewerBody').innerHTML)
  assert.match(html, /data-viewer-failure/)
  assert.match(html, /生成失败/)
  assert.match(html, /原因<\/span>/)
  assert.match(html, /处理办法<\/span>/)
  assert.match(html, /data-action="retry-failed"/)
  // 终态的时间戳形态也要认（studio.js 写成 Date.now()，也可能是字符串）。
  assert.equal(API.jobState({id: 'x', end: '2026-12-24T10:00:00Z', error: '超时'}, null).status, 'failed')
  assert.equal(API.jobState({id: 'x', end: true, error: '超时'}, null).status, 'failed')
  // end 为 0 / "0" / false 视为未结束。
  for (const ended of [0, '0', false, '', null, undefined]) {
    assert.equal(API.jobState({id: 'y', end: ended, error: '超时'}, null).status, 'pending', `end=${String(ended)} 应视为未结束`)
  }
})

test('终态任务已有可用图 => 不出失败卡', () => {
  const job = {id: 'job-done', end: Date.now(), error: '部分图片失败', prompt: '雪山'}
  const image = {image_id: 'img-ok-1'}
  const state = API.jobState(job, image)
  assert.equal(state.status, 'done')
  assert.equal(state.failure, null)
  assert.equal(API.jobFailure(job, image), null)

  const item = activateJob(job, image)
  assert.equal(item.failed, false)
  assert.equal(item.failure, null)
  assert.equal(item.src, 'image?id=img-ok-1')
  SHELL.renderViewerBody([item], item, 0, null)
  const html = String(ui.element('viewerBody').innerHTML)
  assert.doesNotMatch(html, /data-viewer-failure/)
  assert.match(html, /<img class="c-single-image"/)
  // 有图也不占失败卡：版本号照常统计。
  assert.equal(SHELL.versionNumber([item], 0), 1)
})

// ------------------------------------------------------------ 2. 待核对（uncertain）

test('uncertain 任务出「待核对」卡并给核对入口，绝不出现重试卡', () => {
  const job = {id: 'job-uncertain', uncertain: true, error: '任务在等待结果时中断，请勿重复提交', prompt: '雪山'}
  const state = API.jobState(job, null)
  assert.equal(state.status, 'uncertain')
  assert.equal(state.uncertain, true)
  assert.equal(state.failure.title, '待核对')
  assert.equal(state.failure.uncertain, true)
  // 处理办法必须指向"核对"，绝不能让人重跑。
  assert.match(state.failure.advice, /核对/)
  assert.doesNotMatch(state.failure.advice, /重试/)

  // stage === '待核对' 同样算 uncertain。
  const byStage = API.jobState({id: 'job-stage', stage: '待核对'}, null)
  assert.equal(byStage.status, 'uncertain')
  assert.equal(byStage.failure.title, '待核对')
  assert.doesNotMatch(byStage.failure.advice, /重试/)

  const item = activateJob(job, null)
  assert.equal(item.uncertain, true)
  assert.equal(item.failed, false)
  assert.equal(item.failure.title, '待核对')
  SHELL.renderViewerBody([item], item, 0, null)
  const html = String(ui.element('viewerBody').innerHTML)
  assert.match(html, /data-viewer-review/, '待核对必须是独立的核对卡')
  assert.doesNotMatch(html, /data-viewer-failure/, '待核对不能渲染成失败卡')
  assert.match(html, /核对任务/)
  assert.match(html, /data-action="reconcile-job"/)
  assert.doesNotMatch(html, /data-action="retry-failed"/, '待核对卡不能有重试入口')
  assert.doesNotMatch(html, /重试/, '待核对卡的文案不能出现"重试"')
  // 缩略图也标「待核对」，不混进失败。
  assert.match(SHELL.thumbImage(item), /待核对/)
})

test('retryFailed 拒绝 uncertain 条目并引导核对，不提交任何请求', async () => {
  activateJob({id: 'job-uncertain-2', uncertain: true, error: '中断，请勿重复提交', prompt: '雪山'}, null)
  let apiCalls = 0
  ui.installApi(() => { apiCalls += 1; throw Error('不应提交') })
  ui.toasts.length = 0
  const submitted = await SHELL.retryFailed()
  assert.equal(submitted, false, '待核对条目必须拒绝重试')
  assert.equal(apiCalls, 0, '拒绝时不能发起任何接口调用')
  const last = ui.toasts[ui.toasts.length - 1] || ''
  assert.match(last, /核对/)
  assert.match(last, /不要重复提交/)
})

test('待核对卡在真实按钮分发里走 reconcile，不重新提交', async () => {
  const item = activateJob({id: 'job-uncertain-3', uncertain: true, error: '中断', prompt: '雪山'}, null, true)
  item.jobId = 'job-uncertain-3'
  const routes = []
  ui.installApi((route, body) => {
    routes.push({route, body: body ? JSON.parse(JSON.stringify(body)) : body})
    if (route === 'reconcile') return {ok: true, stage: '完成', images: 1}
    if (route === 'state') return {jobs: [{id: 'job-uncertain-3', end: Date.now(), images: [{image_id: 'img-recovered'}]}]}
    throw Error('unexpected route ' + route)
  })
  await SHELL.handleAction('reconcile-job', '')
  await Promise.resolve()
  assert.equal(routes[0].route, 'reconcile', '必须先调用后端 reconcile')
  assert.equal(routes[0].body.id, 'job-uncertain-3')
  assert.equal(routes.some(entry => entry.route === 'plan' || entry.route === 'generate'), false, '核对不能触发重新提交')
})

// ------------------------------------------------------- 3. sync()/normalizeState 往返

test('失败/待核对状态经 sync()/normalizeState() 往返后仍然保留', () => {
  // 失败态
  const failedItem = API.itemFromJob({id: 'job-rt-fail', end: Date.now(), error: '缺少模型 x.safetensors', prompt: '雪山'}, null, -1)
  // 待核对态
  const uncertainItem = API.itemFromJob({id: 'job-rt-uncertain', uncertain: true, error: '中断', prompt: '海边'}, null, -1)
  setActiveItems([API.normalizeItem(failedItem, ui.S), API.normalizeItem(uncertainItem, ui.S)])

  for (let round = 0; round < 3; round += 1) {
    ui.U.sync()
    const items = ui.S.items
    const failed = items.find(entry => entry.id === 'job-rt-fail')
    const uncertain = items.find(entry => entry.id === 'job-rt-uncertain')
    assert.ok(failed && uncertain, `第 ${round + 1} 次往返后条目还在`)
    assert.equal(failed.failed, true, `第 ${round + 1} 次往返后 failed 保留`)
    assert.equal(failed.failure.title, '生成失败')
    assert.match(failed.failure.reason, /缺少模型/)
    assert.equal(uncertain.uncertain, true, `第 ${round + 1} 次往返后 uncertain 保留`)
    assert.equal(uncertain.failure.title, '待核对')
  }

  // 直接跑 normalizeState（retryFailed 第一步）也不能洗掉。
  API.normalizeState()
  const failed = ui.S.items.find(entry => entry.id === 'job-rt-fail')
  assert.equal(failed.failed, true)
  assert.equal(failed.failure.title, '生成失败')

  // 失败卡不能变成"正常记录"去占版本号。
  const items = ui.S.items
  const failedIndex = items.findIndex(entry => entry.id === 'job-rt-fail')
  assert.equal(SHELL.hasRealImage(items[failedIndex]), false)
  assert.equal(SHELL.hasRealImage(items.find(entry => entry.id === 'job-rt-uncertain')), false)
})

test('normalizeItem 透传 failed/failure 并清洗文本', () => {
  const sanitized = API.normalizeItem({
    id: 'item-1',
    original: '雪山',
    failed: true,
    failure: {
      title: '生成失败',
      // 真实 safeError 会隐藏链接/路径/凭据；这里验证规范化后仍然被洗过一次。
      reason: '见 https://example.com/private 或 D:\\Users\\me\\secret 与 token=abcdef1234567890',
      advice: '到设置里检查服务',
    },
  }, ui.S)
  assert.equal(sanitized.failed, true)
  assert.equal(sanitized.failure.title, '生成失败')
  // 控制字符被清掉，文本被裁剪进 300 字符。
  assert.equal(sanitized.failure.reason.length <= 300, true)
  assert.doesNotMatch(sanitized.failure.reason, /[\u0000-\u001f]/)

  // 只有 uncertain 标记的条目：uncertain 透传，failed 不能跟着变 true。
  const uncertainOnly = API.normalizeItem({id: 'item-2', original: '海边', uncertain: true}, ui.S)
  assert.equal(uncertainOnly.uncertain, true)
  assert.equal(uncertainOnly.failed, false)
  assert.equal(uncertainOnly.failure.title, '待核对')

  // 只给 failure.uncertain（后端只写 failure 不写顶层标记）也能识别。
  const failureOnly = API.normalizeItem({
    id: 'item-3',
    original: '海边',
    failure: {title: '待核对', reason: '中断', advice: '先核对', uncertain: true},
  }, ui.S)
  assert.equal(failureOnly.uncertain, true)
  assert.equal(failureOnly.failed, false)

  // 普通条目不受影响。
  const plain = API.normalizeItem({id: 'item-4', original: '雪山', src: 'image?id=x'}, ui.S)
  assert.equal(plain.failed, false)
  assert.equal(plain.uncertain, false)
  assert.equal(plain.failure, null)
})

// -------------------------------------------------------------- 4. retryFailed 语义

test('retryFailed 无条件恢复 original，并清空 parent/revision/localEdit 与遮罩状态', async () => {
  const item = activateJob({id: 'job-retry', end: Date.now(), error: '无法连接 ComfyUI', prompt: '这条记录的原始需求'}, null)
  // 输入框里已经有一份"草稿"，retryFailed 必须覆盖成 original（不是"只在空的时候才填"）。
  ui.S.prompt = '输入框里未提交的草稿'
  ui.S.c2Parent = 'parent-should-be-cleared'
  ui.S.c2Revision = {kind: 'local-edit', mode: 'revise', parentImageId: 'p1', instruction: '改天空'}
  ui.S.c2LocalEdit = {parentImageId: 'p1', instruction: '改天空', family: 'moss', mode: 'manual', mask: {source: 'studio', id: 'abc', polarity: 'white_edit'}}
  SHELL.setLocalEdit({
    open: true,
    family: 'moss',
    mask: {source: 'studio', id: 'abc', polarity: 'white_edit'},
    uploading: true,
    blockers: [{code: 'x', message: '旧的阻断'}],
  })
  assert.equal(item.original, '这条记录的原始需求')

  const realGenerate = ui.window.U.generate
  let handoff = null
  ui.window.U.generate = function patchedGenerate() {
    handoff = {
      prompt: ui.S.prompt,
      hasParent: Object.prototype.hasOwnProperty.call(ui.S, 'c2Parent'),
      parent: ui.S.c2Parent,
      hasRevision: Object.prototype.hasOwnProperty.call(ui.S, 'c2Revision'),
      hasLocalEdit: Object.prototype.hasOwnProperty.call(ui.S, 'c2LocalEdit'),
      local: JSON.parse(JSON.stringify(SHELL.localEditState())),
    }
    return realGenerate.apply(this, arguments)
  }
  ui.installApi(() => { throw Error('stub: 计划被阻止') })
  await SHELL.retryFailed()
  ui.window.U.generate = realGenerate

  assert.ok(handoff, 'retryFailed 必须真的走到 generate')
  assert.equal(handoff.prompt, '这条记录的原始需求', '必须用 original 覆盖草稿，而不是只在输入框为空时才填')
  assert.equal(handoff.hasParent, false, 'c2Parent 必须清除')
  assert.equal(handoff.parent === '' || handoff.parent === undefined, true)
  assert.equal(handoff.hasRevision, false, 'c2Revision 必须清除')
  assert.equal(handoff.hasLocalEdit, false, 'c2LocalEdit 必须清除')
  assert.equal(handoff.local.mask, null, '遮罩必须清除')
  assert.equal(handoff.local.mode, 'online', '遮罩方式回到线上识别')
  assert.equal(handoff.local.family, '', '系列回到「自动」')
  assert.equal(handoff.local.uploading, false, '上传状态必须清掉')
  assert.deepEqual(handoff.local.blockers, [], '旧阻断必须清掉')
})

test('retryFailed 在没有原始需求时拒绝提交并回到需求框', async () => {
  const item = API.normalizeItem({id: 'emptied', original: '', effective: '', failed: true}, ui.S)
  setActiveItems([item])
  let apiCalls = 0
  ui.installApi(() => { apiCalls += 1; throw Error('不应提交') })
  ui.toasts.length = 0
  const result = await SHELL.retryFailed()
  assert.equal(result, false)
  assert.equal(apiCalls, 0)
  assert.match(ui.toasts[ui.toasts.length - 1] || '', /没有留下原始需求/)
})

// ------------------------------------------------- 5. 局部编辑系列：默认自动/四系列

test('局部编辑系列默认「自动」，四个系列可选，且「自动」时请求体不带 family', async () => {
  // 默认状态：family 为空串（= 自动），不是写死的 qwen。
  const defaults = SHELL.localEditState()
  assert.equal(defaults.family, '', '局部编辑系列默认必须是「自动」')

  const parent = API.normalizeItem({
    id: 'img-parent', imageId: 'img-parent', src: 'image?id=img-parent',
    original: '一只猫在窗台', effective: '一只猫在窗台',
    renderRecord: {prompt: '一只猫在窗台', width: 1024, height: 1024},
    config: {width: 1024, height: 1024, prompt: '一只猫在窗台'},
  }, ui.S)
  setActiveItems([parent])
  SHELL.setLocalEdit({open: true, onlineConsent: true, family: '', mask: null, mode: 'online', blockers: []})

  // 真实渲染：面板里必须有「自动」按钮且默认选中，四个系列都必须出现。
  const markup = SHELL.renderLocalEdit(parent)
  assert.match(markup, /data-action="set-local-family" data-value="auto" aria-pressed="true"/, '「自动」默认选中')
  for (const family of ['qwen', 'fibo2', 'moss', 'krea2']) {
    assert.match(markup, new RegExp('data-action="set-local-family" data-value="' + family + '"'), `${family} 必须可选`)
    assert.match(markup, new RegExp('data-value="' + family + '" aria-pressed="false"'), `${family} 默认未选中`)
  }
  // 窗口暴露的系列清单与后端一致（qwen/fibo2/moss/krea2）。
  // 注意：跨 vm 的数组原型不同，必须用 Array.from 转成本 realm 的数组再比。
  assert.deepEqual(Array.from(ui.U.localEditFamilies()).sort(), ['fibo2', 'krea2', 'moss', 'qwen'])

  // 真实分发：点「自动」=> family 清空；点 moss => family 变 moss。
  SHELL.handleAction('set-local-family', 'moss')
  assert.equal(SHELL.localEditState().family, 'moss', '用户可改系列')
  SHELL.handleAction('set-local-family', 'auto')
  assert.equal(SHELL.localEditState().family, '', '「自动」写回空串')
  // 不认识的系列不生效。
  SHELL.handleAction('set-local-family', 'sdxl')
  assert.equal(SHELL.localEditState().family, '')

  // 真的提交一次：断言真实请求体，而不是正则扫源码。
  async function submitBody(family, mode) {
    const mask = mode === 'manual' ? {source: 'studio', id: 'mask-abc', polarity: 'white_edit'} : null
    setActiveItems([API.normalizeItem({
      id: 'img-parent', imageId: 'img-parent', src: 'image?id=img-parent',
      original: '一只猫在窗台', effective: '一只猫在窗台',
      renderRecord: {prompt: '一只猫在窗台', width: 1024, height: 1024},
      config: {width: 1024, height: 1024, prompt: '一只猫在窗台'},
    }, ui.S)])
    SHELL.setLocalEdit({open: true, onlineConsent: true, family, mask, mode: mode || 'online', blockers: []})
    delete ui.S.c2Revision
    delete ui.S.c2LocalEdit
    // 局部改图走真实的「迭代输入」提交路径：没有输入文案时它会直接拒绝，不会发请求。
    SHELL.setState({iterationDraft: '把猫换成一只狗'})
    const bodies = []
    ui.installApi((route, body) => {
      bodies.push({route, body: body ? JSON.parse(JSON.stringify(body)) : body})
      throw Error('stub: 计划被阻止')
    })
    await SHELL.handleAction('iterate', '')
    return bodies
  }

  const autoBodies = await submitBody('')
  assert.equal(autoBodies.length >= 1, true, '必须真的发出 /plan 请求')
  const autoPlan = autoBodies.find(entry => entry.route === 'plan')
  assert.ok(autoPlan, '必须调用 /plan')
  assert.equal(Object.prototype.hasOwnProperty.call(autoPlan.body, 'family'), false, '「自动」时请求体不能带 family')
  assert.equal(autoPlan.body.autoMask, true, '线上识别走 autoMask')
  assert.equal(autoPlan.body.editSource.id, 'img-parent')

  const mossBodies = await submitBody('moss')
  const mossPlan = mossBodies.find(entry => entry.route === 'plan')
  assert.equal(mossPlan.body.family, 'moss', '选定系列后请求体必须带 family')

  const manualBodies = await submitBody('krea2', 'manual')
  const manualPlan = manualBodies.find(entry => entry.route === 'plan')
  assert.equal(manualPlan.body.family, 'krea2')
  assert.equal(manualPlan.body.mask.source, 'studio')
  assert.equal(manualPlan.body.mask.id, 'mask-abc')
  assert.equal(manualPlan.body.autoMask, undefined, '手动手动遮罩不走 autoMask')
})

// -------------------------------------------- 6. 计划标签：后端原值 vs 本机「参考」

test('有后端 /plan 时计划标签逐字展示后端字段', () => {
  const backend = {
    steps: 20,
    accelerated: true,
    acceleration: '原生',
    family: 'krea2',
    workflow: 'studio23-krea2',
    planSignature: 'krea2|studio23-krea2|base||20|accel',
  }
  API.setBackendPlan(Object.assign({key: API.submissionKey()}, backend))
  const plan = ui.U.plan()
  assert.equal(plan.planSource, 'backend')
  assert.equal(plan.planSignature, backend.planSignature)
  // 字段原值透传，本地 c2-policy 的结论不能覆盖它。
  assert.equal(plan.steps, backend.steps)
  assert.equal(plan.accelerated, true)
  assert.equal(plan.acceleration, backend.acceleration)
  assert.equal(plan.family, backend.family)
  assert.equal(plan.workflow, backend.workflow)

  const normalized = CONTROLS.normalizePlan(plan)
  assert.equal(normalized.planSource, 'backend')
  const html = CONTROLS.renderPlanLabel(normalized)
  assert.match(html, /服务端方案/)
  assert.match(html, /data-plan-source="backend"/)
  assert.doesNotMatch(html, /参考/, '后端方案不能再标成"参考"')
  for (const value of ['20 步', '已加速', '原生', 'krea2', 'studio23-krea2', backend.planSignature]) {
    assert.ok(html.includes(value), `计划标签必须逐字展示 ${value}`)
  }
  // 确认区（真实 render()）里也能看到后端原值。
  const full = ui.C2Controls.render()
  assert.match(full, /data-plan-source="backend"/)
  assert.match(full, /krea2\|studio23-krea2\|base\|\|20\|accel/)
})

test('没有后端 /plan 时，本地 c2-policy 只作明确标注的「参考」提示', () => {
  // 换一组参数让缓存的方案失效（workflow 变了 => submissionKey 不同）。
  API.setBackendPlan(null)
  ui.S.workflow = 'local-preset'
  const plan = ui.U.plan()
  assert.equal(plan.planSource, 'local')
  assert.equal(plan.backendPlan, null)
  assert.equal(plan.planSignature, '')

  const normalized = CONTROLS.normalizePlan(plan)
  const html = CONTROLS.renderPlanLabel(normalized)
  assert.match(html, /data-plan-source="local"/)
  assert.match(html, /参考/, '本机结果必须明确标成"参考"')
  assert.match(html, /提交以服务端为准/)
  assert.doesNotMatch(html, /服务端方案/)

  // 技术摘要行同样带「参考」前缀，避免被当成提交方案。
  const summary = CONTROLS.techSummary(normalized, ui.S.c2)
  assert.match(summary, /^参考 · /)
})

// -------------------------------------------------- 7. 建议 5：目录/自检/持久化

test('移除模型目录发送 dir 身份（并带上 index 供后端交叉校验）', async () => {
  const manage = loadManage()
  const dirIdentity = 'C:\\Models\\base-a'
  const dirsReply = {
    ok: true,
    dataDir: {name: 'local-data', source: 'default', ok: true},
    model: {
      base: [{kind: 'base', index: 0, dir: dirIdentity, label: '底模目录 1 · base-a', name: 'base-a', ok: true}],
      lora: [],
    },
    gallery: [{kind: 'gallery', index: 0, dir: 'D:\\ArtSense\\works', label: '作品目录 1 · works', name: 'works', ok: true, source: 'studio', section: 'daily'}],
  }
  const requests = []
  ui.installApi((route, body) => {
    const record = body ? JSON.parse(JSON.stringify(body)) : body
    requests.push({route, body: record})
    if (route === 'v2-settings' && record && record.action === 'get') return {ready: false, standalone: false, routes: {}}
    if (route === 'v2-settings' && record && record.action === 'onboarding-dirs') return dirsReply
    if (route === 'v2-settings' && record && record.action === 'onboarding') return {ok: false, dismissed: false, items: []}
    if (route === 'v2-settings' && record && record.action === 'dir-remove') return dirsReply
    if (route === 'v2-settings' && record && record.action === 'onboarding-dismiss') return {ok: true, dismissed: true}
    return {}
  })
  const host = ui.document.createElement('div')
  await manage.mount(host, 'settings', {})

  const removeButtons = findAll(host, node => String(node.textContent || '').trim() === '移除')
  assert.equal(removeButtons.length, 2, '底模与作品目录各有一个「移除」')
  await removeButtons[0].onclick()
  await Promise.resolve()
  const modelRemove = requests.filter(entry => entry.body && entry.body.action === 'dir-remove')[0]
  assert.ok(modelRemove, '必须真的发出 dir-remove')
  assert.equal(modelRemove.body.kind, 'model-base')
  assert.equal(modelRemove.body.dir, dirIdentity, '必须传目录身份 dir，而不是只传 index')
  assert.equal(modelRemove.body.index, 0, 'index 交给后端做交叉校验')

  await removeButtons[1].onclick()
  await Promise.resolve()
  const galleryRemove = requests.filter(entry => entry.body && entry.body.action === 'dir-remove')[1]
  assert.equal(galleryRemove.body.kind, 'gallery')
  assert.equal(galleryRemove.body.dir, 'D:\\ArtSense\\works')
})

test('自检 nodes 项在 workflowClasses 为空时是明确的非 ok 状态（前端如实呈现）', async () => {
  const manage = loadManage()
  // 后端在类为空时返回 warn/ok:false + 明确文案（service.js 侧已实现）。
  const nodesItem = {
    key: 'nodes', title: '节点', status: 'warn', ok: false,
    summary: '未检测到节点类型：预设工作流没有可核对的节点类',
    detail: '', fix: {label: '重新检测', action: 'recheck', hint: '确认数据目录已导入预置工作流后重新检测'},
  }
  ui.installApi((route, body) => {
    const record = body ? JSON.parse(JSON.stringify(body)) : body
    if (route === 'v2-settings' && record && record.action === 'get') return {ready: false, standalone: false, routes: {}}
    if (route === 'v2-settings' && record && record.action === 'onboarding-dirs') {
      return {ok: true, dataDir: {name: 'local-data', source: 'default', ok: true}, model: {base: [], lora: []}, gallery: []}
    }
    if (route === 'v2-settings' && record && record.action === 'onboarding') {
      return {ok: false, dismissed: false, items: [nodesItem]}
    }
    return {}
  })
  const host = ui.document.createElement('div')
  await manage.mount(host, 'settings', {})
  const text = textOf(host)
  assert.match(text, /未检测到节点类型/, '空节点类型必须有明确文案')
  assert.doesNotMatch(text, /0 个节点类齐全/, '不能把空类型说成"齐全"')
  assert.match(text, /4 项检查全部通过|有需要处理的检查项/, '自检结果区必须渲染')
  assert.match(text, /有需要处理的检查项/, 'nodes 非 ok 时整体不能判通过')
  // 状态徽标如实呈现「待处理」，不是「通过」。
  const badges = findAll(host, node => String(node.className || '').includes('c2m-badge') && String(node.textContent || '').trim() === '待处理')
  assert.equal(badges.length >= 1, true, 'nodes 项徽标必须是「待处理」')
})

test('「不再弹出」勾选后立即持久化，不需要额外点保存', async () => {
  const manage = loadManage()
  const requests = []
  ui.installApi((route, body) => {
    const record = body ? JSON.parse(JSON.stringify(body)) : body
    requests.push({route, body: record})
    if (route === 'v2-settings' && record && record.action === 'get') return {ready: false, standalone: false, routes: {}}
    if (route === 'v2-settings' && record && record.action === 'onboarding-dirs') {
      return {ok: true, dataDir: {name: 'local-data', source: 'default', ok: true}, model: {base: [], lora: []}, gallery: []}
    }
    if (route === 'v2-settings' && record && record.action === 'onboarding') {
      return {ok: false, dismissed: false, items: [{key: 'comfy', title: '连接', status: 'error', ok: false, summary: '未连接'}]}
    }
    if (route === 'v2-settings' && record && record.action === 'onboarding-dismiss') {
      return {ok: true, dismissed: record.dismissed === true}
    }
    return {}
  })
  ui.localStorage.removeItem('artsense.onboarding.dismissed')
  const host = ui.document.createElement('div')
  await manage.mount(host, 'settings', {})
  // 自检面板里的「以后不再自动弹出（仍可从设置重新打开）」勾选框。
  const skip = findAll(host, node => node.tagName === 'INPUT' && node.type === 'checkbox'
    && String(labelTextOf(node)).includes('以后不再自动弹出'))[0]
  assert.ok(skip, '必须有「以后不再自动弹出」勾选框')
  assert.equal(skip.checked, false)

  // 勾选即持久化（change 事件），不需要再点「保存跳过」。
  skip.checked = true
  skip.dispatch('change')
  await flush()
  const dismiss = requests.filter(entry => entry.body && entry.body.action === 'onboarding-dismiss')
  assert.equal(dismiss.length >= 1, true, '勾选后必须立刻发出 onboarding-dismiss')
  assert.equal(dismiss[dismiss.length - 1].body.dismissed, true)
  assert.equal(ui.localStorage.getItem('artsense.onboarding.dismissed'), '1', '同时写入本地标记')

  // 取消勾选也要立即生效。
  skip.checked = false
  skip.dispatch('change')
  await flush()
  const after = requests.filter(entry => entry.body && entry.body.action === 'onboarding-dismiss')
  assert.equal(after[after.length - 1].body.dismissed, false)
  assert.equal(ui.localStorage.getItem('artsense.onboarding.dismissed'), null, '取消后清掉本地标记')
})

test('首次自检跳转会滚到自检面板', async () => {
  const manage = loadManage()
  ui.installApi((route, body) => {
    const record = body ? JSON.parse(JSON.stringify(body)) : body
    if (route === 'v2-settings' && record && record.action === 'get') return {ready: false, standalone: false, routes: {}}
    if (route === 'v2-settings' && record && record.action === 'onboarding-dirs') {
      return {ok: true, dataDir: {name: 'local-data', source: 'default', ok: true}, model: {base: [], lora: []}, gallery: []}
    }
    if (route === 'v2-settings' && record && record.action === 'onboarding') {
      return {ok: false, dismissed: false, items: [{key: 'comfy', title: '连接', status: 'error', ok: false, summary: '未连接'}]}
    }
    return {}
  })
  const host = ui.document.createElement('div')
  await manage.mount(host, 'settings', {focus: 'onboarding'})
  const panels = findAll(host, node => node.dataset && node.dataset.c2mPanel === 'onboarding')
  assert.equal(panels.length, 1, '设置页必须有自检面板')
  assert.equal(panels[0].scrollIntoViewCalls >= 1, true, '跳转必须滚动到自检面板本身')
  assert.equal(panels[0].focusCalls >= 1, true, '跳转后把焦点放到自检面板')

  // 不请求跳转时不主动滚动（避免每次进设置都抖动）。
  const other = ui.document.createElement('div')
  await manage.mount(other, 'settings', {})
  const otherPanels = findAll(other, node => node.dataset && node.dataset.c2mPanel === 'onboarding')
  assert.equal(otherPanels[0].scrollIntoViewCalls, 0)
})
