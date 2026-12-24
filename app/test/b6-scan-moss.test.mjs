// B-06 第二轮复核：MOSS seed 的 CLIP 旁路 + 后台哈希收尾的 markMissing 语义。
//
// 两个 bug 都是"接线/收尾条件"级别的问题，断言必须落在真实代码路径上：
//   * CLIP 旁路断言的是 seed 文件与真实 `rebuildNativeLoraChain` 的输出图，
//     不是手造的测试图。
//   * markMissing 断言的是真实 `createModelService().scan()` 走完列目录 +
//     后台哈希之后 SQLite 里的 `available` 与 `catalog_history`，不是桩。

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import {createModelService} from '../lib/p2-service.mjs'
import {
  installNativeLoraChain,
  nativeChainOrder,
  rebuildNativeLoraChain,
} from '../lib/b2-lora-adapt.mjs'
import {bindSelection, inspectBindings} from '../lib/p2-binding.mjs'
import {buildFamilyDefinitions} from '../lib/family-graph-definitions.mjs'
import {buildSurface, readEntry} from '../engine/workflow.js'
import {studio} from '../studio.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PRESETS = path.join(HERE, '..', '..', 'presets', 'workflows')

const mossSeedText = () => fs.readFileSync(path.join(PRESETS, 'studio23-moss.json'), 'utf8')
const mossSeed = () => {
  const parsed = JSON.parse(mossSeedText())
  return parsed.workflow ?? parsed
}
const mossSchema = () => JSON.parse(fs.readFileSync(path.join(PRESETS, 'studio23-moss.schema.json'), 'utf8'))

function loraNodes(workflow) {
  return Object.entries(workflow)
    .filter(([, node]) => node?.class_type === 'LoraLoader')
    .map(([id, node]) => ({id, ...node.inputs}))
}

function safetensorsBytes(seed) {
  const payload = Buffer.alloc(4)
  payload.writeUInt32LE(seed >>> 0, 0)
  let json = JSON.stringify({t: {dtype: 'F32', shape: [1], data_offsets: [0, 4]}})
  while (Buffer.byteLength(json) % 8 !== 0) json += ' '
  const header = Buffer.from(json, 'utf8')
  const size = Buffer.alloc(8)
  size.writeBigUInt64LE(BigInt(header.length), 0)
  return Buffer.concat([size, header, payload])
}

function tempRoot(prefix = 'artsense-b6-scan-moss-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeModel(dir, name, seed) {
  const file = path.join(dir, name)
  fs.mkdirSync(path.dirname(file), {recursive: true})
  fs.writeFileSync(file, safetensorsBytes(seed))
  return file
}

function waitFor(predicate, timeoutMs = 15000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (predicate()) return resolve(true)
      } catch {}
      if (Date.now() - started > timeoutMs) return reject(Error('等待超时'))
      setTimeout(tick, 20)
    }
    tick()
  })
}

async function settle(service) {
  await waitFor(() => service.scanState().scanning === false)
}

function historyEvents(database) {
  const db = new DatabaseSync(database)
  try {
    return db.prepare('SELECT model_id,event FROM catalog_history ORDER BY seq').all()
  } finally {
    db.close()
  }
}

function missingEvents(database) {
  return historyEvents(database).filter(event => event.event === 'missing')
}

// 让一个子目录真的读不出来：Windows 用 ACL deny，其它平台用 chmod 000。
// 返回撤销函数；平台确实做不到时返回 null，调用方走真实告警注入路径。
function makeUnreadable(directory) {
  if (process.platform === 'win32') {
    const user = process.env.USERNAME
    if (!user) return null
    try {
      execFileSync('icacls', [directory, '/deny', `${user}:(RD)`], {stdio: 'ignore'})
    } catch {
      return null
    }
    try {
      fs.readdirSync(directory)
      execFileSync('icacls', [directory, '/remove:d', user], {stdio: 'ignore'})
      return null
    } catch {
      return () => execFileSync('icacls', [directory, '/remove:d', user], {stdio: 'ignore'})
    }
  }
  try {
    fs.chmodSync(directory, 0o000)
  } catch {
    return null
  }
  try {
    fs.readdirSync(directory)
    fs.chmodSync(directory, 0o755)
    return null
  } catch {
    return () => fs.chmodSync(directory, 0o755)
  }
}

