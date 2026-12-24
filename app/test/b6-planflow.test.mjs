// B-11(negative) / B-07 Bug 2(手动 loras) 的真实入口回归。
//
// 这两个 bug 的共同特征是「规划阶段看着有、提交阶段静默消失」：
//  - 网页（c2-api.js）和 MCP（mcp-server.mjs）提交生成时都只发 {session, planId}，
//    所以负面提示词与手动 LoRA 必须存进计划、并在 planId 模式下从计划恢复；
//  - 断言不能只看 prepare 的返回对象，必须走到真实 start()，检查真正交给
//    ComfyUI 的那张图（mock client 的 queuePrompt 收到的 workflow）。
//
// 本用例复用 b5-plan-lora 的挂载方式（真实 studio + 预置文件副本 + 假模型服务），
// 但自建模型集，不依赖任何其它测试文件里的 presetModels()。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {studio} from '../studio.js'
import {bindSelection} from '../lib/p2-binding.mjs'
import {applyVariables} from '../engine/workflow.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(HERE, '..')
const PRESETS = path.resolve(APP_ROOT, '..', 'presets', 'workflows')
const readText = file => fs.readFileSync(file, 'utf8')
const hash = value => createHash('sha256').update(String(value)).digest('hex')

// Krea2 模板自带的加速件（受保护，永远不能被手动行顶掉）。
const ACCELERATOR = 'krea2/krea2_turbo_4step_rank_64_lora_comfyui.safetensors'
// 手动新增的普通 LoRA：既写进模型服务档案，也用来断言提交图与签名。
const MANUAL_LORA = 'krea2/brand_new_style.safetensors'
const MANUAL_STRENGTH = 0.77

// ---------------------------------------------------------------------------
// 模型集：只从预置 JSON 的加载器字段推导 (系列, 文件名)，按该组合去重。
// 不需要真实扫描，也不会给同一文件名伪造多份互斥档案。
// ---------------------------------------------------------------------------
function buildModels() {
  const models = []
  const seen = new Set()
  for (const file of fs.readdirSync(PRESETS)) {
    if (!file.endsWith('.json') || /schema|meta/.test(file)) continue
    const parsed = JSON.parse(readText(path.join(PRESETS, file)))
    const graph = parsed.workflow ?? parsed
    const id = file.replace(/\.json$/, '')
    const family = /^studio23-(krea2|moss|qwen|fibo2)/.exec(id)?.[1]
    if (!family) continue
    for (const node of Object.values(graph)) {
      if (!node?.inputs) continue
      for (const key of ['unet_name', 'ckpt_name', 'clip_name', 'vae_name', 'lora_name']) {
        const name = node.inputs[key]
        if (typeof name !== 'string' || !name) continue
        const dedupe = family + '\0' + name
        if (seen.has(dedupe)) continue
        seen.add(dedupe)
        models.push({
          id: hash(dedupe),
          name,
          kind: key === 'lora_name' ? 'lora' : 'base',
          family,
          available: true,
        })
      }
    }
  }
  // 手动 LoRA 必须作为真实模型档案存在，否则绑定/校验会把它当未知文件。
  const manualId = hash('krea2\0' + MANUAL_LORA)
  if (!models.some(model => model.id === manualId)) {
    models.push({id: manualId, name: MANUAL_LORA, kind: 'lora', family: 'krea2', available: true})
  }
  return models
}

const MODELS = buildModels()

function modelService(models) {
  return {
    list: () => models,
    scan: async () => ({models, warnings: []}),
    choose({graph, selection}) {
      if (!selection) return {graph, selection: null, changes: [], reasons: ['未锁定模型选择']}
      const bound = bindSelection({graph, models, selection})
      return {graph: bound.graph, selection, changes: bound.changes, reasons: ['按锁定选择绑定']}
    },
    close() {},
  }
}

