import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {describe, configure} from '../loras.js'
import {
  FAMILY_STEP_PROFILE,
  adaptWorkflow,
  adaptiveSteps,
  bindArchitectureModels,
  describeMissingFiles,
  installNativeLoraChain,
  nativeChainOrder,
  pruneEmptyLoras,
  rebuildNativeLoraChain,
  loraLayout,
} from '../lib/b2-lora-adapt.mjs'
import {buildFamilyDefinitions, FAMILY_IDS} from '../lib/family-graph-definitions.mjs'
import {installFamilyGraphs} from '../lib/family-graphs.mjs'
import {readEntry, listWorkflowIds, buildSurface, applyVariables} from '../engine/workflow.js'
import {inspectBindings} from '../lib/p2-binding.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PRESETS = path.join(HERE, '..', '..', 'presets', 'workflows')

const presetText = name => fs.readFileSync(path.join(PRESETS, `${name}.json`), 'utf8')
const preset = name => JSON.parse(presetText(name))
const schemaOf = name => JSON.parse(fs.readFileSync(path.join(PRESETS, `${name}.schema.json`), 'utf8'))

const hashOf = text => JSON.stringify(text)

function loraNodes(workflow) {
  return Object.entries(workflow)
    .filter(([, node]) => node?.class_type === 'LoraLoader')
    .map(([id, node]) => ({id, ...node.inputs}))
}

// A qwen text-to-image template with NO LoRA node at all: the planner has to
// be able to splice a chain from scratch.
function bareQwen() {
  return {
    1: {class_type: 'UNETLoader', inputs: {unet_name: 'qwen_image_2.1_int8_convrot.safetensors', weight_dtype: 'default'}},
    2: {class_type: 'CLIPLoader', inputs: {clip_name: 'qwen3vl_8b_int8_convrot.safetensors', type: 'qwen_image', device: 'default'}},
    3: {class_type: 'VAELoader', inputs: {vae_name: 'qwen_image_2.1_vae_bf16.safetensors'}},
    40: {class_type: 'TextEncodeQwenImage21', inputs: {clip: ['2', 0], prompt: '', negative_prompt: '', resolution: 1024, vae: ['3', 0]}},
    41: {class_type: 'EmptySD3LatentImage', inputs: {width: 1024, height: 1024, batch_size: 1}},
    50: {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['40', 0],
        negative: ['40', 1],
        latent_image: ['41', 0],
        seed: 1,
        steps: 4,
        cfg: 1,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1,
      },
    },
    60: {class_type: 'VAEDecode', inputs: {samples: ['50', 0], vae: ['3', 0]}},
    70: {class_type: 'SaveImage', inputs: {images: ['60', 0], filename_prefix: 't'}},
  }
}

const MODELS = [
  {
    id: 'a'.repeat(64),
    kind: 'base',
    name: 'qwen_image_2.1_int8_convrot.safetensors',
    family: 'qwen',
    available: true,
  },
  {
    id: 'b'.repeat(64),
    kind: 'base',
    name: 'qwen3vl_8b_int8_convrot.safetensors',
    family: 'qwen',
    available: true,
  },
  {
    id: 'c'.repeat(64),
    kind: 'base',
    name: 'qwen_image_2.1_vae_bf16.safetensors',
    family: 'qwen',
    available: true,
  },
  {
    id: 'd'.repeat(64),
    kind: 'lora',
    name: 'qwen/qwen_4step_accelerator.safetensors',
    family: 'qwen',
    available: true,
    tags: ['accelerator'],
  },
  {
    id: 'e'.repeat(64),
    kind: 'lora',
    name: 'qwen/style_portrait.safetensors',
    family: 'qwen',
    available: true,
  },
]

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2-lora-'))
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  return dir
}

// ---------------------------------------------------------------------------
// P0-1: no JosiaLoraStack hard dependency
// ---------------------------------------------------------------------------

test('presets 全部预置工作流不再硬依赖 JosiaLoraStack', () => {
  const names = fs.readdirSync(PRESETS).filter(name => name.endsWith('.json')
    && !name.endsWith('.schema.json') && !name.endsWith('.meta.json'))
  assert.ok(names.length >= 6, '应至少覆盖 6 个预置工作流')
  for (const name of names) {
    const text = fs.readFileSync(path.join(PRESETS, name), 'utf8')
    assert.ok(!text.includes('JosiaLoraStack'), `${name} 仍硬依赖 JosiaLoraStack`)
    assert.ok(!text.includes('lora_switch_'), `${name} 仍残留堆栈开关字段`)
    assert.doesNotThrow(() => JSON.parse(text), `${name} 必须可 JSON.parse`)
  }
})

