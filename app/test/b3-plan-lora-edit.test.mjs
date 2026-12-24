import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {
  ACCEL_INTENTS,
  EDIT_FAMILY_PREFERENCE,
  chooseTemplateForAcceleration,
  coldStartLoras,
  crossSceneRecallWeight,
  defaultEditFamily,
  adjustStepsForSpeed,
  normalizeAccelIntent,
  planFingerprint,
  templateAcceleration,
} from '../lib/b3-plan.mjs'
import {chooseFamilyPlan} from '../lib/family-experience.mjs'
import {studio} from '../studio.js'
import {summarizePlan, applyRatioDefaults} from '../../server/mcp-server.mjs'
import {bindSelection} from '../lib/p2-binding.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(APP_ROOT, '..')
const readText = file => fs.readFileSync(file, 'utf8')
const repoFile = (...parts) => path.join(REPO_ROOT, ...parts)
const hash = value => createHash('sha256').update(String(value)).digest('hex')

function syntheticTemplate(id, {baseName, loraNames = [], steps = 4, family}) {
  const workflow = {
    1: {class_type: 'UNETLoader', inputs: {unet_name: baseName}},
    50: {class_type: 'KSampler', inputs: {steps}},
  }
  loraNames.forEach((name, index) => {
    workflow[String(10 + index)] = {class_type: 'LoraLoader', inputs: {lora_name: name}}
  })
  return {
    id,
    hash: 'hash-' + id,
    ready: true,
    parameters: {},
    entry: {workflow, surface: {enabled: true, inputs: [], workflowHash: 'hash-' + id}, meta: {family}},
  }
}

function templateWithAccelerator(present = true) {
  return {
    id: 'studio23-moss',
    hash: 'hash-studio23-moss',
    ready: true,
    parameters: {},
    entry: {
      workflow: {
        1: {class_type: 'UNETLoader', inputs: {unet_name: 'moss_base.safetensors'}},
        2: {class_type: 'LoraLoader', inputs: {lora_name: 'moss/moss_8step_accelerator.safetensors'}},
        3: {class_type: 'KSampler', inputs: {steps: 8}},
      },
      meta: {family: 'moss'},
      surface: {enabled: true, inputs: []},
    },
  }
}

const MOSS_BASE = {id: hash('moss-base'), name: 'moss_base.safetensors', kind: 'base', family: 'moss', available: true}
const MOSS_ACCELERATOR = {
  id: hash('moss-accel'),
  name: 'moss/moss_8step_accelerator.safetensors',
  kind: 'lora',
  family: 'moss',
  available: true,
  tags: ['accelerator'],
}

test('加速意图与速度档位归一化', () => {
  assert.deepEqual(ACCEL_INTENTS, ['auto', 'native', 'accel'])
  assert.equal(normalizeAccelIntent('自动'), 'auto')
  assert.equal(normalizeAccelIntent('原生'), 'native')
  assert.equal(normalizeAccelIntent('加速'), 'accel')
  assert.equal(normalizeAccelIntent('unknown'), 'auto')
  assert.equal(normalizeAccelIntent(undefined), 'auto')
})

test('模板加速判定以本机真实可用加速件为准', () => {
  const visible = templateAcceleration({template: templateWithAccelerator(), models: [MOSS_BASE, MOSS_ACCELERATOR]})
  assert.equal(visible.family, 'moss')
  assert.equal(visible.accelerated, true)
  assert.equal(visible.verified, true)
  assert.equal(visible.steps, 8)

  // 加速件缺失时不能继续宣称 Turbo，步数回退该架构的常规步数。
  const missing = templateAcceleration({template: templateWithAccelerator(), models: [MOSS_BASE]})
  assert.equal(missing.accelerated, false)
  assert.equal(missing.steps, 24)
  assert.match(missing.acceleration, /缺失/)

  // 原生 Turbo 底模同样算加速，但不依赖额外 LoRA。
  const turbo = syntheticTemplate('studio23-krea2', {baseName: 'krea2_turbo_int8.safetensors', steps: 4})
  const turboState = templateAcceleration({template: turbo, models: []})
  assert.equal(turboState.accelerated, true)
  assert.match(turboState.acceleration, /Turbo/)
})

