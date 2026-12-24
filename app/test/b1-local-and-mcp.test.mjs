import test from 'node:test'
import assert from 'node:assert/strict'
import { hostGuard } from '../local.js'
import { applyRatioDefaults, ratioToSize, summarizePlan } from '../../server/mcp-server.mjs'

const req = (host, url = '/plugins/dsh-studio/index.html?a=1&b=2') => ({ headers: { host }, url })

test('localhost 访问被 302 跳转到 127.0.0.1 且保留路径与查询串', () => {
  const guard = hostGuard(req('localhost:18944', '/plugins/dsh-studio/index.html?a=1&b=2'), 18944)
  assert.equal(guard.action, 'redirect')
  assert.equal(guard.location, 'http://127.0.0.1:18944/plugins/dsh-studio/index.html?a=1&b=2')
})

test('localhost 不带端口同样跳转，根路径保持为 /', () => {
  const guard = hostGuard(req('localhost', '/'), 18944)
  assert.equal(guard.action, 'redirect')
  assert.equal(guard.location, 'http://127.0.0.1:18944/')
})

test('127.0.0.1:18944 请求直接放行', () => {
  assert.equal(hostGuard(req('127.0.0.1:18944'), 18944).action, 'allow')
})

test('恶意 Host 仍被拒绝，防 DNS Rebinding', () => {
  for (const host of ['evil.example.com', 'evil.example.com:18944', 'localhost.evil.com:18944', '127.0.0.1:19000', '', 'localhost:19000']) {
    assert.equal(hostGuard(req(host), 18944).action, 'deny', `host=${host}`)
  }
  assert.equal(hostGuard({ headers: {}, url: '/' }, 18944).action, 'deny')
})

test('ratio 换算为 8 的倍数宽高并保留比例', () => {
  const expect = {
    '1:1': [1024, 1024],
    '2:3': [832, 1248],
    '3:2': [1248, 832],
    '3:4': [896, 1152],
    '4:3': [1152, 896],
    '9:16': [768, 1344],
    '16:9': [1344, 768],
  }
  for (const [ratio, [width, height]] of Object.entries(expect)) {
    assert.deepEqual(ratioToSize(ratio), { ratio, width, height }, ratio)
    assert.equal(width % 8, 0)
    assert.equal(height % 8, 0)
  }
})

test('ratio 支持全角与斜杠写法，无法识别时返回 null', () => {
  assert.deepEqual(ratioToSize('16：9'), { ratio: '16:9', width: 1344, height: 768 })
  assert.deepEqual(ratioToSize('3/4'), { ratio: '3:4', width: 896, height: 1152 })
  assert.equal(ratioToSize('auto'), null)
  assert.equal(ratioToSize(''), null)
  assert.equal(ratioToSize(undefined), null)
})

test('applyRatioDefaults 仅在未显式传 width/height 时补齐', () => {
  assert.deepEqual(applyRatioDefaults({ prompt: 'x', ratio: '2:3' }), { prompt: 'x', ratio: '2:3', width: 832, height: 1248 })
  assert.deepEqual(applyRatioDefaults({ prompt: 'x', ratio: '2:3', width: 1024 }), { prompt: 'x', ratio: '2:3', width: 1024 })
  assert.deepEqual(applyRatioDefaults({ prompt: 'x', ratio: '2:3', height: 768 }), { prompt: 'x', ratio: '2:3', height: 768 })
  assert.deepEqual(applyRatioDefaults({ prompt: 'x' }), { prompt: 'x' })
  assert.deepEqual(applyRatioDefaults({ prompt: 'x', ratio: 'nope' }), { prompt: 'x', ratio: 'nope' })
})

test('summarizePlan 保留关键规划字段并丢弃大字段', () => {
  const plan = {
    planId: 'p-1',
    id: 'wf-1',
    hash: 'h-1',
    project: 'studio',
    count: 2,
    seed: 7,
    width: 832,
    height: 1248,
    steps: 24,
    family: 'moss',
    modelSelection: { baseId: 'base-1', loras: [] },
    blockers: [],
    args: { prompt: '一只猫', seed: 7, cfg: 3.5, nested: { deep: true } },
    workflow: { huge: 'x'.repeat(5000) },
    slots: Array.from({ length: 50 }, (_, i) => ({ name: 'slot' + i })),
    decisionTrace: { big: 'y'.repeat(2000) },
  }
  const summary = summarizePlan(plan)
  assert.equal(summary.planId, 'p-1')
  assert.equal(summary.family, 'moss')
  assert.deepEqual(summary.modelSelection, { baseId: 'base-1', loras: [] })
  assert.equal(summary.width, 832)
  assert.equal(summary.height, 1248)
  assert.equal(summary.steps, 24)
  assert.equal(summary.prompt, '一只猫')
  assert.deepEqual(summary.blockers, [])
  assert.equal(summary.workflow, undefined)
  assert.equal(summary.slots, undefined)
  assert.equal(summary.decisionTrace, undefined)
  assert.equal(summary.planTrimmed, true)
  assert.ok(JSON.stringify(summary).length < JSON.stringify(plan).length / 4)
})

test('summarizePlan 对空值与非对象输入安全', () => {
  assert.equal(summarizePlan(null), null)
  assert.equal(summarizePlan(undefined), undefined)
  const blocked = summarizePlan({ planId: 'p-2', blockers: [{ code: 'c', field: 'f', message: 'm', extra: 'x'.repeat(500) }] })
  assert.deepEqual(blocked.blockers, [{ code: 'c', field: 'f', message: 'm' }])
})