// ---------------------------------------------------------------------------
// C) MOSS seed CLIP 旁路
// ---------------------------------------------------------------------------

test('MOSS seed：29/36 的 CLIP 走最后一个 LoraLoader 的 CLIP 输出，不再直连 CLIPLoader', () => {
  const graph = mossSeed()
  // 链上唯一的 LoraLoader 是节点 73（moss 8 步加速件），seed 的 29/36 必须
  // 接它的输出 1（CLIP），否则加速件/普通 LoRA 的 strength_clip 完全不生效。
  const chain = nativeChainOrder(graph)
  assert.ok(chain, 'MOSS seed 的原生 LoRA 链必须连续')
  assert.deepEqual(chain.ids, ['73'])
  assert.deepEqual(graph['29'].inputs.clip, ['73', 1], '29（正向）CLIP 必须来自 LoRA 链尾')
  assert.deepEqual(graph['36'].inputs.clip, ['73', 1], '36（负向）CLIP 必须来自 LoRA 链尾')
  // MODEL 侧同样必须来自链尾，而不是绕过 73。
  assert.deepEqual(graph['38'].inputs.model, ['73', 0])
  // CLIPLoader 仍然是链的起点，不是被删掉。
  assert.equal(graph['30'].class_type, 'CLIPLoader')
  assert.deepEqual(graph['73'].inputs.clip, ['30', 0])
  assert.deepEqual(graph['73'].inputs.model, ['28', 0])
  // 加速件的 strength_clip 语义原样保留（MOSS 出厂就是 0）。
  assert.equal(graph['73'].inputs.strength_clip, 0)
  assert.equal(graph['73'].inputs.strength_model, 1)
  assert.equal(inspectBindings(graph).ok, true)
})

test('MOSS seed 与生成器 buildFamilyDefinitions 产出的编码器接线形状一致', () => {
  const generated = buildFamilyDefinitions([
    {id: '1'.repeat(64), kind: 'base', name: 'PornMaster_Moss_MIX_V2_int8_convrot.safetensors', family: 'moss', available: true},
    {id: '2'.repeat(64), kind: 'lora', name: 'moss/moss_image_8_steps_lora.safetensors', family: 'moss', tags: ['accelerator'], available: true},
    {id: '3'.repeat(64), kind: 'base', name: 'qwen3.5_9b_ultra_uncensored_heretic_int8_convrot.safetensors', family: 'moss', available: true},
    {id: '4'.repeat(64), kind: 'base', name: 'flux2-vae.safetensors', family: 'moss', available: true},
  ]).find(definition => definition.family === 'moss')
  assert.ok(generated, '必须能生成 moss 骨干')
  const seed = mossSeed()
  const seedChain = nativeChainOrder(seed)
  const generatedChain = nativeChainOrder(generated.workflow)
  assert.ok(seedChain && generatedChain)
  // 生成器把编码器接在链尾的 CLIP 输出（`[tail,1]`）；seed 必须是同一形状。
  for (const encoder of ['29', '36']) {
    assert.deepEqual(seed[encoder].class_type, generated.workflow[encoder].class_type, encoder)
    assert.equal(seed[encoder].inputs.clip[0], seedChain.tail, `${encoder} 应接 seed 链尾`)
    assert.equal(seed[encoder].inputs.clip[1], 1, `${encoder} 必须取 CLIP 输出`)
    assert.equal(generated.workflow[encoder].inputs.clip[0], generatedChain.tail, `${encoder} 生成器接链尾`)
    assert.equal(generated.workflow[encoder].inputs.clip[1], 1)
  }
})