test('按加速意图在同系列模板里取一致的选择', () => {
  const plain = syntheticTemplate('studio23-moss-plain', {baseName: 'moss_base.safetensors', steps: 24})
  const accelerated = templateWithAccelerator()
  const models = [MOSS_BASE, MOSS_ACCELERATOR]
  assert.equal(chooseTemplateForAcceleration({candidates: [plain, accelerated], accel: 'native', models}).id, 'studio23-moss-plain')
  assert.equal(chooseTemplateForAcceleration({candidates: [plain, accelerated], accel: 'accel', models}).id, 'studio23-moss')
  assert.equal(chooseTemplateForAcceleration({candidates: [plain, accelerated], accel: 'auto', models}).id, 'studio23-moss-plain')
  assert.equal(chooseTemplateForAcceleration({candidates: [accelerated], accel: 'accel', models}).id, 'studio23-moss')
})

test('局部改图默认系列：Qwen / FIBO2 优先于 Krea 2', () => {
  assert.deepEqual(EDIT_FAMILY_PREFERENCE, ['qwen', 'fibo2', 'krea2', 'moss'])
  const models = [
    {id: hash('q'), name: 'qwen_image_2.1_int8_convrot.safetensors', kind: 'base', family: 'qwen', available: true},
    {id: hash('k'), name: 'krea2_turbo_int8_convrot.safetensors', kind: 'base', family: 'krea2', available: true},
    {id: hash('f'), name: 'fibo2_edit_turbo_int8_convrot.safetensors', kind: 'base', family: 'fibo2', available: true},
  ]
  const templates = [
    syntheticTemplate('studio23-qwen', {baseName: 'qwen_image_2.1_int8_convrot.safetensors', steps: 20}),
    syntheticTemplate('studio23-krea2', {baseName: 'krea2_turbo_int8_convrot.safetensors', steps: 4}),
    syntheticTemplate('studio23-fibo2', {baseName: 'fibo2_edit_turbo_int8_convrot.safetensors', steps: 4}),
  ]
  assert.equal(defaultEditFamily({templates, models}).family, 'qwen')
  // 本机没有 Qwen 时退到 FIBO2，而不是 Krea 2。
  assert.equal(defaultEditFamily({templates, models: models.filter(model => model.family !== 'qwen')}).family, 'fibo2')
  // Qwen / FIBO2 都不可用时才用 Krea 2。
  assert.equal(defaultEditFamily({
    templates,
    models: models.filter(model => model.family === 'krea2'),
  }).family, 'krea2')
  assert.equal(defaultEditFamily({templates: [], models}).family, '')
})

test('冷启动 LoRA 推荐按文件名 / 触发词匹配，并明确标注未验证', () => {
  const models = [
    MOSS_BASE,
    MOSS_ACCELERATOR,
    {id: hash('grain'), name: 'moss/film_grain_35mm.safetensors', kind: 'lora', family: 'moss', available: true},
    {id: hash('neon'), name: 'moss/neon_city.safetensors', kind: 'lora', family: 'moss', available: true, triggerWords: ['霓虹']},
    {id: hash('off'), name: 'moss/offline_style.safetensors', kind: 'lora', family: 'moss', available: false},
    {id: hash('qwen'), name: 'qwen/film_grain_qwen.safetensors', kind: 'lora', family: 'qwen', available: true},
  ]
  const byName = coldStartLoras({models, family: 'moss', prompt: 'film grain 胶片质感的猫'})
  assert.equal(byName.length, 1)
  assert.equal(byName[0].name, 'moss/film_grain_35mm.safetensors')
  assert.equal(byName[0].verified, false)
  assert.equal(byName[0].unverified, true)
  assert.match(byName[0].reason, /未验证/)

  const byTrigger = coldStartLoras({models, family: 'moss', prompt: '霓虹灯下的街道'})
  assert.equal(byTrigger.length, 1)
  assert.deepEqual(byTrigger[0].evidence, ['触发词'])

  // 加速件、缺失文件、跨系列都不进冷启动推荐，空提示词直接返回空。
  assert.deepEqual(coldStartLoras({models, family: 'moss', prompt: 'accelerator 8step'}), [])
  assert.deepEqual(coldStartLoras({models, family: 'moss', prompt: '   '}), [])
})

test('同画风跨场景召回放宽，无画风交集仍严格', () => {
  const sameStyle = crossSceneRecallWeight({prompt: '赛博朋克霓虹街道的猫', sourcePrompt: '赛博朋克霓虹人像'})
  assert.ok(sameStyle >= 0.45, String(sameStyle))
  assert.equal(crossSceneRecallWeight({prompt: '一只白猫', sourcePrompt: '复古胶片婚礼现场'}), 0)
  assert.equal(crossSceneRecallWeight({prompt: '同一句提示词', sourcePrompt: '同一句提示词'}), 1)
  assert.equal(crossSceneRecallWeight({prompt: '', sourcePrompt: 'x'}), 0)
})