test('预置 schema 不再声明 JosiaLoraStack 堆栈变量且提示词已去私有名称', () => {
  const schema = schemaOf('k2基础-文生图')
  assert.ok(!JSON.stringify(schema).includes('JosiaLoraStack'))
  assert.ok(!schema.internalInputs.some(key => /^(?:lora_switch_|strength_clip_)\d+$/.test(key)))
  assert.ok(!schema.internalInputs.includes('total_switch'))
  for (const entry of schema.vars) {
    assert.ok(!/^\d+\.inputs\.lora_switch_\d+$/.test(entry.bind ?? ''), `${entry.name} 仍绑定堆栈开关`)
  }
  const text = JSON.stringify(schema)
  for (const secret of ['z3zz4', 'Krea2Rella', 'wlop', 'si_(wooupp)', 'KREA_MIDJ']) {
    assert.ok(!text.includes(secret), `schema 仍含私有 LoRA 名称 ${secret}`)
  }
  const loraNames = schema.vars.filter(entry => /^lora\d+_name$/.test(entry.name))
  assert.ok(loraNames.length >= 1)
  for (const entry of loraNames) {
    assert.match(entry.label ?? '', /原生 LoraLoader/)
    assert.match(entry.hint ?? '', /本机 LoRA 目录/)
  }
})

test('原生 LoraLoader 链：1 个 LoRA 直接串在底模与采样器之间', () => {
  const workflow = bareQwen()
  const result = installNativeLoraChain(workflow, [{name: 'qwen/style.safetensors', strength: 0.8}])
  assert.equal(result.inserted, 1)
  const nodes = loraNodes(result.workflow)
  assert.equal(nodes.length, 1)
  assert.deepEqual(nodes[0].model, ['1', 0])
  assert.deepEqual(nodes[0].clip, ['2', 0])
  assert.equal(nodes[0].lora_name, 'qwen/style.safetensors')
  assert.equal(nodes[0].strength_model, 0.8)
  // Sampler model and encoder clip now read the LoRA outputs.
  assert.deepEqual(result.workflow['50'].inputs.model, [nodes[0].id, 0])
  assert.deepEqual(result.workflow['40'].inputs.clip, [nodes[0].id, 1])
  assert.ok(!Object.values(result.workflow).some(node => node.class_type === 'JosiaLoraStack'))
})

test('原生 LoraLoader 链：多个 LoRA 首尾相接且顺序稳定', () => {
  const workflow = bareQwen()
  const rows = [
    {name: 'qwen/a.safetensors', strength: 1},
    {name: 'qwen/b.safetensors', strength: 0.7},
    {name: 'qwen/c.safetensors', strength: -0.4},
  ]
  const result = installNativeLoraChain(workflow, rows)
  assert.equal(result.inserted, 3)
  const order = nativeChainOrder(result.workflow)
  assert.equal(order.ids.length, 3)
  const names = order.ids.map(id => result.workflow[id].inputs.lora_name)
  assert.deepEqual(names, rows.map(row => row.name))
  // Chain links: each node's model input is the previous node's MODEL output.
  for (let index = 1; index < order.ids.length; index += 1) {
    assert.deepEqual(result.workflow[order.ids[index]].inputs.model, [order.ids[index - 1], 0])
    assert.deepEqual(result.workflow[order.ids[index]].inputs.clip, [order.ids[index - 1], 1])
  }
  assert.deepEqual(result.workflow['50'].inputs.model, [order.tail, 0])
})

test('原生 LoraLoader 链：0 个 LoRA 时直连底模/CLIP，不留空节点', () => {
  const workflow = bareQwen()
  const withLoras = installNativeLoraChain(workflow, [
    {name: 'qwen/a.safetensors', strength: 1},
    {name: 'qwen/b.safetensors', strength: 1},
  ])
  const emptied = rebuildNativeLoraChain(withLoras.workflow, [])
  assert.equal(loraNodes(emptied.workflow).length, 0)
  // Every consumer is rewired straight back to the original anchors.
  assert.deepEqual(emptied.workflow['50'].inputs.model, ['1', 0])
  assert.deepEqual(emptied.workflow['40'].inputs.clip, ['2', 0])
  assert.equal(inspectBindings(emptied.workflow).ok, true)
})