test('MOSS 只挂原厂加速件重建：MODEL 与 CLIP 消费者都读新链尾，strength_clip=0 保留', () => {
  const rebuilt = rebuildNativeLoraChain(mossSeed(), [
    {name: 'moss/moss_image_8_steps_lora.safetensors', strength: 1, clipStrength: 0},
  ])
  assert.equal(rebuilt.inserted, 1)
  const tail = rebuilt.nodeIds[rebuilt.nodeIds.length - 1]
  assert.deepEqual(rebuilt.workflow['38'].inputs.model, [tail, 0])
  assert.deepEqual(rebuilt.workflow['29'].inputs.clip, [tail, 1])
  assert.deepEqual(rebuilt.workflow['36'].inputs.clip, [tail, 1])
  const accelerator = rebuilt.workflow[tail]
  assert.equal(accelerator.inputs.strength_clip, 0, 'strength_clip=0 必须原样保留')
  assert.equal(accelerator.inputs.strength_model, 1)
  assert.equal(inspectBindings(rebuilt.workflow).ok, true)
})

test('MOSS 挂 1 个普通 LoRA：29/36 的 CLIP 与 38 的 MODEL 都落在普通 LoRA 的链尾', () => {
  // 模拟「加速件 + 普通 LoRA」的真实调用顺序：先按模板加速件建链，再挂普通 LoRA。
  const accelerated = installNativeLoraChain(mossSeed(), [
    {name: 'moss/moss_image_8_steps_lora.safetensors', strength: 1, clipStrength: 0},
  ]).workflow
  const acceleratedTail = nativeChainOrder(accelerated).tail
  // 普通 LoRA 是调用方真正想要的那个（strength_clip=0.8 必须在编码器上生效）。
  const rebuilt = rebuildNativeLoraChain(accelerated, [
    {name: 'moss/moss_image_8_steps_lora.safetensors', strength: 1, clipStrength: 0},
    {name: 'moss/ordinary_style.safetensors', strength: 1, clipStrength: 0.8},
  ])
  const nodes = loraNodes(rebuilt.workflow)
  assert.equal(nodes.length, 2)
  const ordinary = nodes.find(node => node.lora_name === 'moss/ordinary_style.safetensors')
  const accelerator = nodes.find(node => node.lora_name === 'moss/moss_image_8_steps_lora.safetensors')
  assert.ok(ordinary && accelerator)
  // 普通 LoRA 接在加速件之后，MODEL/ CLIP 双线串联。
  assert.deepEqual(ordinary.model, [accelerator.id, 0])
  assert.deepEqual(ordinary.clip, [accelerator.id, 1])
  // 关键回归：38 的 MODEL 与 29/36 的 CLIP 都必须指向普通 LoRA 的输出，
  // 而不是原始 anchor（旧的 Bug 1 会让 29/36 继续读 CLIPLoader「30」）。
  assert.deepEqual(rebuilt.workflow['38'].inputs.model, [ordinary.id, 0], 'MODEL 必须走普通 LoRA 输出 0')
  assert.deepEqual(rebuilt.workflow['29'].inputs.clip, [ordinary.id, 1], '正向 CLIP 必须走普通 LoRA 输出 1')
  assert.deepEqual(rebuilt.workflow['36'].inputs.clip, [ordinary.id, 1], '负向 CLIP 必须走普通 LoRA 输出 1')
  // 加速件的 strength_clip 语义不动（0 仍是 0），普通 LoRA 的 0.8 保留。
  assert.equal(accelerator.strength_clip, 0, '加速件 strength_clip 必须保持原值 0')
  assert.equal(ordinary.strength_clip, 0.8, '普通 LoRA 的 strength_clip 必须保留')
  // 旧链节点被删并由新链替代（id 允许复用，所以只看重建报告与节点总数）。
  assert.deepEqual(rebuilt.removed, [acceleratedTail], '旧链节点必须被删除')
  assert.equal(inspectBindings(rebuilt.workflow).ok, true)
})