test('规划指纹稳定且随步数/加速变化', () => {
  const base = {family: 'moss', workflow: 'studio23-moss', baseId: 'b', loras: [{id: 'l', strength: 0.8}], steps: 8, accelerated: true}
  assert.equal(planFingerprint(base), planFingerprint({...base}))
  assert.notEqual(planFingerprint(base), planFingerprint({...base, steps: 24}))
  assert.notEqual(planFingerprint(base), planFingerprint({...base, accelerated: false}))
})

test('采样档位不会把加速模板推到普通步数', () => {
  // 加速模板保留真实 4/8 步；普通模板才按快速预览 / 精细调整。
  assert.equal(adjustStepsForSpeed({steps: 8, speed: 'preview', accelerated: true}), 8)
  assert.equal(adjustStepsForSpeed({steps: 4, speed: 'fine', accelerated: true}), 4)
  assert.equal(adjustStepsForSpeed({steps: 30, speed: 'preview', accelerated: false}), 12)
  assert.equal(adjustStepsForSpeed({steps: 24, speed: 'fine', accelerated: false}), 32)
  assert.equal(adjustStepsForSpeed({steps: 20, speed: 'standard', accelerated: false}), 20)
  assert.equal(adjustStepsForSpeed({steps: null, speed: 'preview'}), null)
})

test('chooseFamilyPlan 按加速意图收窄候选，并给冷启动标注未验证', () => {
  const models = [MOSS_BASE, MOSS_ACCELERATOR]
  const accelerated = templateWithAccelerator()
  const plain = syntheticTemplate('studio23-moss-plain', {baseName: 'moss_base.safetensors', steps: 24})
  const native = chooseFamilyPlan({templates: [accelerated, plain], models, input: {family: 'moss'}, accel: 'native', prompt: '电影感人像'})
  assert.equal(native.workflow, 'studio23-moss-plain')
  assert.equal(native.accelerated, false)

  const accel = chooseFamilyPlan({templates: [accelerated, plain], models, input: {family: 'moss'}, accel: 'accel', prompt: '电影感人像'})
  assert.equal(accel.workflow, 'studio23-moss')
  assert.equal(accel.accelerated, true)

  const cold = chooseFamilyPlan({
    templates: [accelerated],
    models: [...models, {id: hash('grain'), name: 'moss/film_grain_35mm.safetensors', kind: 'lora', family: 'moss', available: true}],
    input: {family: 'moss'},
    prompt: 'film grain 胶片质感',
  })
  assert.equal(cold.unverified, true)
  assert.ok(cold.reasons.some(reason => /未验证/.test(reason)))
})

function presetModelSet() {
  const models = []
  for (const [file, family] of [
    ['studio23-krea2', 'krea2'],
    ['studio23-moss', 'moss'],
    ['studio23-qwen', 'qwen'],
    ['studio23-fibo2', 'fibo2'],
  ]) {
    const parsed = JSON.parse(readText(repoFile('presets', 'workflows', `${file}.json`)))
    const graph = parsed.workflow ?? parsed
    const seen = new Set()
    for (const node of Object.values(graph)) {
      if (!node?.inputs) continue
      for (const key of ['unet_name', 'clip_name', 'vae_name', 'lora_name']) {
        const name = node.inputs[key]
        if (typeof name !== 'string' || !name || seen.has(name)) continue
        seen.add(name)
        models.push({id: hash(name), name, kind: key === 'lora_name' ? 'lora' : 'base', family, available: true})
      }
    }
  }
  return models
}

function presetStudio() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b3-'))
  fs.mkdirSync(path.join(root, 'workflows'), {recursive: true})
  for (const file of fs.readdirSync(repoFile('presets', 'workflows'))) {
    const source = repoFile('presets', 'workflows', file)
    if (fs.statSync(source).isFile()) fs.copyFileSync(source, path.join(root, 'workflows', file))
  }
  const models = presetModelSet()
  const service = {
    list: () => models,
    scan: async () => ({models, warnings: []}),
    // 与真实模型服务一致的最小绑定实现：锁定选择必须原样写回图。
    choose({graph, selection}) {
      if (!selection) return {graph, selection: null, changes: [], reasons: ['未锁定模型选择']}
      const bound = bindSelection({graph, models, selection})
      return {graph: bound.graph, selection, changes: bound.changes, reasons: ['按锁定选择绑定']}
    },
    close() {},
  }
  const app = studio({root, models: service, client: null, gallery: false, service: null})
  return {app, root}
}

