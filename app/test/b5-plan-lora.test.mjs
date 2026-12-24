// B-01 / B-07 / B-08 / B-09 / B-10 的真实入口回归：全部通过真实 studio 实例
// （注入假模型目录与假像素检查器），不复制内部函数、不伪造 safeError 之类的依赖。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {studio} from '../studio.js'
import {applyRatioDefaults} from '../../server/mcp-server.mjs'
import {bindSelection} from '../lib/p2-binding.mjs'
import {FAMILY_STEP_PROFILE} from '../lib/b2-lora-adapt.mjs'
import {classifyModels} from '../lib/family-catalog.mjs'
import {crossSceneRecallWeight, graphAcceleration} from '../lib/b3-plan.mjs'
import {removeFileSync} from '../lib/fs-remove.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(APP_ROOT, '..')
const PRESETS = path.join(REPO_ROOT, 'presets', 'workflows')
const readText = file => fs.readFileSync(file, 'utf8')
const hash = value => createHash('sha256').update(String(value)).digest('hex')

// ---------------------------------------------------------------------------
// 真实的 64x64 PNG / 遮罩：局部编辑必须能通过受信来源与像素检查。
// ---------------------------------------------------------------------------
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1)
    table[index] = value >>> 0
  }
  return table
})()

function crc32(buffer) {
  let value = 0xffffffff
  for (const byte of buffer) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const name = Buffer.from(type, 'ascii')
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  name.copy(out, 4)
  data.copy(out, 8)
  out.writeUInt32BE(crc32(Buffer.concat([name, data])), 8 + data.length)
  return out
}