test('旧式接线（编码器直连 CLIPLoader）的图重建后，编码器也会被拉到新链尾', () => {
  // 这是 Bug 1 的另一半：即使 seed 还没改（29/36 直连 CLIPLoader「30」），
  // `rebuildNativeLoraChain` 也必须把这类"直连 clipAnchor 的消费者"重接到
  // 新链尾，否则普通 LoRA 的 strength_clip 依然不生效。
  const legacyWiring = structuredClone(mossSeed())
  legacyWiring['29'].inputs.clip = ['30', 0]
  legacyWiring['36'].inputs.clip = ['30', 0]
  const rebuilt = rebuildNativeLoraChain(legacyWiring, [
    {name: 'moss/moss_image_8_steps_lora.safetensors', strength: 1, clipStrength: 0},
    {name: 'moss/ordinary_style.safetensors', strength: 1, clipStrength: 0.8},
  ])
  const ordinary = loraNodes(rebuilt.workflow).find(node => node.lora_name === 'moss/ordinary_style.safetensors')
  assert.ok(ordinary)
  assert.deepEqual(rebuilt.workflow['29'].inputs.clip, [ordinary.id, 1], '正向编码器必须被重接到新链尾')
  assert.deepEqual(rebuilt.workflow['36'].inputs.clip, [ordinary.id, 1], '负向编码器必须被重接到新链尾')
  assert.deepEqual(rebuilt.workflow['38'].inputs.model, [ordinary.id, 0])
  assert.equal(inspectBindings(rebuilt.workflow).ok, true)
})

test('MOSS 挂 0 个 LoRA 重建：编码器回接到 CLIPLoader，MODEL 回接底模', () => {
  const withChain = installNativeLoraChain(mossSeed(), [
    {name: 'moss/ordinary_style.safetensors', strength: 1},
  ]).workflow
  const emptied = rebuildNativeLoraChain(withChain, [])
  assert.equal(loraNodes(emptied.workflow).length, 0)
  assert.deepEqual(emptied.workflow['29'].inputs.clip, ['30', 0])
  assert.deepEqual(emptied.workflow['36'].inputs.clip, ['30', 0])
  assert.deepEqual(emptied.workflow['38'].inputs.model, ['28', 0])
  assert.equal(inspectBindings(emptied.workflow).ok, true)
})

// ---------------------------------------------------------------------------
// 端到端：真实 studio({root}) + 真实 bindSelection 的 planId 提交路径
// ---------------------------------------------------------------------------