test('空白占位 LoraLoader 会被剪除并回接上游', () => {
  const workflow = bareQwen()
  workflow['90'] = {
    class_type: 'LoraLoader',
    inputs: {model: ['1', 0], clip: ['2', 0], lora_name: 'None', strength_model: 1, strength_clip: 1},
  }
  workflow['50'].inputs.model = ['90', 0]
  workflow['40'].inputs.clip = ['90', 1]
  const pruned = pruneEmptyLoras(workflow)
  assert.deepEqual(pruned.removed, ['90'])
  assert.equal(pruned.workflow['90'], undefined)
  assert.deepEqual(pruned.workflow['50'].inputs.model, ['1', 0])
  assert.deepEqual(pruned.workflow['40'].inputs.clip, ['2', 0])
})

test('旧的 JosiaLoraStack 工作流向下兼容：仍可识别并注入 LoRA', () => {
  // Legacy graphs still exist on users' disks, so keep reading/writing them.
  const legacy = preset('studio23-krea2')
  const stack = Object.values(legacy).find(node => node.class_type === 'LoraLoader')
  assert.ok(stack, '迁移后的模板应改用原生 LoraLoader')
  const legacyGraph = structuredClone(legacy)
  for (const [id, node] of Object.entries(legacyGraph)) {
    if (node.class_type !== 'LoraLoader') continue
    const inputs = {model: node.inputs.model, total_switch: true, lora_count: 0}
    for (let slot = 1; slot <= 10; slot += 1) {
      inputs[`lora_name_${slot}`] = 'None'
      inputs[`lora_switch_${slot}`] = false
      inputs[`strength_model_${slot}`] = 1
      inputs[`strength_clip_${slot}`] = 0
    }
    inputs.lora_name_1 = stack.inputs.lora_name
    inputs.lora_switch_1 = true
    inputs.strength_model_1 = 1
    inputs.strength_clip_1 = 1
    inputs.lora_count = 10
    legacyGraph[id] = {class_type: 'JosiaLoraStack', inputs}
    // Re-point consumers at the stack node so the graph stays coherent.
    for (const consumer of Object.values(legacyGraph)) {
      if (consumer.inputs?.clip && consumer.inputs.clip[0] === id) consumer.inputs.clip = [id, 1]
      if (consumer.inputs?.model && consumer.inputs.model[0] === id) consumer.inputs.model = [id, 0]
    }
  }
  const stackId = Object.keys(legacyGraph).find(key => legacyGraph[key].class_type === 'JosiaLoraStack')
  assert.ok(stackId)
  assert.equal(Object.values(legacyGraph).some(node => node.class_type === 'LoraLoader'), false)

  // The old stack is still recognised (10 slots) and still writable.
  const rows = describe(legacyGraph, [])
  assert.equal(rows.length, 10)
  assert.equal(rows[0].mode, 'stack')
  assert.equal(rows[0].slotNumber, 1)
  assert.match(rows[0].name, /^krea2.krea2_turbo_4step/)
  assert.equal(rows[0].enabled, true)

  const workflow = structuredClone(legacyGraph)
  // The stack write path needs parameter slots bound to the stack inputs.
  const slots = []
  for (let index = 1; index <= 10; index += 1) {
    slots.push({name: `lora${index}_name`, type: 'enum', bind: `${stackId}.inputs.lora_name_${index}`, default: 'None', options: []})
    slots.push({name: `lora${index}_strength`, type: 'number', bind: `${stackId}.inputs.strength_model_${index}`, default: 1, min: -20, max: 20})
    slots.push({name: `lora${index}_switch`, type: 'boolean', bind: `${stackId}.inputs.lora_switch_${index}`, default: false})
  }
  slots.push({name: 'lora_count', type: 'number', bind: `${stackId}.inputs.lora_count`, default: 10})
  const args = {}
  const selected = configure(workflow, slots, args, rows.map((row, index) => (
    index === 0
      ? {name: row.name, strength: 0.9, enabled: true}
      : {name: 'krea2/style.safetensors', strength: 0.6, enabled: index === 1}
  )), [rows[0].name, 'krea2/style.safetensors'])
  // `configure` records the stack writes as variables; the graph is only
  // mutated once they are applied.
  assert.equal(args.lora1_name, rows[0].name)
  assert.equal(args.lora1_strength, 0.9)
  assert.equal(args.lora1_switch, true)
  assert.equal(args.lora2_name, 'krea2/style.safetensors')
  assert.equal(args.lora2_switch, true)
  const applied = applyVariables(workflow, slots, args).workflow
  assert.equal(applied[stackId].inputs.lora_name_1, rows[0].name)
  assert.equal(applied[stackId].inputs.strength_model_1, 0.9)
  assert.equal(applied[stackId].inputs.lora_name_2, 'krea2/style.safetensors')
  assert.equal(applied[stackId].inputs.lora_switch_2, true)
  assert.equal(selected.length, 10)
  assert.equal(selected[1].name, 'krea2/style.safetensors')
})