function makePng(width, height) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const rows = []
  for (let y = 0; y < height; y += 1) {
    rows.push(Buffer.from([0]))
    for (let x = 0; x < width; x += 1) rows.push(Buffer.from([120, (x + y) % 200, 60]))
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const LOCAL_EDIT_SIZE = 64
const IMAGE_DIGEST = 'a'.repeat(64)
const MASK_DIGEST = 'b'.repeat(64)

// ---------------------------------------------------------------------------
// 假模型服务：与真实服务一样把锁定选择交给 bindSelection，不做别的判断。
// ---------------------------------------------------------------------------
function presetModels() {
  // 每个真实文件名只有一份档案（与真实扫描一致）：不按系列伪造同名 CLIP/VAE。
  // 系列必须由真实 classifyModels 从文件名判定；CLIP/VAE 跨系列共享时
  // 由 bindArchitectureModels 的共享规则负责绑定，而不是在测试里改标签。
  const seen = new Set()
  const rows = []
  for (const file of fs.readdirSync(PRESETS)) {
    if (!file.endsWith('.json') || file.endsWith('.schema.json') || file.endsWith('.meta.json')) continue
    const parsed = JSON.parse(readText(path.join(PRESETS, file)))
    const graph = parsed.workflow ?? parsed
    for (const node of Object.values(graph)) {
      if (!node?.inputs) continue
      for (const key of ['unet_name', 'ckpt_name', 'clip_name', 'vae_name', 'lora_name']) {
        const raw = node.inputs[key]
        if (typeof raw !== 'string' || !raw || /^none$/i.test(raw)) continue
        // 真实扫描写入档案的是规范化后的名字（反斜杠→斜杠）：预置里同一个
        // 文件会以 `krea2\\name` 与 `krea2/name` 两种写法出现，不能算两份档案。
        const name = raw.replaceAll('\\', '/')
        if (seen.has(name)) continue
        seen.add(name)
        rows.push({
          id: hash(name),
          name,
          kind: key === 'lora_name' ? 'lora' : 'base',
          available: true,
          tags: [],
          triggerWords: [],
          source: 'metadata',
        })
      }
    }
  }
  return classifyModels(rows)
}

// 某（些）模板实际引用的底模/CLIP/VAE 名字（不含 LoRA）。用于构造"只装了这一个
// 系列要用的组件"的模型库——真实分类下 CLIP/VAE 会归到共享的 qwen/flux 系列，
// 不能再用 `model.family === 'moss'` 过滤（那样会把共享 CLIP/VAE 也删掉）。
function templateComponents(...files) {
  const names = new Set()
  for (const file of files) {
    const parsed = JSON.parse(readText(path.join(PRESETS, file)))
    const graph = parsed.workflow ?? parsed
    for (const node of Object.values(graph)) {
      if (!node?.inputs) continue
      for (const key of ['unet_name', 'ckpt_name', 'clip_name', 'vae_name']) {
        const raw = node.inputs[key]
        if (typeof raw === 'string' && raw && !/^none$/i.test(raw)) {
          names.add(raw.replaceAll('\\', '/').toLowerCase())
        }
      }
    }
  }
  return names
}

function componentModels(models, ...files) {
  const wanted = templateComponents(...files)
  return models.filter(model => model.kind !== 'lora'
    && wanted.has(model.name.replaceAll('\\', '/').toLowerCase()))
}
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

function mountStudio({models}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b5-'))
  fs.mkdirSync(path.join(root, 'workflows'), {recursive: true})
  for (const file of fs.readdirSync(PRESETS)) {
    const source = path.join(PRESETS, file)
    if (fs.statSync(source).isFile()) fs.copyFileSync(source, path.join(root, 'workflows', file))
  }
  const pixelExecutor = {
    // 只返回像素检查结果；真正的合成在 execute 里，准备阶段不需要。
    inspectPixelInputs: () => ({
      width: LOCAL_EDIT_SIZE,
      height: LOCAL_EDIT_SIZE,
      imageDigest: IMAGE_DIGEST,
      maskDigest: MASK_DIGEST,
    }),
    attachPixelComposite: ({workflow}) => ({workflow, record: {strategy: 'pixel_composite'}}),
  }
  const app = studio({
    root, models: modelService(models), client: null, service: null, gallery: false, pixelExecutor,
  })
  return {app, root}
}

function closeStudio(app, root) {
  try { app.close() } catch {}
  fs.rmSync(root, {recursive: true, force: true})
}

// 局部编辑原图与遮罩都登记在 local-masks 下：readRegisteredMask 优先读取它，
// 所以 source:'reference' 能通过受信校验，无需另建参考图库。
function localEditRequest(root) {
  fs.mkdirSync(path.join(root, 'local-masks'), {recursive: true})
  const image = makePng(LOCAL_EDIT_SIZE, LOCAL_EDIT_SIZE)
  const mask = makePng(LOCAL_EDIT_SIZE, LOCAL_EDIT_SIZE)
  const imageId = createHash('sha256').update(image).digest('hex') + '.png'
  const maskId = createHash('sha256').update(mask).digest('hex') + '.png'
  fs.writeFileSync(path.join(root, 'local-masks', imageId), image)
  fs.writeFileSync(path.join(root, 'local-masks', maskId), mask)
  return {
    project: 'studio',
    kind: 'local-edit',
    prompt: '把画面里的猫换成一只狗',
    editSource: {source: 'reference', id: imageId},
    mask: {source: 'reference', id: maskId, polarity: 'white_edit'},
  }
}

const loraNodes = workflow => Object.values(workflow)
  .filter(node => node?.class_type === 'LoraLoader')

// a) B-01：不传 family 的局部改图必须按 Qwen → FIBO2 → Krea2 → MOSS 落到真实系列。
test('B-01 局部改图不传 family 时按本机可用系列顺序解析，不再报 local_edit_family_required', () => {
  // 真实分类下 CLIP/VAE 是跨系列共享组件（归 qwen/flux），所以"某系列不可用"
  // 用移除该系列模板来表达，而不是按 model.family 过滤（那会把共享组件也删掉）。
  const all = presetModels()
  const cases = [
    {label: '四系列都可用', drop: [], family: 'qwen'},
    {label: '没有 Qwen 模板', drop: ['studio23-qwen.json'], family: 'fibo2'},
    {label: '只剩 Krea2 / MOSS', drop: ['studio23-qwen.json', 'studio23-fibo2.json'], family: 'krea2'},
    // Krea2 还有第二个模板 k2基础-文生图.json，要一起拿掉才等于"本机没有 Krea2 模板"。
    {label: '只剩 MOSS', drop: ['studio23-qwen.json', 'studio23-fibo2.json', 'studio23-krea2.json', 'k2基础-文生图.json'], family: 'moss'},
  ]
  for (const row of cases) {
    const {app, root} = mountStudio({models: all})
    try {
      for (const file of row.drop) {
        // 文件名含中文，不能用 fs.rmSync（见 lib/fs-remove.mjs）。
        removeFileSync(path.join(root, 'workflows', file), {force: true})
      }
      const plan = app.prepare(localEditRequest(root))
      assert.notEqual(plan.ok, false, `${row.label}：prepare 不应返回阻塞结果`)
      assert.equal(plan.family, row.family, `${row.label} 默认系列`)
      assert.equal(plan.localEdit.family, row.family, `${row.label} localEdit 系列`)
      assert.ok(!(plan.blockers ?? []).some(item => item.code === 'local_edit_family_required'), row.label)
    } finally {
      closeStudio(app, root)
    }
  }
})

// b) B-07：krea2 只有受保护加速节点时，1 个普通 LoRA 也必须真正写进提交图。
test('B-07 studio23-krea2 上 1 个普通 LoRA 与受保护加速件同时写入提交图', () => {
  const models = presetModels()
  const base = models.find(model => model.family === 'krea2' && model.kind === 'base'
    && /krea2_turbo_int8/i.test(model.name))
  assert.ok(base, '预置 Krea2 底模应在模型集里')
  const extra = {
    id: hash('krea2\0krea2/style_extra.safetensors'),
    name: 'krea2/style_extra.safetensors',
    kind: 'lora',
    family: 'krea2',
    available: true,
  }
  models.push(extra)
  const {app, root} = mountStudio({models})
  try {
    const body = {
      prompt: '一只猫在窗台上',
      project: 'studio',
      count: 1,
      workflow: 'studio23-krea2',
      modelSelection: {baseId: base.id, loras: [{id: extra.id, strength: 0.8}]},
    }
    const plan = app.prepare(body)
    // 旧实现会吞掉 insufficient_slots 并静默回退 modelSelection:null。
    assert.ok(plan.modelSelection, '锁定选择不能被静默丢弃')
    assert.equal(plan.modelSelection.baseId, base.id)
    assert.deepEqual(plan.modelSelection.loras, [{id: extra.id, strength: 0.8}])
    const preview = app.preflight({...body, id: 'studio23-krea2', hash: plan.hash})
    const loras = loraNodes(preview.workflow)
    const names = loras.map(node => node.inputs.lora_name)
    assert.equal(loras.length, 2, '受保护加速件 + 普通 LoRA 共 2 个节点')
    assert.ok(names.includes('krea2/style_extra.safetensors'), '普通 LoRA 必须写进提交图')
    assert.ok(names.some(name => /krea2_turbo_4step/i.test(name)), '受保护加速件必须保留')
    // 原生链必须是 model/clip 双线串联：普通 LoRA 的 model 与 clip 都接自加速件。
    const ordinary = loras.find(node => node.inputs.lora_name === 'krea2/style_extra.safetensors')
    const accelerator = loras.find(node => node !== ordinary)
    const acceleratorId = Object.keys(preview.workflow)
      .find(key => preview.workflow[key] === accelerator)
    assert.equal(String(ordinary.inputs.model[0]), acceleratorId, '普通 LoRA 的 model 必须接自加速件')
    assert.equal(ordinary.inputs.model[1], 0)
    assert.equal(ordinary.inputs.clip[1], 1)
  } finally {
    closeStudio(app, root)
  }
})

// c) B-07：loras:[] 只清普通 LoRA；步数/加速/签名按最终提交图重算。
test('B-07 studio23-krea2 传 loras:[] 保留受保护加速件，并按真实提交图重算步数与签名', () => {
  const models = presetModels()
  const {app, root} = mountStudio({models})
  try {
    const body = {prompt: '一只猫在窗台上', project: 'studio', count: 1, workflow: 'studio23-krea2', loras: []}
    const plan = app.prepare(body)
    assert.equal(plan.accelerated, true)
    assert.equal(plan.steps, FAMILY_STEP_PROFILE.krea2.accelerated)
    assert.match(plan.acceleration, /Turbo|加速/)
    assert.match(plan.planSignature, /\|accel\|/)

    const preview = app.preflight({...body, id: 'studio23-krea2', hash: plan.hash})
    const loras = loraNodes(preview.workflow)
    assert.equal(loras.length, 1, '受保护加速件不能被 loras:[] 删除')
    assert.match(loras[0].inputs.lora_name, /krea2_turbo_4step/i)
    // 计划里的加速结论必须来自最终图，而不是适配前的静态模板结论。
    const state = graphAcceleration({workflow: preview.workflow, models})
    assert.equal(state.accelerated, plan.accelerated)
    assert.equal(state.steps, plan.steps)
    const sampler = Object.values(preview.workflow).find(node => /KSampler/.test(node?.class_type ?? ''))
    assert.equal(sampler.inputs.steps, plan.steps, '步数必须等于真实 KSampler 步数')
  } finally {
    closeStudio(app, root)
  }
})

// d) B-08：缺加速 LoRA 时三种加速意图都要能准备，回退常规步数并标注降级。
test('B-08 缺加速件时 accel:auto/native/accel 仍可准备，回退常规步数并标注降级', () => {
  const models = componentModels(presetModels(), 'studio23-moss.json')
  assert.ok(!models.some(model => model.kind === 'lora'), '本用例只提供底模/CLIP/VAE')
  const {app, root} = mountStudio({models})
  try {
    for (const accel of ['auto', 'native', 'accel']) {
      const body = {prompt: '一只猫在沙发上', project: 'studio', count: 1, workflow: 'studio23-moss', accel}
      const plan = app.prepare(body)
      assert.equal(plan.accelerated, false, `accel=${accel} 没有加速件时不能宣称加速`)
      assert.equal(plan.steps, FAMILY_STEP_PROFILE.moss.regular, `accel=${accel} 步数回退常规`)
      assert.equal(plan.degraded, true, `accel=${accel} 必须标注降级`)
      assert.match(plan.acceleration, /加速件缺失/, accel)
      assert.match(plan.planSignature, /\|plain\|/, accel)

      const preview = app.preflight({...body, id: 'studio23-moss', hash: plan.hash})
      assert.equal(loraNodes(preview.workflow).length, 0, `accel=${accel} 缺失的加速节点必须剪掉`)
      const sampler = Object.values(preview.workflow).find(node => /KSampler/.test(node?.class_type ?? ''))
      assert.equal(sampler.inputs.steps, FAMILY_STEP_PROFILE.moss.regular, accel)
    }
    // accel 意图不指定工作流时也不能选到"加速件缺失"的模板再失败。
    for (const accel of ['native', 'accel']) {
      const picked = app.prepare({prompt: '一只猫在沙发上', project: 'studio', count: 1, family: 'moss', accel})
      assert.equal(picked.accelerated, false, `accel=${accel} 不选缺加速件的模板却宣称加速`)
      assert.equal(picked.steps, FAMILY_STEP_PROFILE.moss.regular, accel)
      assert.equal(picked.degraded, true, accel)
    }
    // 复核实测的复现：Krea2 只有底模/CLIP/VAE 时也必须成功（底模是 Turbo，
    // 因此这次是"按底模加速执行"，不再因为缺加速件报错）。
    const kreaModels = componentModels(presetModels(), 'studio23-krea2.json')
    const krea = mountStudio({models: kreaModels})
    try {
      const plan = krea.app.prepare({prompt: '一只猫在沙发上', project: 'studio', count: 1, workflow: 'studio23-krea2', accel: 'native'})
      assert.equal(plan.degraded, true)
      assert.equal(plan.accelerated, true)
      assert.equal(plan.steps, FAMILY_STEP_PROFILE.krea2.accelerated)
      const preview = krea.app.preflight({prompt: '一只猫在沙发上', project: 'studio', count: 1, id: 'studio23-krea2', hash: plan.hash})
      assert.equal(loraNodes(preview.workflow).length, 0, '缺失加速节点已剪掉')
    } finally {
      closeStudio(krea.app, krea.root)
    }
  } finally {
    closeStudio(app, root)
  }
})

// e) B-09：reported:0 不能被词面重叠抬高；反例永不放宽；泛词与词边界收窄。
test('B-09 crossSceneRecallWeight 尊重 reported:0 与反例，英文词按整词匹配', () => {
  // 词面重叠 0.67，但已核验报告值是 0：低相关就是低相关。
  assert.equal(crossSceneRecallWeight({
    prompt: '赛博朋克婚礼', sourcePrompt: '赛博朋克汽车', reported: 0,
  }), 0)
  // 未核验（无 reported）时，词面重叠仍可直接过门槛。
  assert.ok(crossSceneRecallWeight({prompt: '赛博朋克婚礼', sourcePrompt: '赛博朋克汽车'}) >= 0.45)
  // 报告值低于门槛时，正例与反例都回到 0。
  assert.equal(crossSceneRecallWeight({
    prompt: '赛博朋克婚礼', sourcePrompt: '赛博朋克汽车', reported: 0.2,
  }), 0)
  // 同画风跨场景：正例放宽，反例维持严格（不会把弱相关失败作品拉进全局黑名单）。
  const relaxed = {prompt: 'watercolor wedding bride', sourcePrompt: 'watercolor car engine'}
  assert.ok(crossSceneRecallWeight(relaxed) >= 0.45, String(crossSceneRecallWeight(relaxed)))
  assert.equal(crossSceneRecallWeight({...relaxed, negative: true}), 0)
  // 'oil painting' 整词与空格都命中。
  assert.ok(crossSceneRecallWeight({
    prompt: 'oil painting portrait of a cat', sourcePrompt: 'oil painting style car',
  }) >= 0.45)
  // 'pixel' 不能命中 'pixelate'。
  assert.equal(crossSceneRecallWeight({prompt: 'pixelate art cat', sourcePrompt: 'pixel art dog'}), 0)
  // portrait / film 这类泛词已从画风词表移除。
  assert.equal(crossSceneRecallWeight({
    prompt: 'portrait art cat wedding', sourcePrompt: 'portrait film car',
  }), 0)
})

// f) B-10：计划契约字段齐全，planSignature 是包含提示词与尺寸的执行签名。
test('B-10 计划暴露统一契约字段，执行签名随提示词/尺寸变化且同请求稳定', () => {
  const models = presetModels()
  const {app, root} = mountStudio({models})
  try {
    const base = {prompt: '一只猫在窗台上', project: 'studio', count: 1, width: 1024, height: 1024}
    const first = app.prepare(base)
    const again = app.prepare(base)
    const otherPrompt = app.prepare({...base, prompt: '一只狗在草地上'})
    const otherSize = app.prepare({...base, width: 768, height: 768})

    for (const key of ['workflow', 'family', 'steps', 'accelerated', 'acceleration', 'planSignature']) {
      assert.ok(Object.hasOwn(first, key), `计划必须暴露 ${key}`)
    }
    assert.equal(typeof first.workflow, 'string')
    assert.equal(typeof first.family, 'string')
    assert.equal(typeof first.accelerated, 'boolean')
    assert.equal(typeof first.planSignature, 'string')
    assert.equal(first.planSignature, again.planSignature, '同一请求签名必须稳定')
    assert.notEqual(first.planSignature, otherPrompt.planSignature, '提示词必须进入签名')
    assert.notEqual(first.planSignature, otherSize.planSignature, '尺寸必须进入签名')

    // 跨入口一致性：网页 /plan 与 MCP studio_plan 走同一条 prepare。
    // 网页按显式尺寸提交，MCP 用 ratio 补齐到同一个尺寸——两边必须是同一份执行方案。
    // 这里不塞 id/hash 之类的内部答案：签名、步数、模板、系列全部由请求本身决定。
    const webBody = {...base, session: 'web-session', source: 'create'}
    const mcpBody = {
      ...applyRatioDefaults({prompt: base.prompt, project: 'studio', count: 1, ratio: '1:1'}),
      session: 'mcp-session', sessionId: 'mcp-session',
    }
    const webPlan = app.prepare(webBody)
    const mcpPlan = app.prepare(mcpBody)
    assert.equal(mcpPlan.planSignature, webPlan.planSignature, '网页与 MCP 同参必须同一签名')
    assert.equal(mcpPlan.workflow, webPlan.workflow)
    assert.equal(mcpPlan.family, webPlan.family)
    assert.equal(mcpPlan.steps, webPlan.steps)
    assert.equal(mcpPlan.accelerated, webPlan.accelerated)

    // preflight 的真实用途是复核“已存方案”——用 planId 重新解析，签名不变。
    const stored = app.preflight({planId: webPlan.planId, project: 'studio', session: 'web-session'})
    assert.equal(stored.planSignature, webPlan.planSignature)
  } finally {
    closeStudio(app, root)
  }
})

// 附加：冷启动 / 历史单 LoRA 也必须真的写进执行图（旧实现会被 insufficient_slots 吞掉）。
test('B-07 冷启动 / 历史单 LoRA 在 studio23-krea2 上也真的进入执行图', () => {
  const models = presetModels()
  const pickup = {
    id: hash('krea2\0krea2/film_grain_35mm.safetensors'),
    name: 'krea2/film_grain_35mm.safetensors',
    kind: 'lora',
    family: 'krea2',
    available: true,
  }
  models.push(pickup)
  const {app, root} = mountStudio({models})
  try {
    const plan = app.prepare({prompt: 'film grain 胶片质感的猫', project: 'studio', count: 1, family: 'krea2'})
    assert.ok(plan.modelSelection, '冷启动推荐必须写进计划，而不是被槽位错误吞掉')
    assert.ok(plan.modelSelection.loras.some(item => item.id === pickup.id))

    // start() 用保存的计划重新 composePlan，preflight(planId) 是同一路径。
    const preview = app.preflight({planId: plan.planId, project: 'studio'})
    const names = loraNodes(preview.workflow).map(node => node.inputs.lora_name)
    assert.ok(names.includes('krea2/film_grain_35mm.safetensors'), '执行图必须真的带上这个普通 LoRA')
    assert.ok(names.some(name => /krea2_turbo_4step/i.test(name)), '受保护加速件仍在')
  } finally {
    closeStudio(app, root)
  }
})

// 附加：只配一类模型目录（B-04.3 调用侧）不应关闭模型服务。
test('B-04.3 只配 base 或只配 lora 目录时模型服务仍然启用', () => {
  // 模型服务启用与否有可观察差别：启用后空档案会拒绝规划（没有可用底模），
  // 完全没配置目录时则沿用模板默认参数、不要求模型档案。
  const mountDisk = roots => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b5-roots-'))
    fs.mkdirSync(path.join(root, 'workflows'), {recursive: true})
    for (const file of fs.readdirSync(PRESETS)) {
      const source = path.join(PRESETS, file)
      if (fs.statSync(source).isFile()) fs.copyFileSync(source, path.join(root, 'workflows', file))
    }
    if (roots) {
      fs.mkdirSync(path.join(root, 'model-dir'), {recursive: true})
      fs.writeFileSync(path.join(root, 'model-roots.json'), JSON.stringify(roots))
    }
    return {app: studio({root, client: null, service: null, gallery: false}), root}
  }
  for (const roots of [{base: ['./model-dir'], lora: []}, {base: [], lora: ['./model-dir']}]) {
    const {app, root} = mountDisk(roots)
    try {
      assert.throws(() => app.prepare({prompt: '一只猫', project: 'studio', count: 1}), /底模/,
        `${JSON.stringify(roots)} 应视为已启用模型服务`)
    } finally {
      closeStudio(app, root)
    }
  }
  const {app, root} = mountDisk(null)
  try {
    const plan = app.prepare({prompt: '一只猫', project: 'studio', count: 1})
    assert.equal(Boolean(plan.modelProtocol), false, '完全没有目录配置时模型服务保持关闭')
    assert.equal(typeof plan.workflow, 'string')
  } finally {
    closeStudio(app, root)
  }
})