test('网页 preview 与 MCP plan 得到同一份规划（系列/工作流/步数/指纹）', () => {
  const {app, root} = presetStudio()
  try {
    // 两条入口都是 prepare：网页提交显式尺寸，MCP 用 ratio 补齐到同一尺寸。
    // 不把内部 id/hash 塞回请求（那是"测试传入内部答案"），签名只能由请求本身决定。
    const request = {prompt: '一只猫在窗台上，电影感', project: 'studio', count: 1}
    const webPlan = app.prepare({...request, width: 1024, height: 1024, session: 'web'})
    const mcpPlan = app.prepare({
      ...applyRatioDefaults({...request, ratio: '1:1'}),
      session: 'mcp', sessionId: 'mcp',
    })
    assert.equal(mcpPlan.family, webPlan.family)
    assert.equal(mcpPlan.steps, webPlan.steps)
    assert.equal(mcpPlan.workflow, webPlan.workflow)
    assert.equal(mcpPlan.planSignature, webPlan.planSignature, '同参请求必须同一执行签名')
    assert.equal(typeof webPlan.accelerated, 'boolean')

    // 同一加速意图在两个入口给出同样的工作流、步数与签名。
    const nativeWeb = app.prepare({...request, width: 1024, height: 1024, accel: 'native', session: 'web'})
    const nativeMcp = app.prepare({
      ...applyRatioDefaults({...request, ratio: '1:1'}),
      accel: 'native', session: 'mcp', sessionId: 'mcp',
    })
    assert.equal(nativeMcp.planSignature, nativeWeb.planSignature)
    assert.equal(nativeMcp.family, nativeWeb.family)
    assert.equal(nativeMcp.steps, nativeWeb.steps)

    // preflight 的职责是复核已存方案：用 planId 重新解析，签名必须不变。
    const stored = app.preflight({planId: webPlan.planId, project: 'studio', session: 'web'})
    assert.equal(stored.planSignature, webPlan.planSignature)
  } finally {
    app.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('MCP schema 与 summary 保留统一规划字段，局部改图开放系列选择', () => {
  const source = readText(repoFile('server', 'mcp-server.mjs'))
  assert.match(source, /import \{ normalizeAccelIntent \} from '\.\.\/app\/lib\/b3-plan\.mjs'/)
  assert.match(source, /name: 'studio_plan'/)
  assert.match(source, /enum: \['auto', 'native', 'accel'\]/)
  assert.match(source, /planBody\.family = String\(args\.family\)\.trim\(\)/)

  const summary = summarizePlan({
    planId: 'p1',
    family: 'moss',
    steps: 8,
    accelerated: true,
    acceleration: '模板固定加速件 1 个且本机可用',
    planSignature: 'moss|studio23-moss|base||8|accel',
    unverified: true,
    coldStart: [{id: 'x', verified: false}],
    workflow: {huge: 'x'.repeat(4000)},
    slots: Array.from({length: 40}, (_, index) => ({name: 'slot' + index})),
  })
  assert.equal(summary.planSignature, 'moss|studio23-moss|base||8|accel')
  assert.equal(summary.steps, 8)
  assert.equal(summary.accelerated, true)
  assert.equal(summary.unverified, true)
  assert.equal(Array.isArray(summary.coldStart), true)
  assert.equal(summary.workflow, undefined)
  assert.equal(summary.slots, undefined)
})

test('studio 接线：共享规划模块驱动默认编辑系列与计划标签', () => {
  const source = readText(path.join(APP_ROOT, 'studio.js'))
  assert.match(source, /from '\.\/lib\/b3-plan\.mjs'/)
  assert.match(source, /defaultEditFamily\(\{templates:workflowEntries\(\),models:modelList\(\)\}\)/)
  assert.match(source, /planSignature:planFingerprint\(/)
  // 冷启动不再由 studio 另算一份，而是消费 family-experience 的 familyPlan.coldStart。
  assert.match(source, /familyPlan\?\.coldStart/)
  assert.match(source, /accelerated,acceleration:accelerationText/)

  const experience = readText(path.join(APP_ROOT, 'lib', 'family-experience.mjs'))
  // 冷启动只有 family-experience 一条路径（会排除被点踩底模与反例 LoRA），
  // studio 只消费它的 familyPlan.coldStart，不再自己再算一份。
  assert.match(experience, /coldStartLoras\(\{models: profiles/)
  assert.match(source, /familyPlan\?\.coldStart/)
  assert.match(experience, /crossSceneRecallWeight/)
  assert.match(experience, /templateAcceleration/)
})