test('旧 k2基础 工作流（已迁移）仍可被 describe 读出原生 LoRA', () => {
  const workflow = preset('k2基础-文生图')
  const rows = describe(workflow, [])
  assert.equal(rows.length, 1)
  assert.match(rows[0].name, /krea2_turbo_4step_rank_64/)
  assert.equal(rows[0].enabled, true)
  assert.match(workflow[rows[0].node].class_type, /^LoraLoader$/)
})

test('loraLayout 区分原生与遗留节点，混合图不被当成纯原生', () => {
  const workflow = bareQwen()
  workflow['80'] = {
    class_type: 'JosiaLoraStack',
    inputs: {model: ['1', 0], total_switch: true, lora_count: 1, lora_name_1: 'None', lora_switch_1: false, strength_model_1: 1, strength_clip_1: 0},
  }
  const layout = loraLayout(workflow)
  assert.equal(layout.mode, 'legacy')
  assert.deepEqual(layout.legacy, ['80'])
  const native = installNativeLoraChain(workflow, [{name: 'qwen/a.safetensors', strength: 1}])
  assert.equal(loraLayout(native.workflow).mode, 'mixed')
})

test('原生链动态拼接支持 0/1/N 三种数量并可反复重建', () => {
  let workflow = bareQwen()
  for (const count of [0, 1, 4, 2, 0, 3]) {
    const rows = Array.from({length: count}, (_, index) => ({name: `qwen/l${index}.safetensors`, strength: 1}))
    workflow = rebuildNativeLoraChain(workflow, rows).workflow
    assert.equal(loraNodes(workflow).length, count, `count=${count}`)
    assert.equal(inspectBindings(workflow).ok, true, `count=${count} 应仍可被绑定器核验`)
    assert.equal(Object.values(workflow).filter(node => node.class_type === 'JosiaLoraStack').length, 0)
  }
})

// ---------------------------------------------------------------------------
// P0-2: architecture-adaptive models and steps
// ---------------------------------------------------------------------------