function hashOf(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function presetModelInventory() {
  const models = []
  const seen = new Set()
  for (const file of fs.readdirSync(PRESETS)) {
    if (!file.endsWith('.json') || file.endsWith('.schema.json') || file.endsWith('.meta.json')) continue
    const family = /^studio23-(krea2|moss|qwen|fibo2)/.exec(file.replace(/\.json$/, ''))?.[1]
    if (!family) continue
    const parsed = JSON.parse(fs.readFileSync(path.join(PRESETS, file), 'utf8'))
    const graph = parsed.workflow ?? parsed
    for (const node of Object.values(graph)) {
      if (!node?.inputs) continue
      for (const key of ['unet_name', 'ckpt_name', 'clip_name', 'vae_name', 'lora_name']) {
        const name = node.inputs[key]
        if (typeof name !== 'string' || !name) continue
        const identity = `${family}\0${name}`
        if (seen.has(identity)) continue
        seen.add(identity)
        models.push({id: hashOf(identity), name, kind: key === 'lora_name' ? 'lora' : 'base', family, available: true})
      }
    }
  }
  return models
}

test('端到端：MOSS 经真实 prepare→preflight 挂 1 个普通 LoRA，编码器读新链尾且 strength_clip 保留', async t => {
  const models = presetModelInventory()
  const ordinary = {
    id: hashOf('moss\0moss/ordinary_style.safetensors'),
    name: 'moss/ordinary_style.safetensors',
    kind: 'lora',
    family: 'moss',
    available: true,
  }
  models.push(ordinary)
  const base = models.find(model => model.family === 'moss' && model.kind === 'base'
    && /PornMaster|SECRET/i.test(model.name))
  assert.ok(base, '预置 MOSS 底模应在模型清单里')

  const root = tempRoot('artsense-b6-e2e-')
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))
  fs.mkdirSync(path.join(root, 'workflows'), {recursive: true})
  for (const file of fs.readdirSync(PRESETS)) {
    const source = path.join(PRESETS, file)
    if (fs.statSync(source).isFile()) fs.copyFileSync(source, path.join(root, 'workflows', file))
  }
  // 真实的绑定核验：choose 把锁定选择交给 bindSelection，与生产服务一致。
  const service = {
    list: () => models,
    scan: async () => ({models, warnings: []}),
    choose({graph, selection}) {
      if (!selection) return {graph, selection: null, changes: [], reasons: ['未锁定模型选择']}
      const bound = bindSelection({graph, models, selection})
      return {graph: bound.graph, selection, changes: bound.changes, reasons: ['按锁定选择绑定']}
    },
    close() {},
  }
  const app = studio({root, models: service, client: null, service: null, gallery: false})
  try {
    const body = {
      prompt: '一只猫在窗台上',
      project: 'studio',
      count: 1,
      workflow: 'studio23-moss',
      modelSelection: {baseId: base.id, loras: [{id: ordinary.id, strength: 1}]},
    }
    const plan = app.prepare(body)
    assert.equal(plan.workflow, 'studio23-moss')
    assert.ok(plan.planId, 'prepare 必须签发 planId')
    const preview = app.preflight({...body, id: 'studio23-moss', hash: plan.hash})
    const nodes = loraNodes(preview.workflow)
    const names = nodes.map(node => node.lora_name)
    assert.ok(names.includes('moss/ordinary_style.safetensors'), '普通 LoRA 必须写进提交图')
    assert.ok(names.some(name => /moss_image_8_steps_lora/i.test(name)), '受保护加速件必须保留')
    const tail = nativeChainOrder(preview.workflow).tail
    const ordinaryNode = nodes.find(node => node.lora_name === 'moss/ordinary_style.safetensors')
    assert.equal(tail, ordinaryNode.id, '普通 LoRA 应在链尾')
    // 关键：两个文本编码器都读链尾 CLIP，而不是 CLIPLoader。
    assert.deepEqual(preview.workflow['29'].inputs.clip, [ordinaryNode.id, 1])
    assert.deepEqual(preview.workflow['36'].inputs.clip, [ordinaryNode.id, 1])
    assert.deepEqual(preview.workflow['38'].inputs.model, [ordinaryNode.id, 0])
    // 加速件的 strength_clip 仍然保持 0。
    const acceleratorNode = nodes.find(node => /moss_image_8_steps_lora/i.test(node.lora_name))
    assert.equal(acceleratorNode.strength_clip, 0, '加速件 strength_clip=0 必须原样保留')
    assert.equal(inspectBindings(preview.workflow).ok, true)
  } finally {
    app.close()
  }
})

// ---------------------------------------------------------------------------
// 预置哈希：sha256(JSON.stringify(graph))，与后端 prepare 同口径
// ---------------------------------------------------------------------------