// 提交侧：记录 ComfyUI 真正收到的图，不真的连外部服务。
function recordingClient(sink) {
  const nodeInfo = name => ({input: {required: {}}, class_type: name})
  return {
    baseUrl: '',
    async objectInfo() {
      return {
        LoadImage: nodeInfo('LoadImage'),
        KSampler: nodeInfo('KSampler'),
        CLIPTextEncode: nodeInfo('CLIPTextEncode'),
        SaveImage: nodeInfo('SaveImage'),
        LoraLoader: nodeInfo('LoraLoader'),
        JosiaLoraStack: nodeInfo('JosiaLoraStack'),
        UNETLoader: nodeInfo('UNETLoader'),
        CheckpointLoaderSimple: nodeInfo('CheckpointLoaderSimple'),
        CLIPLoader: nodeInfo('CLIPLoader'),
        VAELoader: nodeInfo('VAELoader'),
        ModelSamplingAuraFlow: nodeInfo('ModelSamplingAuraFlow'),
        EmptyLatentImage: nodeInfo('EmptyLatentImage'),
        EmptyFlux2LatentImage: nodeInfo('EmptyFlux2LatentImage'),
        VAEDecode: nodeInfo('VAEDecode'),
        PrimitiveStringMultiline: nodeInfo('PrimitiveStringMultiline'),
        SkipLayerGuidanceDiTSimple: nodeInfo('SkipLayerGuidanceDiTSimple'),
        ResolutionSelector: nodeInfo('ResolutionSelector'),
        TextEncodeQwenImage21: nodeInfo('TextEncodeQwenImage21'),
      }
    },
    async queuePrompt(graph) {
      sink.push(graph)
      return {promptId: `prompt-b6-${sink.length}`, warnings: []}
    },
    async history() {
      return null
    },
    async view() {
      return Buffer.alloc(0)
    },
  }
}

function mountStudio(models = MODELS) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b6-'))
  fs.mkdirSync(path.join(root, 'workflows'), {recursive: true})
  for (const file of fs.readdirSync(PRESETS)) {
    const source = path.join(PRESETS, file)
    if (fs.statSync(source).isFile()) fs.copyFileSync(source, path.join(root, 'workflows', file))
  }
  const submitted = []
  const app = studio({
    root, models: modelService(models), client: recordingClient(submitted),
    service: null, gallery: false,
  })
  return {app, root, submitted}
}

function closeStudio(app, root) {
  try { app.close() } catch {}
  fs.rmSync(root, {recursive: true, force: true})
}