test('按架构自动绑定本机已有的底模/编码器/VAE 文件', () => {
  const workflow = bareQwen()
  workflow['1'].inputs.unet_name = 'someone_else_qwen.safetensors'
  workflow['2'].inputs.clip_name = 'other_clip.safetensors'
  workflow['3'].inputs.vae_name = 'other_vae.safetensors'
  const result = bindArchitectureModels({workflow, family: 'qwen', models: MODELS})
  assert.deepEqual(result.missing, [])
  assert.equal(result.workflow['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors')
  assert.equal(result.workflow['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors')
  assert.equal(result.workflow['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors')
  const roles = result.changes.map(change => change.role).sort()
  assert.deepEqual(roles, ['base', 'clip', 'vae'])
  // 底模文件不再写死：回填的是本机档案里的文件名
  assert.notEqual(result.workflow['1'].inputs.unet_name, 'someone_else_qwen.safetensors')
})

test('按架构绑定不会跨系列串味：qwen 模板不拿 krea2 底模', () => {
  const models = [
    ...MODELS,
    {id: 'f'.repeat(64), kind: 'base', name: 'krea2_turbo_int8_convrot.safetensors', family: 'krea2', available: true},
  ]
  const workflow = preset('studio23-qwen')
  const result = bindArchitectureModels({workflow, family: 'qwen', models})
  for (const node of Object.values(result.workflow)) {
    const name = node.inputs?.unet_name
    if (typeof name === 'string') assert.ok(!/krea2/i.test(name), '不得跨系列绑定底模')
  }
})

test('无加速 LoRA 时普通版 Qwen 从 4 步回退到 20 步并给出说明', () => {
  const decision = adaptiveSteps({
    family: 'qwen',
    rows: [{name: 'qwen/style_portrait.safetensors', strength: 1, enabled: true}],
    baseName: 'qwen_image_2.1_int8_convrot.safetensors',
    models: MODELS,
  })
  assert.equal(decision.accelerated, false)
  assert.equal(decision.steps, FAMILY_STEP_PROFILE.qwen.regular)
  assert.equal(decision.steps, 20)
  assert.match(decision.reason, /未检测到加速 LoRA/)
  assert.match(decision.reason, /20 步/)
})

test('检测到加速 LoRA 时保持该架构的加速步数', () => {
  for (const [family, profile] of Object.entries(FAMILY_STEP_PROFILE)) {
    const decision = adaptiveSteps({
      family,
      rows: [{name: `${family}/turbo_4step_accelerator.safetensors`, strength: 1, enabled: true}],
      baseName: 'x.safetensors',
    })
    assert.equal(decision.accelerated, true, family)
    assert.equal(decision.steps, profile.accelerated, family)
    assert.match(decision.reason, /加速/)
  }
  // 原生 Turbo 底模同样视为已加速。
  assert.equal(adaptiveSteps({family: 'krea2', rows: [], baseName: 'krea2_turbo_int8.safetensors'}).accelerated, true)
})

test('架构步数档案覆盖 krea2/qwen/moss/fibo2 且常规步数高于加速步数', () => {
  for (const family of ['krea2', 'qwen', 'moss', 'fibo2']) {
    const profile = FAMILY_STEP_PROFILE[family]
    assert.ok(profile, family)
    assert.ok(profile.regular > profile.accelerated, `${family} 常规步数应高于加速步数`)
  }
  assert.equal(FAMILY_STEP_PROFILE.qwen.accelerated, 4)
  assert.equal(FAMILY_STEP_PROFILE.qwen.regular, 20)
  assert.equal(FAMILY_STEP_PROFILE.moss.accelerated, 8)
})

test('用户显式指定步数时不被架构回退覆盖', () => {
  const decision = adaptiveSteps({
    family: 'qwen',
    rows: [{name: 'qwen/style_portrait.safetensors', strength: 1, enabled: true}],
    baseName: 'qwen_image_2.1.safetensors',
    requested: 12,
    models: MODELS,
  })
  assert.equal(decision.steps, 12)
  assert.equal(decision.explicit, true)
  assert.match(decision.reason, /12 步/)
})

test('生成的 qwen 骨干在无加速件时写入 20 步，有加速件时写 4 步', () => {
  const plain = buildFamilyDefinitions([]).find(item => item.family === 'qwen')
  const accelerated = buildFamilyDefinitions([
    {id: '1'.repeat(64), kind: 'lora', name: 'qwen/qwen_4step_lora.safetensors', family: 'qwen', tags: ['accelerator'], available: true},
  ]).find(item => item.family === 'qwen')
  const stepsOf = definition => Object.values(definition.workflow).find(node => node.class_type === 'KSampler').inputs.steps
  assert.equal(stepsOf(plain), 20)
  assert.equal(stepsOf(accelerated), 4)
})

test('生成的系列骨干全部只使用原生节点，不含 JosiaLoraStack', () => {
  for (const definition of buildFamilyDefinitions(MODELS)) {
    const classes = Object.values(definition.workflow).map(node => node.class_type)
    assert.ok(!classes.includes('JosiaLoraStack'), `${definition.family} 仍含 JosiaLoraStack`)
    for (const node of Object.values(definition.workflow)) {
      if (node.class_type === 'LoraLoader') {
        assert.ok(Object.hasOwn(node.inputs, 'lora_name'))
        assert.ok(!Object.hasOwn(node.inputs, 'total_switch'))
      }
    }
    assert.equal(inspectBindings(definition.workflow).ok, true, `${definition.family} 应可通过绑定器核验`)
  }
})

test('安装的系列工作流文件自带原生 LoraLoader 且步数符合架构', t => {
  const dir = tempDir(t)
  const installed = installFamilyGraphs({workflows: dir, models: [
    {id: '1'.repeat(64), kind: 'lora', name: 'krea2/krea2_turbo_4step_rank_64_lora_comfyui.safetensors', family: 'krea2', tags: ['accelerator'], available: true},
  ]})
  assert.deepEqual(installed.installed.sort(), Object.values(FAMILY_IDS).sort())
  for (const id of installed.installed) {
    const entry = readEntry(dir, id)
    assert.ok(entry, id)
    assert.equal(inspectBindings(entry.workflow).ok, true, id)
    const steps = Object.values(entry.workflow).find(node => node.class_type === 'KSampler').inputs.steps
    const family = entry.workflow && id.replace('studio23-', '')
    assert.ok(steps === FAMILY_STEP_PROFILE[family].accelerated || steps === FAMILY_STEP_PROFILE[family].regular,
      `${id} 步数 ${steps} 不在架构档案内`)
  }
  // Qwen 无加速件 -> 常规 20 步
  const qwen = readEntry(dir, 'studio23-qwen')
  assert.equal(Object.values(qwen.workflow).find(node => node.class_type === 'KSampler').inputs.steps, 20)
  // Krea2 有加速件 -> 4 步
  const krea2 = readEntry(dir, 'studio23-krea2')
  assert.equal(Object.values(krea2.workflow).find(node => node.class_type === 'KSampler').inputs.steps, 4)
})

test('缺文件报错只提示缺哪一个文件与可用替代，不吐整机模型清单', () => {
  const missing = [{role: 'base', name: 'wanted_qwen.safetensors', alternatives: []}]
  const inventory = [
    ...MODELS,
    {id: 'f'.repeat(64), kind: 'base', name: 'unrelated_sdxl.safetensors', family: 'sdxl', available: true},
    {id: '0'.repeat(64), kind: 'base', name: 'another_krea2.safetensors', family: 'krea2', available: true},
  ]
  const message = describeMissingFiles(missing, inventory, {family: 'qwen'})
  assert.match(message, /缺少底模/)
  assert.match(message, /wanted_qwen\.safetensors/)
  assert.match(message, /可用替代/)
  assert.match(message, /qwen_image_2\.1_int8_convrot\.safetensors/)
  // 不相关架构的文件不得出现
  for (const name of ['unrelated_sdxl.safetensors', 'another_krea2.safetensors']) {
    assert.ok(!message.includes(name), `报错泄露了无关模型 ${name}`)
  }
  // 不得列出整个清单
  assert.ok(message.length < 400, `报错过长：${message.length}`)
})

test('缺文件报错对加速件角色给出同系列替代并保持精简', () => {
  const message = describeMissingFiles(
    [{role: 'accelerator', name: 'old_4step.safetensors', alternatives: ['qwen/qwen_4step_accelerator.safetensors', 'qwen/b.safetensors', 'qwen/c.safetensors', 'qwen/d.safetensors']}],
    MODELS,
    {family: 'qwen', alternatives: 2},
  )
  assert.match(message, /缺少加速 LoRA/)
  assert.match(message, /old_4step\.safetensors/)
  assert.match(message, /等 4 个/)
  assert.equal(message.split('「').length - 1, 1, '只应点名一个缺失文件')
})

test('无可用替代时给出可执行的下一步提示而不是清单', () => {
  const message = describeMissingFiles([{role: 'vae', name: 'x.safetensors', alternatives: []}], [], {})
  assert.match(message, /缺少 VAE/)
  assert.match(message, /本机暂无同类可用文件/)
})

test('缺文件信息可空，不输出多余文本', () => {
  assert.equal(describeMissingFiles([], MODELS, {}), '')
  assert.equal(describeMissingFiles(null, MODELS, {}), '')
})

test('adaptWorkflow 把回退步数写进图本身，而不只改槽位表', () => {
  const workflow = preset('studio23-qwen')
  const result = adaptWorkflow({workflow, slots: [], family: 'qwen', models: MODELS})
  assert.equal(result.steps, 20)
  assert.equal(result.stepsAccelerated, false)
  assert.deepEqual(result.stepsNodes, ['50'])
  // 图里的 KSampler 必须同步改成 20 步，否则仍会按 4 步提交
  assert.equal(result.workflow['50'].inputs.steps, 20)
  // 加速件串进图里才叫“检测到”：模板内的加速 LoRA 保持 4 步且不写节点
  const acceleratedGraph = installNativeLoraChain(preset('studio23-qwen'), [
    {name: 'qwen/qwen_4step_accelerator.safetensors', strength: 1},
  ]).workflow
  const accelerated = adaptWorkflow({workflow: acceleratedGraph, slots: [], family: 'qwen', models: MODELS})
  assert.equal(accelerated.steps, 4)
  assert.equal(accelerated.stepsAccelerated, true)
  assert.deepEqual(accelerated.stepsNodes, [])
  assert.equal(accelerated.workflow['50'].inputs.steps, 4)
})

test('adaptWorkflow 绑定本机文件并回填槽位默认值与步数', () => {
  const workflow = preset('studio23-qwen')
  workflow['1'].inputs.unet_name = 'stale_missing.safetensors'
  const slots = [
    {name: 'unet_name', type: 'enum', bind: '1.inputs.unet_name', default: 'stale_missing.safetensors', options: []},
    {name: 'steps', type: 'number', bind: '50.inputs.steps', default: 4},
  ]
  const result = adaptWorkflow({workflow, slots, family: 'qwen', models: MODELS})
  assert.equal(result.workflow['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors')
  const bound = result.slots.find(slot => slot.name === 'unet_name')
  assert.equal(bound.default, 'qwen_image_2.1_int8_convrot.safetensors')
  assert.deepEqual(bound.options, ['qwen_image_2.1_int8_convrot.safetensors'])
  const stepSlot = result.slots.find(slot => slot.name === 'steps')
  assert.equal(stepSlot.default, 20)
  assert.equal(result.stepsSlot, 'steps')
  assert.ok(result.reasons.some(reason => /按 qwen 架构绑定本机模型/.test(reason)))
})

test('adaptWorkflow 缺文件时给出精简报错且不静默替换受保护的加速件', () => {
  const workflow = preset('studio23-moss')
  const result = adaptWorkflow({workflow, slots: [], family: 'moss', models: []})
  assert.ok(result.missing.length > 0)
  assert.match(result.missingMessage, /缺少/)
  assert.ok(!result.missingMessage.includes('另'), '不应罗列整机清单')
  // 本机档案为空时逐一点名模板引用的文件，而不是沉默提交不存在的文件名
  const roles = result.missing.map(item => item.role).sort()
  assert.deepEqual(roles, ['accelerator', 'base', 'clip', 'vae'])
  assert.match(result.missingMessage, /PornMaster_Moss_MIX_V2_int8_convrot\.safetensors/)
  assert.match(result.missingMessage, /moss_image_8_steps_lora\.safetensors/)
  // 加速件不可用：步数必须回退，不允许静默保留加速步数
  assert.equal(result.workflow['31'].inputs.steps, result.steps)
  assert.equal(result.steps, FAMILY_STEP_PROFILE.moss.regular)
  assert.equal(result.stepsAccelerated, false)
})

test('模板引用的加速件本机没有时回退常规步数，而不是沿用加速步数', () => {
  // 图里仍留着加速 LoRA 节点，但本机档案里没有这个文件。
  const workflow = preset('studio23-moss')
  const result = adaptWorkflow({workflow, slots: [], family: 'moss', models: [
    {id: 'a'.repeat(64), kind: 'base', name: 'PornMaster_Moss_MIX_V2_int8_convrot.safetensors', family: 'moss', available: true},
    {id: 'b'.repeat(64), kind: 'base', name: 'qwen3.5_9b_ultra_uncensored_heretic_int8_convrot.safetensors', family: 'moss', available: true},
    {id: 'c'.repeat(64), kind: 'base', name: 'flux2-vae.safetensors', family: 'moss', available: true},
  ]})
  assert.equal(result.stepsAccelerated, false)
  assert.equal(result.steps, FAMILY_STEP_PROFILE.moss.regular)
  assert.equal(result.workflow['31'].inputs.steps, FAMILY_STEP_PROFILE.moss.regular)
  assert.ok(result.missing.some(item => item.role === 'accelerator'), '缺加速件必须被点名')
  // 加速件在本机时保持加速步数
  const present = adaptWorkflow({workflow: preset('studio23-moss'), slots: [], family: 'moss', models: [
    {id: 'a'.repeat(64), kind: 'base', name: 'PornMaster_Moss_MIX_V2_int8_convrot.safetensors', family: 'moss', available: true},
    {id: 'b'.repeat(64), kind: 'base', name: 'qwen3.5_9b_ultra_uncensored_heretic_int8_convrot.safetensors', family: 'moss', available: true},
    {id: 'c'.repeat(64), kind: 'base', name: 'flux2-vae.safetensors', family: 'moss', available: true},
    {id: 'd'.repeat(64), kind: 'lora', name: 'moss/moss_image_8_steps_lora.safetensors', family: 'moss', available: true},
  ]})
  assert.equal(present.stepsAccelerated, true)
  assert.equal(present.steps, FAMILY_STEP_PROFILE.moss.accelerated)
  assert.equal(present.workflow['31'].inputs.steps, FAMILY_STEP_PROFILE.moss.accelerated)
  assert.equal(present.missingMessage, '')
})

test('adaptWorkflow 尊重用户显式指定的步数', () => {
  const result = adaptWorkflow({
    workflow: preset('studio23-qwen'),
    slots: [],
    family: 'qwen',
    models: MODELS,
    requestedSteps: 9,
  })
  assert.equal(result.steps, 9)
  assert.equal(result.stepsExplicit, true)
  assert.equal(result.workflow['50'].inputs.steps, 9)
})

// ---------------------------------------------------------------------------
// Integration: planner-level wiring
// ---------------------------------------------------------------------------

test('预置工作流 surface 可构建，且不再暴露堆栈开关参数', () => {
  for (const name of ['studio23-krea2', 'studio23-moss', 'studio23-qwen', 'studio23-fibo2', 'k2基础-文生图', 'moss-image-8step']) {
    const workflow = preset(name)
    const schema = schemaOf(name)
    const surface = buildSurface({workflowId: name, workflow, schema, meta: {}})
    assert.ok(surface.inputs.some(slot => slot.name === 'prompt'), name)
    assert.ok(!surface.inputs.some(slot => /^(?:lora_switch_|total_switch$)/.test(slot.name)), `${name} 仍暴露堆栈开关`)
    const stepsSlot = surface.inputs.find(slot => slot.name === 'steps')
    assert.ok(stepsSlot, `${name} 应有 steps 参数`)
  }
})

test('已迁移模板经 configure 可按 0..N 动态写入原生链', () => {
  const workflow = preset('k2基础-文生图')
  const slots = structuredClone(schemaOf('k2基础-文生图').vars)
  const args = {}
  const first = describe(workflow, slots)
  assert.equal(first.length, 1)
  // 1 个 LoRA（保留加速件）
  const rows = configure(workflow, slots, args, [{name: first[0].name, strength: 1, enabled: true}], [first[0].name])
  assert.equal(rows.length, 1)
  assert.equal(loraNodes(workflow).length, 1)
  // 再加一个普通 LoRA：链增长到 2
  const second = configure(workflow, slots, args, [
    {name: first[0].name, strength: 1, enabled: true},
    {name: 'krea2/extra.safetensors', strength: 0.5, enabled: true},
  ], [first[0].name, 'krea2/extra.safetensors'])
  assert.equal(second.length, 2)
  assert.equal(loraNodes(workflow).length, 2)
  // 两个都关掉：普通 LoRA 剪掉，受保护的固定加速件保留（B-07）
  const none = configure(workflow, slots, args, [
    {name: first[0].name, strength: 1, enabled: false},
    {name: 'krea2/extra.safetensors', strength: 0.5, enabled: false},
  ], [first[0].name, 'krea2/extra.safetensors'])
  assert.equal(none.length, 2)
  // B-07: `loras: []` 只清普通 LoRA，受保护的固定加速件不能被一起删掉，
  // 否则会变成"没有加速件却仍按 4 步提交"。
  assert.equal(loraNodes(workflow).length, 1)
  assert.equal(loraNodes(workflow)[0].lora_name, first[0].name)
  assert.equal(loraNodes(workflow)[0].strength_clip, 1)
  assert.equal(inspectBindings(workflow).ok, true)
})

test('listWorkflowIds 能发现全部预置工作流', () => {
  const ids = listWorkflowIds(PRESETS)
  for (const id of ['studio23-krea2', 'studio23-moss', 'studio23-qwen', 'studio23-fibo2', 'k2基础-文生图', 'moss-image-8step']) {
    assert.ok(ids.includes(id), id)
  }
})

test('预置工作流 meta 不再宣称依赖第三方堆栈节点', () => {
  const names = fs.readdirSync(PRESETS).filter(name => name.endsWith('.meta.json'))
  for (const name of names) {
    const text = fs.readFileSync(path.join(PRESETS, name), 'utf8')
    assert.ok(!text.includes('JosiaLoraStack'), `${name} 仍提及 JosiaLoraStack`)
  }
})

test('预置工作流哈希与 schema 记录一致（迁移后未失同步）', () => {
  for (const name of ['studio23-krea2', 'studio23-moss', 'studio23-qwen', 'studio23-fibo2']) {
    const workflow = preset(name)
    const surface = buildSurface({workflowId: name, workflow, schema: schemaOf(name), meta: {}})
    const schema = schemaOf(name)
    if (typeof schema.workflowHash === 'string' && schema.workflowHash) {
      assert.equal(schema.workflowHash, surface.workflowHash, name)
    }
  }
})

void hashOf
void presetText