test('MOSS seed 的 schema workflowHash 与 sha256(JSON.stringify(图)) 一致（非磁盘原始字节）', () => {
  const parsed = JSON.parse(mossSeedText())
  const graph = parsed.workflow ?? parsed
  const computed = crypto.createHash('sha256').update(JSON.stringify(graph)).digest('hex')
  const schema = mossSchema()
  assert.equal(schema.workflowHash, computed, 'schema 记录的哈希必须与图像哈希一致')
  // 同一份比对也要通过 surface（真正提交时用的那条路径）。
  const surface = buildSurface({workflowId: 'studio23-moss', workflow: graph, schema, meta: {}})
  assert.equal(schema.workflowHash, surface.workflowHash)
  // 与磁盘原始字节的哈希不同：确认我们跟的是图哈希契约。
  const rawBytes = crypto.createHash('sha256').update(fs.readFileSync(path.join(PRESETS, 'studio23-moss.json'))).digest('hex')
  assert.notEqual(rawBytes, computed, '图哈希不是磁盘原始字节哈希')
  assert.ok(fs.existsSync(path.join(PRESETS, 'studio23-moss.json')))
})

test('MOSS seed 是合法 UTF-8 JSON、无 BOM、无替换字符', () => {
  for (const file of ['studio23-moss.json', 'studio23-moss.schema.json']) {
    const raw = fs.readFileSync(path.join(PRESETS, file))
    const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
    assert.equal(hasBom, false, `${file} 不得带 BOM`)
    const text = raw.toString('utf8')
    assert.ok(Buffer.from(text, 'utf8').equals(raw), `${file} 必须是合法 UTF-8（可无损往返）`)
    assert.ok(!text.includes('\ufffd'), `${file} 不得含替换字符`)
    assert.doesNotThrow(() => JSON.parse(text), `${file} 必须可 JSON.parse`)
  }
})

test('安装后的 MOSS 工作流（readEntry）编码器仍接 LoRA 链尾', t => {
  const dir = tempRoot('artsense-b6-readentry-')
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  // 直接落一份 seed 当"已安装"的工作流，走真实 readEntry 解析路径。
  fs.copyFileSync(path.join(PRESETS, 'studio23-moss.json'), path.join(dir, 'studio23-moss.json'))
  const entry = readEntry(dir, 'studio23-moss')
  assert.ok(entry)
  const chain = nativeChainOrder(entry.workflow)
  assert.ok(chain && chain.tail)
  for (const encoder of ['29', '36']) {
    assert.equal(entry.workflow[encoder].inputs.clip[0], chain.tail, encoder)
    assert.equal(entry.workflow[encoder].inputs.clip[1], 1, encoder)
  }
})

// ---------------------------------------------------------------------------
// §3 第 2 条：不可读子目录不得把旧模型标 missing
// ---------------------------------------------------------------------------