// 等「真正发给 ComfyUI 的图」出现即可：mock client 不返回产物，任务本身
// 不会在预算内结束，断言只关心提交的那张图。
async function waitForSubmit(sink, expected = 1) {
  for (let i = 0; i < 400 && sink.length < expected; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(sink.length >= expected, true, `应在超时前提交 ${expected} 次，实际 ${sink.length}`)
  return sink
}

const loraNodes = workflow => Object.values(workflow)
  .filter(node => node?.class_type === 'LoraLoader')

const encodedTexts = workflow => Object.values(workflow)
  .filter(node => /CLIPTextEncode/.test(node?.class_type ?? ''))
  .map(node => node.inputs?.text)

// 提交图里负面 CLIPTextEncode 的文本必须恰好是该负面提示词。
function negativeTexts(workflow, positive) {
  return encodedTexts(workflow).filter(text => text !== positive)
}

// a) 负面提示词：plan → preflight/start → 真实提交图，三处都要有。
test('B-11 negative 存进计划、恢复进提交图，并经 summarizePlan 暴露', async () => {
  const {app, root, submitted} = mountStudio()
  const negative = '模糊低质量NEG'
  try {
    const plan = app.prepare({
      prompt: '一只猫在窗台上', negative, project: 'studio', count: 1, workflow: 'studio23-krea2',
    })
    // 1) 计划顶层必须有规范化后的负面提示词（旧实现 Object.hasOwn 为 false）。
    assert.equal(Object.hasOwn(plan, 'negative'), true, '计划必须暴露顶层 negative')
    assert.equal(plan.negative, negative)
    assert.ok(JSON.stringify(plan).includes(negative), '计划里必须能搜到负面提示词')

    // 2) summarizePlan 直接读真实 prepare 的顶层字段。
    const {summarizePlan} = await import('../../server/mcp-server.mjs')
    assert.equal(summarizePlan(plan).negative, negative)

    // 3) planId 复核与真实提交都必须带负面词。
    const reviewed = app.preflight({planId: plan.planId, project: 'studio'})
    const reviewedGraph = applyVariables(reviewed.workflow, reviewed.slots, reviewed.args).workflow
    assert.ok(encodedTexts(reviewedGraph).includes(negative), 'preflight 提交图必须含该负面词')

    app.start({planId: plan.planId, project: 'studio', session: 'ui'})
    await waitForSubmit(submitted)
    assert.ok(encodedTexts(submitted[0]).includes(negative),
      `ComfyUI 收到的图必须含负面词：${JSON.stringify(encodedTexts(submitted[0]))}`)
    // cfg=1 时负面节点仍在图里（Krea2 模板保留占位），文本必须被真实写入。
    assert.deepEqual(negativeTexts(submitted[0], '一只猫在窗台上'), [negative])
  } finally {
    closeStudio(app, root)
  }
})

// b) 空 / 缺省负面词：计划稳定、可提交、不崩。
test('B-11 空或缺省 negative 生成稳定计划且提交不崩', async () => {
  const {app, root, submitted} = mountStudio()
  try {
    const absent = app.prepare({prompt: '一只猫', project: 'studio', count: 1, workflow: 'studio23-krea2'})
    assert.equal(Object.hasOwn(absent, 'negative'), true, '缺省时也要有顶层 negative')
    assert.equal(absent.negative, '')
    const empty = app.prepare({prompt: '一只猫', negative: '', project: 'studio', count: 1, workflow: 'studio23-krea2'})
    assert.equal(empty.negative, '')
    // 只有空白字符也要规范化成空串，并且两次请求签名一致。
    const blank = app.prepare({prompt: '一只猫', negative: '   \n  ', project: 'studio', count: 1, workflow: 'studio23-krea2'})
    assert.equal(blank.negative, '')
    assert.equal(blank.planSignature, empty.planSignature, '空负面词不应改变执行签名')

    const reviewed = app.preflight({planId: empty.planId, project: 'studio'})
    assert.equal(reviewed.negative, '')
    app.start({planId: empty.planId, project: 'studio', session: 'ui'})
    await waitForSubmit(submitted)
    // 提交图里负面节点仍然是空串，不会被写成 undefined。
    assert.ok(encodedTexts(submitted[0]).every(text => typeof text === 'string'))
  } finally {
    closeStudio(app, root)
  }
})

// c) 手动 LoRA：计划保留、提交图带权重、签名与 loras:[] 不同。
test('B-07 手动 loras 保留进计划、进入提交图，且签名随实际 LoRA 变化', async () => {
  const {app, root, submitted} = mountStudio()
  const loras = [{name: MANUAL_LORA, strength: MANUAL_STRENGTH}]
  try {
    const none = app.prepare({prompt: '一只猫', project: 'studio', count: 1, workflow: 'studio23-krea2', loras: []})
    const plan = app.prepare({prompt: '一只猫', project: 'studio', count: 1, workflow: 'studio23-krea2', loras})

    // 1) 计划必须保留规范化后的手动 LoRA。
    assert.ok(Array.isArray(plan.loras), '计划必须暴露 loras')
    assert.deepEqual(plan.loras.map(row => ({name: row.name, strength: row.strength})),
      [{name: MANUAL_LORA, strength: MANUAL_STRENGTH}])
    assert.ok(JSON.stringify(plan).includes('brand_new_style'), '计划里必须能搜到该 LoRA')

    // 2) 签名必须覆盖真实提交的 LoRA 选择（旧实现两者完全相同）。
    assert.notEqual(plan.planSignature, none.planSignature,
      `loras:[] 与 loras:[x] 必须得到不同签名：${plan.planSignature}`)
    assert.ok(plan.planSignature.includes(MANUAL_LORA), '签名必须写出实际提交的 LoRA 文件')
    assert.ok(!none.planSignature.includes(MANUAL_LORA), 'loras:[] 的签名不能带上手动 LoRA')

    // 3) preflight(planId) 与真实提交图的节点、权重都要对。
    const reviewed = app.preflight({planId: plan.planId, project: 'studio'})
    const reviewedGraph = applyVariables(reviewed.workflow, reviewed.slots, reviewed.args).workflow
    const reviewedManual = loraNodes(reviewedGraph).find(node => node.inputs.lora_name === MANUAL_LORA)
    assert.ok(reviewedManual, 'preflight 提交图必须含手动 LoRA 节点')
    assert.equal(reviewedManual.inputs.strength_model, MANUAL_STRENGTH)
    assert.equal(reviewedManual.inputs.strength_clip, MANUAL_STRENGTH)
    assert.ok(loraNodes(reviewedGraph).some(node => node.inputs.lora_name.includes('krea2_turbo_4step')),
      '受保护加速件必须保留')

    app.start({planId: plan.planId, project: 'studio', session: 'ui'})
    await waitForSubmit(submitted)
    const manual = loraNodes(submitted[0]).find(node => node.inputs.lora_name === MANUAL_LORA)
    assert.ok(manual, `ComfyUI 收到的图必须含手动 LoRA：${JSON.stringify(loraNodes(submitted[0]).map(n => n.inputs.lora_name))}`)
    assert.equal(manual.inputs.strength_model, MANUAL_STRENGTH, '提交图必须带上请求的权重')
  } finally {
    closeStudio(app, root)
  }
})

// d) 防篡改：planId 模式只恢复计划里的值，调用方改值必须被拒。
test('B-11/B-07 planId 模式只恢复计划值，篡改 negative 或 loras 一律拒绝', () => {
  const {app, root} = mountStudio()
  const negative = '模糊低质量NEG'
  const loras = [{name: MANUAL_LORA, strength: MANUAL_STRENGTH}]
  try {
    const withNegative = app.prepare({prompt: '一只猫', project: 'studio', count: 1, workflow: 'studio23-krea2', negative})
    // 同值重复提交允许（只恢复，不算修改）。
    assert.doesNotThrow(() => app.preflight({planId: withNegative.planId, project: 'studio', negative}))
    assert.doesNotThrow(() => app.preflight({planId: withNegative.planId, project: 'studio', negative: `  ${negative} `}))
    // 换成别的负面词必须重新规划。
    assert.throws(() => app.preflight({planId: withNegative.planId, project: 'studio', negative: '低质量'}),
      /修改参数后请重新规划/)
    // 计划里是空负面词时，凭空加一个也必须被拒。
    const noNegative = app.prepare({prompt: '一只猫', project: 'studio', count: 1, workflow: 'studio23-krea2'})
    assert.throws(() => app.preflight({planId: noNegative.planId, project: 'studio', negative: '低质量'}),
      /修改参数后请重新规划/)

    const withLoras = app.prepare({prompt: '一只猫', project: 'studio', count: 1, workflow: 'studio23-krea2', loras})
    // 同值（含不同书写顺序的权重精度）允许。
    assert.doesNotThrow(() => app.preflight({planId: withLoras.planId, project: 'studio', loras}))
    assert.doesNotThrow(() => app.preflight({
      planId: withLoras.planId, project: 'studio', loras: [{name: MANUAL_LORA, strength: MANUAL_STRENGTH}],
    }))
    // 换 LoRA、换权重都必须重新规划。
    assert.throws(() => app.preflight({
      planId: withLoras.planId, project: 'studio',
      loras: [{name: 'krea2/other_style.safetensors', strength: MANUAL_STRENGTH}],
    }), /修改参数后请重新规划/)
    assert.throws(() => app.preflight({
      planId: withLoras.planId, project: 'studio', loras: [{name: MANUAL_LORA, strength: 0.5}],
    }), /修改参数后请重新规划/)
    // 计划本来是 loras:[]，凭空加一条同样要拒。
    const noLoras = app.prepare({prompt: '一只猫', project: 'studio', count: 1, workflow: 'studio23-krea2', loras: []})
    assert.throws(() => app.preflight({planId: noLoras.planId, project: 'studio', loras}),
      /修改参数后请重新规划/)
  } finally {
    closeStudio(app, root)
  }
})

// e) 签名稳定性：同请求两次一致，preflight(planId) 也不改签名。
test('同一请求两次得到相同 planSignature，preflight(planId) 签名不变', () => {
  const {app, root} = mountStudio()
  const body = {
    prompt: '一只猫在窗台上', negative: '模糊低质量NEG', project: 'studio', count: 1,
    workflow: 'studio23-krea2', loras: [{name: MANUAL_LORA, strength: MANUAL_STRENGTH}],
  }
  try {
    const first = app.prepare(body)
    const second = app.prepare(body)
    assert.equal(second.planSignature, first.planSignature, '同一请求签名必须稳定')
    const reviewed = app.preflight({planId: first.planId, project: 'studio'})
    assert.equal(reviewed.planSignature, first.planSignature, 'planId 复核不能改变签名')
    // 重复按 planId 复核仍是同一签名（每次都会重新签发计划，签名不能漂移）。
    const again = app.preflight({planId: first.planId, project: 'studio'})
    assert.equal(again.planSignature, first.planSignature)
    // 负面词与手动 LoRA 都必须进入签名：各自变化都要改签名。
    const otherNegative = app.prepare({...body, negative: '另一种负面词'})
    assert.notEqual(otherNegative.planSignature, first.planSignature, '负面词必须进入签名')
    const otherStrength = app.prepare({...body, loras: [{name: MANUAL_LORA, strength: 0.5}]})
    assert.notEqual(otherStrength.planSignature, first.planSignature, '手动权重必须进入签名')
  } finally {
    closeStudio(app, root)
  }
})

// 回归护栏：模型档案锁定（pinned）路径不能被手动 LoRA 的改动带坏。
test('B-07 modelSelection 锁定路径的签名与提交图仍然按档案绑定', () => {
  const {app, root} = mountStudio()
  try {
    const loraModel = MODELS.find(model => model.kind === 'lora' && model.name === MANUAL_LORA)
    const baseModel = MODELS.find(model => model.family === 'krea2' && model.kind === 'base'
      && /krea2_turbo_int8/i.test(model.name))
    assert.ok(loraModel && baseModel, '模型集必须同时含 krea2 底模与手动 LoRA')
    const body = {
      prompt: '一只猫在窗台上', project: 'studio', count: 1, workflow: 'studio23-krea2',
      modelSelection: {baseId: baseModel.id, loras: [{id: loraModel.id, strength: 0.8}]},
    }
    const plan = app.prepare(body)
    assert.ok(plan.modelSelection, '锁定选择不能被静默丢弃')
    const reviewed = app.preflight({planId: plan.planId, project: 'studio'})
    assert.ok(plan.planSignature.includes(MANUAL_LORA), '锁定路径签名也要写出实际 LoRA 文件')
    assert.equal(plan.planSignature, reviewed.planSignature)
    const graph = applyVariables(reviewed.workflow, reviewed.slots, reviewed.args).workflow
    assert.ok(loraNodes(graph).some(node => node.inputs.lora_name === MANUAL_LORA))
  } finally {
    closeStudio(app, root)
  }
})