test('不可读子目录 + 后台哈希收尾：旧模型保持 available:true 且不写 missing 历史', async () => {
  const root = tempRoot()
  const baseDir = path.join(root, 'models', 'base')
  const lockedDir = path.join(baseDir, 'locked')
  fs.mkdirSync(lockedDir, {recursive: true})
  const keepFile = writeModel(baseDir, 'keep.safetensors', 3101)
  writeModel(baseDir, path.join('locked', 'inside.safetensors'), 3102)
  const service = createModelService({root, roots: {base: [baseDir]}})
  let restore = null
  try {
    await service.scan()
    await settle(service)
    const before = service.list()
    assert.equal(before.length, 2, '第一次扫描应看到 2 个模型')
    assert.ok(before.every(model => model.available === true))
    const insideBefore = before.find(model => model.name === 'locked/inside.safetensors')
    assert.ok(insideBefore, '不可读子目录里的模型先要真的入库')

    restore = makeUnreadable(lockedDir)
    if (!restore) {
      // 平台/权限不允许：明确跳过而不是假装验证过（本机 Windows 上必走真实 ACL）。
      t.skip('当前平台无法设置不可读目录，跳过 ACL 复现')
      return
    }
    // 让 keep 进入后台哈希（清缓存 → 渐进扫描必然进 pending），
    // 与"不可读子目录"同一次扫描：这就是复核复现的组合条件。
    fs.writeFileSync(path.join(root, 'scan-cache.json'), JSON.stringify({version: 1, entries: {}}))
    assert.ok(fs.existsSync(keepFile))

    await service.scan()
    await settle(service)
    const state = service.scanState()
    assert.equal(state.scanning, false)
    assert.equal(state.phase, 'done')
    assert.ok(state.warningCodes.includes('entry_unreadable'), `应暴露 entry_unreadable，实际 ${JSON.stringify(state.warningCodes)}`)

    const after = service.list()
    const insideAfter = after.find(model => model.id === insideBefore.id)
    assert.ok(insideAfter, '不可读子目录里的旧模型不能被从档案里抹掉')
    assert.equal(insideAfter.available, true, '不可读子目录里的旧模型不能被标成 available:false')
    assert.equal(after.filter(model => model.name === 'keep.safetensors').length, 1)
    assert.ok(after.filter(model => model.available === true).length >= 2, '已入库模型必须全部保持可用')
    // 关键回归：旧实现在这里会写 1 条假 missing 历史。
    assert.deepEqual(missingEvents(path.join(root, 'models.sqlite')), [], '容忍告警时不得写 missing 历史')
  } finally {
    if (restore) restore()
    service.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('不可读子目录只走列目录（无后台哈希）时同样不写 missing 历史', async () => {
  const root = tempRoot()
  const baseDir = path.join(root, 'models', 'base')
  const lockedDir = path.join(baseDir, 'locked')
  fs.mkdirSync(lockedDir, {recursive: true})
  writeModel(baseDir, 'keep.safetensors', 3201)
  writeModel(baseDir, path.join('locked', 'inside.safetensors'), 3202)
  const service = createModelService({root, roots: {base: [baseDir]}})
  let restore = null
  try {
    await service.scan()
    await settle(service)
    const insideBefore = service.list().find(model => model.name === 'locked/inside.safetensors')
    assert.ok(insideBefore)

    restore = makeUnreadable(lockedDir)
    if (!restore) {
      t.skip('当前平台无法设置不可读目录，跳过 ACL 复现')
      return
    }
    // 再扫一次：这次所有文件都命中指纹缓存，没有待哈希文件（对照组）。
    await service.scan()
    await settle(service)
    assert.deepEqual(service.scanState().warningCodes, ['entry_unreadable'])
    const insideAfter = service.list().find(model => model.id === insideBefore.id)
    assert.equal(insideAfter.available, true, '对照组：无待哈希时也必须保持可用')
    assert.deepEqual(missingEvents(path.join(root, 'models.sqlite')), [])
  } finally {
    if (restore) restore()
    service.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('文件真的被删除（ENOENT）时仍然如实标 missing：收尾规则没有放宽真实删除', async () => {
  const root = tempRoot()
  const baseDir = path.join(root, 'models', 'base')
  const goneFile = writeModel(baseDir, 'gone.safetensors', 3301)
  writeModel(baseDir, 'keep.safetensors', 3302)
  const service = createModelService({root, roots: {base: [baseDir]}})
  try {
    await service.scan()
    await settle(service)
    assert.ok(service.list().every(model => model.available === true))

    fs.rmSync(goneFile)
    await service.scan()
    await settle(service)
    const models = service.list()
    const gone = models.find(model => model.name === 'gone.safetensors')
    assert.ok(!gone || gone.available === false, '被真删的文件必须转为不可用')
    const keep = models.find(model => model.name === 'keep.safetensors')
    assert.equal(keep.available, true)
    const missing = missingEvents(path.join(root, 'models.sqlite'))
    assert.equal(missing.length, 1, '真实删除仍必须记 1 条 missing 历史')
    assert.deepEqual(service.scanState().warningCodes, [], '真实删除不应产生告警码')
  } finally {
    service.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})
