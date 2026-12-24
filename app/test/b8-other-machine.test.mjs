// "别人的机器"回归：文件名、量化版本、放哪个目录都和作者不一样时，仍然能出第一张图。
//
// 其余测试的模型档案都取自 presets 里引用的文件名，等于只覆盖作者自己的机器；
// 这里用社区常见的官方文件名，再混进无关模型，检查的是最终真正提交的那张图：
// 图里引用的每个文件都必须是这台机器上有的，步数也必须配得上最终的底模。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {studio} from '../studio.js'
import {applyVariables, hashWorkflow} from '../engine/workflow.js'
import {bindSelection} from '../lib/p2-binding.mjs'
import {classifyModels} from '../lib/family-catalog.mjs'
import {loadUi} from './ui-harness.mjs'
import {adaptWorkflow, comfyComponents, componentSignature, isTurboBaseName, localizeTemplate, modelRoleOfName} from '../lib/b2-lora-adapt.mjs'

const PRESETS = path.resolve(import.meta.dirname, '..', '..', 'presets', 'workflows')
const idOf = name => createHash('sha256').update(name).digest('hex')
const row = kind => name => ({id: idOf(name), name, kind, family: 'unknown', available: true, tags: [], triggerWords: [], source: 'metadata'})

const KREA_TURBO = 'krea2_turbo_fp8_scaled.safetensors'
const QWEN = 'qwen_image_2.1_int8_convrot.safetensors'
const QWEN_TURBO = 'qwen_image_2.1_turbo_int8_convrot.safetensors'
const MOSS = 'moss_image_sft_int8_convrot.safetensors'
const WATERCOLOR = 'krea2_softwatercolor.safetensors'
const QWEN_STYLE = 'qwen_image_watercolor.safetensors'
const UNRELATED = ['anima-turbo-v1.1.safetensors', 'minimax_h3_ref2va_pruned_int8_convrot.safetensors']

const COMMUNITY = {
  bases: [KREA_TURBO, QWEN, QWEN_TURBO, MOSS, ...UNRELATED],
  loras: [WATERCOLOR, QWEN_STYLE, 'Mrpopo anime full potential.safetensors'],
  clip: [
    'qwen3.5_9b_int8_convrot.safetensors',
    'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
    'qwen3vl_4b_fp8_scaled.safetensors',
    'qwen3vl_8b_int8_convrot.safetensors',
    'qwen_3_06b_base.safetensors',
  ],
  vae: [
    'flux2-vae.safetensors',
    'flux2-vae_small.safetensors',
    'minimax_h3_video_vae_fp16.safetensors',
    'qwen_image_2.1_vae_bf16.safetensors',
    'qwen_image_vae.safetensors',
  ],
}
const EXPECTED = {
  krea2: {clip: 'qwen3vl_4b_fp8_scaled.safetensors', vae: 'qwen_image_vae.safetensors'},
  moss: {clip: 'qwen3.5_9b_int8_convrot.safetensors', vae: 'flux2-vae.safetensors'},
  qwen: {clip: 'qwen3vl_8b_int8_convrot.safetensors', vae: 'qwen_image_2.1_vae_bf16.safetensors'},
}

function objectInfo({clip, vae}) {
  return {
    CLIPLoader: {input: {required: {clip_name: [clip], type: [['krea2']]}}},
    VAELoader: {input: {required: {vae_name: ['COMBO', {options: vae}]}}},
  }
}

/** comfy=false 表示 ComfyUI 没连上；registerComponents 表示用户把编码器目录也登记成了模型目录。 */
async function machine(t, {comfy = true, registerComponents = false, client = {}, service = null, ...files} = {}) {
  const box = {...COMMUNITY, ...files}
  const models = classifyModels([
    ...[...box.bases, ...(registerComponents ? [...box.clip, ...box.vae] : [])].map(row('base')),
    ...box.loras.map(row('lora')),
  ])
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b8-'))
  fs.mkdirSync(path.join(root, 'workflows'))
  for (const file of fs.readdirSync(PRESETS)) fs.copyFileSync(path.join(PRESETS, file), path.join(root, 'workflows', file))
  const app = studio({
    root, gallery: false, service,
    client: {objectInfo: async () => {
      if (!comfy) throw Error('offline')
      return objectInfo(box)
    }, ...client},
    models: {
      list: () => models,
      scan: async () => ({models, warnings: []}),
      choose({graph, selection}) {
        if (!selection) return {graph, selection: null, changes: [], reasons: ['未锁定模型选择']}
        const bound = bindSelection({graph, models, selection})
        return {graph: bound.graph, selection, changes: bound.changes, reasons: ['按锁定选择绑定']}
      },
      close() {},
    },
  })
  t.after(() => app.close())
  await app.refreshLoaderFiles()

  function submit(input) {
    const plan = app.prepare({project: 'studio', count: 1, session: 's', ...input})
    const ready = app.preflight({session: 's', planId: plan.planId})
    // 与引擎提交时同一个函数：槽位默认值也会写进图，只看 ready.workflow 会漏掉覆盖。
    const graph = applyVariables(ready.workflow, ready.slots, ready.args).workflow
    const nodes = Object.values(graph)
    const field = (type, key) => nodes.filter(node => node.class_type === type).map(node => node.inputs[key])
    const image = {
      plan,
      family: plan.family,
      base: field('UNETLoader', 'unet_name')[0],
      clip: field('CLIPLoader', 'clip_name')[0],
      vae: field('VAELoader', 'vae_name')[0],
      loras: field('LoraLoader', 'lora_name'),
      steps: field('KSampler', 'steps')[0],
    }
    image.cfg = field('KSampler', 'cfg')[0]
    const has = (list, name, what) => assert.ok(list.includes(name), `提交了本机没有的${what}：${name}`)
    has(box.bases, image.base, '底模')
    has(box.clip, image.clip, '文本编码器')
    has(box.vae, image.vae, ' VAE')
    for (const name of image.loras) has(box.loras, name, ' LoRA')
    assert.equal(plan.steps, image.steps, '计划里写的步数必须等于真正提交的步数')
    return image
  }
  return {app, submit, root}
}

const pick = ({base, clip, vae, loras, steps}) => ({base, clip, vae, loras, steps})

test('只登记底模和 LoRA 目录：三个系列都能出图，编码器与 VAE 各归各位', async t => {
  const {submit} = await machine(t)
  assert.deepEqual(pick(submit({prompt: '雨夜书店门口撑伞的少女', family: 'krea2'})),
    {base: KREA_TURBO, ...EXPECTED.krea2, loras: [], steps: 4})
  assert.deepEqual(pick(submit({prompt: '窗边人像', family: 'moss'})),
    {base: MOSS, ...EXPECTED.moss, loras: [], steps: 24})
  assert.deepEqual(pick(submit({prompt: '雪山湖泊', family: 'qwen'})),
    {base: QWEN, ...EXPECTED.qwen, loras: [], steps: 20})
})

test('不指定系列也能直接出图，不会选到无关模型', async t => {
  const {submit} = await machine(t)
  for (const prompt of ['一只猫在窗台上', '清晨雪山湖泊，冷蓝电影感旅行海报', '电影感胶片写实人像，窗边柔光', '动漫少女插画']) {
    const image = submit({prompt})
    assert.ok(!UNRELATED.includes(image.base), prompt)
    assert.deepEqual({clip: image.clip, vae: image.vae}, EXPECTED[image.family], prompt)
  }
})

test('锁定底模或带上 LoRA 后，步数、编码器和 VAE 不会退回模板里作者的值', async t => {
  const {submit} = await machine(t)
  const lock = (base, ...loras) => ({modelSelection: {baseId: idOf(base), loras: loras.map(name => ({id: idOf(name), strength: 0.8}))}})
  const cases = [
    ['qwen', QWEN, [], 20],
    ['qwen', QWEN, [QWEN_STYLE], 20],
    ['qwen', QWEN_TURBO, [], 4],
    ['qwen', QWEN_TURBO, [QWEN_STYLE], 4],
    ['krea2', KREA_TURBO, [WATERCOLOR], 4],
    ['moss', MOSS, [], 24],
  ]
  for (const [family, base, loras, steps] of cases) {
    const image = submit({prompt: '街角', family, ...lock(base, ...loras)})
    assert.deepEqual(pick(image), {base, ...EXPECTED[family], loras, steps}, `${base} + ${loras}`)
    // 说明必须和实际一致：不能写着"回退到 20 步"却提交 4 步。
    const claims = image.plan.modelReasons.join(' ')
    if (steps === 4) assert.doesNotMatch(claims, /回退/)
  }
})

test('需求里点名画风、自动配上 LoRA 时，普通版 Qwen 仍是 20 步', async t => {
  const {submit} = await machine(t)
  const image = submit({prompt: 'watercolor 风格的海边小镇', family: 'qwen'})
  assert.deepEqual(image.loras, [QWEN_STYLE], '前提：冷启动确实选上了 LoRA')
  assert.deepEqual(pick(image), {base: QWEN, ...EXPECTED.qwen, loras: [QWEN_STYLE], steps: 20})
})

test('显式指定的步数在锁定底模时同样生效', async t => {
  const {submit} = await machine(t)
  assert.equal(submit({prompt: '街角', family: 'qwen', steps: 12, modelSelection: {baseId: idOf(QWEN), loras: []}}).steps, 12)
})

test('同系列只有 Turbo 底模时直接使用，不再报"没有可用底模"', async t => {
  // Krea2 模板本来就是"Turbo 底模 + 4 步 LoRA"：装了就保留，没装就去掉，都是 4 步。
  const accelerator = 'krea2/krea2_turbo_4step_rank_64_lora_comfyui.safetensors'
  for (const loras of [[], [accelerator]]) {
    const {submit} = await machine(t, {bases: [KREA_TURBO], loras})
    assert.deepEqual(pick(submit({prompt: '一只猫'})), {base: KREA_TURBO, ...EXPECTED.krea2, loras, steps: 4})
  }
  // MOSS 模板的原底模是普通版：换成 Turbo 后加速 LoRA 就是重复的，装没装都去掉。
  const turbo = 'moss_image_turbo_int8_convrot.safetensors'
  for (const loras of [[], ['moss/moss_image_8_steps_lora.safetensors']]) {
    const {submit} = await machine(t, {bases: [turbo], loras})
    const moss = submit({prompt: '一只猫', family: 'moss'})
    assert.deepEqual(pick(moss), {base: turbo, ...EXPECTED.moss, loras: [], steps: 8})
    assert.equal(moss.cfg, 1, 'Turbo 底模不提高 CFG')
  }
})

test('同系列有多个底模：没装加速 LoRA 时选与模板同类的，改图专用的不拿来文生图，且网页与提交一致', async t => {
  const raw = 'krea2_raw_fp8_scaled.safetensors'
  const cases = [
    ['studio23-krea2', {bases: [raw, KREA_TURBO], loras: []}, KREA_TURBO, 4],
    ['studio23-qwen', {bases: ['qwen_image_edit_2511_fp8.safetensors', QWEN_TURBO, 'qwen_image_2.1_fp8.safetensors'], loras: []}, 'qwen_image_2.1_fp8.safetensors', 20],
    ['studio23-moss', {bases: ['moss_image_turbo_fp8.safetensors', MOSS, 'moss_realmix_v1.safetensors'], loras: []}, MOSS, 24],
  ]
  for (const [workflow, box, base, steps] of cases) {
    const {app, submit} = await machine(t, box)
    const image = submit({prompt: '街角', family: workflow.slice(9)})
    assert.deepEqual([image.base, image.steps], [base, steps], workflow)
    const profile = app.c2Profiles().find(item => item.id === workflow && item.baseId === idOf(base))
    assert.equal(profile?.steps, steps, `${workflow} 网页档案应列出同一个底模与步数`)
  }
})

test('MOSS 不加速时用正常 CFG，加速时保持 1', async t => {
  assert.equal((await machine(t)).submit({prompt: '一只猫', family: 'moss'}).cfg, 2.5)
  const fast = await machine(t, {loras: ['moss/moss_image_8_steps_lora.safetensors']})
  assert.equal(fast.submit({prompt: '一只猫', family: 'moss'}).cfg, 1)
})

test('加速 LoRA 在本机、只是换了子目录：继续使用，保持加速步数', async t => {
  const accelerator = 'moss_image_8_steps_lora.safetensors'
  const {submit} = await machine(t, {loras: [accelerator]})
  assert.deepEqual(pick(submit({prompt: '一只猫', family: 'moss'})), {base: MOSS, ...EXPECTED.moss, loras: [accelerator], steps: 8})
})

test('ComfyUI 没连上时退回已登记的目录；登记的文件里没有合适的就报缺失，并说清要哪个型号', async t => {
  const registered = await machine(t, {comfy: false, registerComponents: true})
  assert.deepEqual(pick(registered.submit({prompt: '一只猫', family: 'krea2'})),
    {base: KREA_TURBO, ...EXPECTED.krea2, loras: [], steps: 4})

  const wrong = await machine(t, {comfy: false, registerComponents: true, clip: ['qwen3vl_8b_int8_convrot.safetensors']})
  assert.throws(() => wrong.submit({prompt: '一只猫', family: 'krea2'}), error => {
    assert.match(error.message, /缺少文本编码器/)
    assert.match(error.message, /需要 Qwen3-VL 4B/)
    assert.match(error.message, /启动 ComfyUI/)
    return true
  })
})

test('先规划、后启动 ComfyUI：不拦规划，提交前按它的可选列表换成本机文件', async t => {
  const sent = []
  let online = false
  // Windows 上子文件夹里的文件，ComfyUI 用反斜杠报告，提交时必须一字不差。
  const clip = ['krea2\\qwen3vl_4b_fp8_scaled.safetensors', 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors']
  const box = {clip, vae: ['qwen\\qwen_image_vae.safetensors']}
  const run = async (files, input) => {
    online = false
    sent.length = 0
    const {app} = await machine(t, {
      ...box,
      service: {ready: async () => { online = true }, status: async () => ({online})},
      client: {
        objectInfo: async () => {
          if (!online) throw Error('offline')
          const types = ['KSampler', 'CLIPTextEncode', 'SaveImage', 'UNETLoader', 'ModelSamplingAuraFlow', 'EmptyLatentImage', 'VAEDecode', 'LoraLoader']
          return {...Object.fromEntries(types.map(name => [name, {input: {required: {}}}])), ...objectInfo({...box, ...files})}
        },
        queuePrompt: async graph => { sent.push(graph); return {promptId: 'p', warnings: []} },
        history: async () => null,
      },
    })
    const plan = app.prepare({project: 'studio', count: 1, session: 's', prompt: '一只猫', family: 'krea2', ...input})
    app.start({session: 's', planId: plan.planId})
    const deadline = Date.now() + 8000
    while (!sent.length && !app.state().jobs[0]?.error && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
    return app.state().jobs[0]
  }
  for (const input of [{}, {modelSelection: {baseId: idOf(KREA_TURBO), loras: []}}]) {
    const job = await run({}, input)
    assert.equal(sent.length, 1, job?.error)
    const value = type => Object.values(sent[0]).find(node => node.class_type === type).inputs
    assert.equal(value('CLIPLoader').clip_name, box.clip[0])
    assert.equal(value('VAELoader').vae_name, box.vae[0])
  }
  // 启动后发现真的没有：说清楚缺什么，而不是把作者的文件名提交上去。
  const job = await run({clip: ['clip_l.safetensors']}, {})
  assert.equal(sent.length, 0)
  assert.match(job.error, /需要 Qwen3-VL 4B/)
})

test('用户自己命名的编码器和 VAE：登记在同一系列时仍可使用，认得出是别的型号的不行', async t => {
  const own = {comfy: false, registerComponents: true, clip: ['krea2_text_encoder_fp8.safetensors'], vae: ['krea2_vae.safetensors']}
  const image = (await machine(t, own)).submit({prompt: '一只猫', family: 'krea2'})
  assert.deepEqual([image.clip, image.vae], [own.clip[0], own.vae[0]])
  const wrong = await machine(t, {...own, clip: ['krea2_qwen3vl_8b.safetensors']})
  assert.throws(() => wrong.submit({prompt: '一只猫', family: 'krea2'}), /缺少文本编码器/)
})

test('旧的 JosiaLoraStack 模板里加速 LoRA 开着时，仍按加速步数提交', () => {
  const stack = {lora_count: 2, total_switch: true, lora_name_1: 'moss/moss_image_8_steps_lora.safetensors', lora_switch_1: true,
    strength_model_1: 1, strength_clip_1: 0, lora_name_2: 'None', lora_switch_2: false, strength_model_2: 1, strength_clip_2: 1}
  const adapt = inputs => adaptWorkflow({
    family: 'moss',
    workflow: {
      1: {class_type: 'UNETLoader', inputs: {unet_name: MOSS}},
      2: {class_type: 'JosiaLoraStack', inputs: {...stack, ...inputs, model: ['1', 0]}},
      3: {class_type: 'KSampler', inputs: {model: ['2', 0], steps: 8, cfg: 1}},
    },
    models: [{...row('base')(MOSS), family: 'moss'}, {...row('lora')(stack.lora_name_1), family: 'moss'}],
  }).workflow[3].inputs
  assert.deepEqual([adapt({}).steps, adapt({}).cfg], [8, 1])
  // 换成 MOSS Turbo 底模：重复的加速 LoRA 要真的关掉，槽位默认值不能又把它打开。
  const turbo = 'moss_image_turbo_fp8.safetensors'
  const local = localizeTemplate({
    family: 'moss', baseName: turbo,
    workflow: {1: {class_type: 'UNETLoader', inputs: {unet_name: MOSS}}, 2: {class_type: 'JosiaLoraStack', inputs: {...stack, model: ['1', 0]}}},
    slots: [{name: 'lora_switch_1', type: 'boolean', bind: '2.inputs.lora_switch_1', default: true}],
    models: [{...row('base')(turbo), family: 'moss'}, {...row('lora')(stack.lora_name_1), family: 'moss'}],
  })
  assert.equal(applyVariables(local.workflow, local.slots, {}).workflow[2].inputs.lora_switch_1, false)
  for (const off of [{total_switch: false}, {lora_switch_1: false}]) assert.deepEqual([adapt(off).steps, adapt(off).cfg], [24, 2.5])
})

test('去掉缺失的加速 LoRA 后节点编号被复用时，不会把缺失的文件名写回去', () => {
  const style = 'moss/my_style.safetensors'
  const lora = (name, from) => ({class_type: 'LoraLoader', inputs: {lora_name: name, strength_model: 1, strength_clip: 1, model: [from, 0], clip: [from === '1' ? '2' : from, from === '1' ? 0 : 1]}})
  const {workflow, slots} = localizeTemplate({
    family: 'moss',
    workflow: {
      1: {class_type: 'UNETLoader', inputs: {unet_name: MOSS}},
      2: {class_type: 'CLIPLoader', inputs: {clip_name: EXPECTED.moss.clip}},
      8: lora('moss/moss_image_8_steps_lora.safetensors', '1'),
      9: lora(style, '8'),
      5: {class_type: 'CLIPTextEncode', inputs: {text: '', clip: ['9', 1]}},
      6: {class_type: 'KSampler', inputs: {model: ['9', 0], positive: ['5', 0], negative: ['5', 0], steps: 8, cfg: 1}},
    },
    slots: ['8', '9'].map(id => ({name: `lora_name_${id}`, type: 'string', bind: `${id}.inputs.lora_name`, default: id === '8' ? 'moss/moss_image_8_steps_lora.safetensors' : style})),
    models: [{...row('base')(MOSS), family: 'moss'}, {...row('lora')(style), family: 'moss'}],
    components: {clip: [EXPECTED.moss.clip], vae: [EXPECTED.moss.vae]},
  })
  const submitted = Object.values(applyVariables(workflow, slots, {}).workflow).filter(node => node.class_type === 'LoraLoader')
  assert.deepEqual(submitted.map(node => node.inputs.lora_name), [style])
})

test('补上缺少的文件后立刻重试就能成功，不必等 ComfyUI 列表的缓存过期', async t => {
  let clip = ['qwen3vl_8b_int8_convrot.safetensors']
  let cached = null
  const client = {
    lastInfoWasCached: false,
    async objectInfo(refresh) {
      this.lastInfoWasCached = !refresh && cached !== null
      if (!this.lastInfoWasCached) cached = objectInfo({...COMMUNITY, clip})
      return cached
    },
  }
  const {app} = await machine(t, {client})
  const plan = () => app.withLoaderFiles(() => app.prepare({project: 'studio', count: 1, session: 's', prompt: '一只猫', family: 'krea2'}))
  await assert.rejects(plan, /需要 Qwen3-VL 4B/)
  clip = COMMUNITY.clip
  assert.equal((await plan()).family, 'krea2')
})

test('LoRA 名字里带 clip 不影响"ComfyUI 没启动也能先规划"', async t => {
  const {app} = await machine(t, {comfy: false, loras: ['krea2/clip_studio_paint_style.safetensors']})
  assert.equal(app.prepare({project: 'studio', count: 1, session: 's', prompt: '一只猫', family: 'krea2'}).family, 'krea2')
})

test('向量、重排、投影模型不会被当成文本编码器', async t => {
  for (const clip of [['Qwen3-VL-Embedding-8B.safetensors'], ['mmproj-Qwen3-VL-8B.gguf', 'Qwen3-VL-Reranker-8B.safetensors']]) {
    const {submit} = await machine(t, {clip, registerComponents: true})
    assert.throws(() => submit({prompt: '一只猫', family: 'qwen'}), /缺少文本编码器/)
  }
})

test('旧堆栈模板里手动关掉加速 LoRA 后，步数与 CFG 跟着恢复常规', async t => {
  const accelerator = 'moss/moss_image_8_steps_lora.safetensors'
  const {submit, root} = await machine(t, {loras: [accelerator]})
  const file = part => path.join(root, 'workflows', `studio23-moss${part}.json`)
  const read = part => JSON.parse(fs.readFileSync(file(part), 'utf8'))
  const [graph, schema] = [read(''), read('.schema')]
  const [id, node] = Object.entries(graph).find(([, item]) => item.class_type === 'LoraLoader')
  graph[id] = {class_type: 'JosiaLoraStack', inputs: {model: node.inputs.model, clip: node.inputs.clip, total_switch: true, cpu_offload: false,
    lora_count: 1, lora_name_1: accelerator, lora_switch_1: true, strength_model_1: 1, strength_clip_1: 0}}
  schema.vars = schema.vars.filter(item => ![item.bind].flat().some(bind => bind.startsWith(`${id}.`)))
  fs.writeFileSync(file(''), JSON.stringify(graph))
  fs.writeFileSync(file('.schema'), JSON.stringify({...schema, workflowHash: hashWorkflow(graph)}))
  const manual = enabled => submit({prompt: '一只猫', family: 'moss', workflow: 'studio23-moss', loras: [{node: id, slot: 1, name: accelerator, enabled, strength: 1}]})
  assert.deepEqual([manual(true).steps, manual(true).cfg], [8, 1])
  assert.deepEqual([manual(false).steps, manual(false).cfg], [24, 2.5])
})

test('用户另存的工作流里选定的步数，锁定底模后仍然有效', async t => {
  const {app, submit, root} = await machine(t)
  const file = name => path.join(root, 'workflows', name)
  for (const part of ['', '.schema']) fs.copyFileSync(file(`studio23-qwen${part}.json`), file(`studio23-qwen-mine${part}.json`))
  const meta = JSON.parse(fs.readFileSync(file('studio23-qwen.meta.json'), 'utf8'))
  fs.writeFileSync(file('studio23-qwen-mine.meta.json'), JSON.stringify({...meta, savedConfig: {steps: 12}}))
  for (const modelSelection of [null, {baseId: idOf(QWEN), loras: []}]) {
    assert.equal(submit({prompt: '街角', workflow: 'studio23-qwen-mine', modelSelection}).steps, 12)
  }
  assert.equal(app.c2Profiles().find(item => item.id === 'studio23-qwen-mine').steps, 12)
})

test('锁定别的底模时，变更清单里能看到这次替换', async t => {
  const {app} = await machine(t)
  const plan = app.prepare({project: 'studio', count: 1, session: 's', prompt: '街角', family: 'qwen', modelSelection: {baseId: idOf(QWEN_TURBO), loras: []}})
  const change = app.preflight({session: 's', planId: plan.planId}).modelChanges.find(item => item.field === 'unet_name')
  assert.deepEqual([change?.before, change?.after], [QWEN, QWEN_TURBO])
})

test('大小不对的编码器宁可报缺失也不顶替，锁定底模时同样如此', async t => {
  const {submit} = await machine(t, {clip: ['qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 'qwen3vl_8b_int8_convrot.safetensors']})
  for (const extra of [{}, {modelSelection: {baseId: idOf(KREA_TURBO), loras: []}}]) {
    assert.throws(() => submit({prompt: '一只猫', family: 'krea2', ...extra}), error => {
      assert.match(error.message, /缺少文本编码器.*需要 Qwen3-VL 4B/)
      assert.doesNotMatch(error.message, /32b/i, '不应推荐用不了的文件')
      return true
    })
  }
})

test('作者自己的机器不受影响：模板原底模配加速 LoRA 仍按原样提交', async t => {
  const files = {bases: new Set(), loras: new Set(), clip: new Set(), vae: new Set()}
  for (const name of ['studio23-krea2', 'studio23-moss', 'studio23-qwen']) {
    for (const {class_type: type, inputs} of Object.values(JSON.parse(fs.readFileSync(path.join(PRESETS, `${name}.json`), 'utf8')))) {
      if (type === 'UNETLoader') files.bases.add(inputs.unet_name)
      if (type === 'CLIPLoader') files.clip.add(inputs.clip_name)
      if (type === 'VAELoader') files.vae.add(inputs.vae_name)
      if (type === 'LoraLoader') files.loras.add(inputs.lora_name)
    }
  }
  const {submit} = await machine(t, Object.fromEntries(Object.entries(files).map(([key, set]) => [key, [...set]])))
  const krea = submit({prompt: '一只猫', family: 'krea2'})
  assert.equal(krea.base, 'krea2_turbo_int8_convrot.safetensors')
  assert.deepEqual(krea.loras, ['krea2/krea2_turbo_4step_rank_64_lora_comfyui.safetensors'])
  assert.equal(krea.steps, 4)
  const moss = submit({prompt: '一只猫', family: 'moss'})
  assert.deepEqual(moss.loras, ['moss/moss_image_8_steps_lora.safetensors'])
  assert.equal(moss.steps, 8)
})

test('网页档案与真正提交的一致：本机能出图的系列都列出来，缺编码器的不列', async t => {
  const listed = async box => {
    const {app, submit} = await machine(t, box)
    const profiles = app.c2Profiles().filter(item => item.id.startsWith('studio23-'))
    for (const profile of profiles) {
      const image = submit({prompt: '街角', workflow: profile.id})
      assert.equal(profile.baseId, idOf(image.base), profile.id)
      assert.equal(profile.steps, image.steps, `${profile.id} 网页显示的步数必须等于提交的步数`)
    }
    return profiles.map(item => item.id).sort()
  }
  assert.deepEqual(await listed({}), ['studio23-krea2', 'studio23-moss', 'studio23-qwen'])
  assert.deepEqual(await listed({clip: ['qwen3vl_8b_int8_convrot.safetensors']}), ['studio23-qwen'])
})

test('网页默认底模没有对应工作流时自动另选，而不是拒绝生成；用户锁定的底模不被替换', async t => {
  const {app} = await machine(t)
  const ui = loadUi({shell: false})
  Object.assign(ui.S, {models: app.models(), profiles: app.c2Profiles(), prompt: '一只猫', base: QWEN_TURBO})
  ui.S.bases = ui.S.models.filter(model => model.kind === 'base').map(model => model.name)
  assert.ok(!ui.S.profiles.some(item => item.baseId === idOf(QWEN_TURBO)), '前提：默认底模没有对应的工作流')
  ui.U.auto()
  assert.ok(!ui.S.extra.autoUnavailable, ui.S.extra.autoReason)
  assert.ok(ui.S.profiles.some(item => item.baseId === idOf(ui.S.base)), '应换到有工作流的底模')

  // MOSS Turbo 排在第一位、又没装加速 LoRA：网页报的步数必须等于提交的步数。
  const turbo = 'moss_image_turbo_fp8.safetensors'
  const moss = await machine(t, {bases: [turbo, 'moss_realmix_v1.safetensors'], loras: []})
  const page = loadUi({shell: false})
  Object.assign(page.S, {models: moss.app.models(), profiles: moss.app.c2Profiles(), prompt: '一只猫', base: turbo, bases: [turbo, 'moss_realmix_v1.safetensors']})
  page.U.auto()
  assert.ok(!page.S.extra.autoUnavailable, page.S.extra.autoReason)
  const locked = moss.submit({prompt: '一只猫', family: 'moss', modelSelection: {baseId: idOf(turbo), loras: []}})
  assert.equal(page.S.profiles.find(item => item.baseId === idOf(turbo)).steps, locked.steps)

  Object.assign(ui.S, {base: QWEN_TURBO, locks: {base: true}})
  ui.U.auto()
  assert.equal(ui.S.extra.autoUnavailable, true, '用户锁定的底模不可用时要如实说明')
  assert.equal(ui.S.base, QWEN_TURBO)
})

test('首次自检说的是"能不能出图"，而不只是"登记了几个模型"', async t => {
  const http = await import('node:http')
  const {createOnboardingTools} = await import('../service.js')
  const check = async box => {
    const {app} = await machine(t, box)
    const server = http.createServer((req, res) => res.end(JSON.stringify(objectInfo({...COMMUNITY, ...box}))))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b8-check-'))
    const tools = createOnboardingTools({
      root,
      service: {status: async () => ({online: true, baseUrl: `http://127.0.0.1:${server.address().port}`})},
      modelList: app.models,
      familyReadiness: app.familyReadiness,
      workflowClasses: () => ({count: 1, classes: ['CLIPLoader']}),
    })
    tools.add({kind: 'model-base', dir: root})
    return (await tools.check()).items.find(item => item.key === 'models')
  }
  const good = await check({})
  assert.equal(good.ok, true)
  assert.match(good.summary, /可以出图：.*Krea 2.*/)
  assert.match(good.summary, /MOSS/)
  assert.match(good.summary, /Qwen/)

  const partial = await check({clip: ['qwen3vl_8b_int8_convrot.safetensors']})
  assert.equal(partial.ok, true, '有一个系列能用就不算失败')
  assert.doesNotMatch(partial.summary, /Krea 2/)

  const broken = await check({clip: ['clip_l.safetensors']})
  assert.equal(broken.ok, false)
  assert.equal(broken.status, 'warn')
  assert.match(broken.summary, /还没有一个系列能出图/)
  assert.match(broken.detail, /Qwen3-VL 4B/)
})

test('componentSignature 按型号与大小认编码器和 VAE，不被精度、量化或昵称干扰', () => {
  const same = (role, ...names) => {
    const signatures = new Set(names.map(name => componentSignature(role, name)))
    assert.equal(signatures.size, 1, `${names.join(' / ')} → ${[...signatures].join(' / ')}`)
    assert.notEqual([...signatures][0], '')
    return [...signatures][0]
  }
  const clip = [
    same('clip', 'qwen3vl_4b_fp8_scaled.safetensors', 'Huihui-Qwen3-VL-4B-Instruct-abliterated-int8_convrot.safetensors', 'qwen/Qwen3VL-4B-Q8_0.gguf', 'qwen_3_vl_4b.safetensors'),
    same('clip', 'qwen3vl_8b_int8_convrot.safetensors', 'Qwen3-VL-8B-Instruct-bf16.safetensors'),
    same('clip', 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 'qwen3vl_32b_heretic_minimax_h3_nvfp4.safetensors'),
    same('clip', 'qwen3.5_9b_int8_convrot.safetensors', 'qwen3.5_9b_ultra_uncensored_heretic_int8_convrot.safetensors'),
    same('clip', 'qwen_2.5_vl_7b_fp8_scaled.safetensors', 'Qwen2.5-VL-7B-Instruct.safetensors'),
    same('clip', 'qwen_3_4b.safetensors', 'qwen3_4b_fp8.safetensors'),
  ]
  assert.equal(new Set(clip).size, clip.length, '型号或大小不同的编码器不能混为一谈')
  const vae = [
    same('vae', 'qwen_image_vae.safetensors', 'vae/Qwen-Image-VAE-fp16.safetensors'),
    same('vae', 'qwen_image_2.1_vae_bf16.safetensors', 'qwen_image_2.1_vae.safetensors'),
    same('vae', 'flux2-vae.safetensors', 'FLUX2_VAE_bf16.safetensors'),
    same('vae', 'flux2-vae_small.safetensors'),
  ]
  assert.equal(new Set(vae).size, vae.length, '不同的 VAE 不能混为一谈')
  for (const name of ['other_clip.safetensors', 'clip_l.safetensors', 'Qwen3-VL-Embedding-8B.safetensors', 'Qwen3-VL-Reranker-8B.safetensors', 'mmproj-Qwen3-VL-4B.gguf', '', null]) assert.equal(componentSignature('clip', name), '')
  assert.equal(componentSignature('vae', 'my_vae.safetensors'), '')
})

test('Qwen2.5-VL 是文本编码器，不会被当成底模', () => {
  for (const name of ['qwen_2.5_vl_7b_fp8_scaled.safetensors', 'Qwen2.5-VL-7B.safetensors']) assert.equal(modelRoleOfName(name), 'clip', name)
  for (const name of [QWEN, QWEN_TURBO, 'qwen_image_2512_fp8_e4m3fn.safetensors', 'qwen_image_edit_2511_bf16.safetensors']) {
    assert.equal(modelRoleOfName(name), 'base', name)
  }
})

test('Turbo 底模的各种写法都认得，普通单词不误认', () => {
  for (const name of [KREA_TURBO, 'krea2turbo_fp8.safetensors', 'krea2Turbo_v10.safetensors', 'KREA2_TURBO.safetensors', 'moss_imageTurbo_fp8.safetensors']) assert.ok(isTurboBaseName(name), name)
  for (const name of [QWEN, 'krea2_turbocharged.safetensors', 'moss_image_base.safetensors']) assert.ok(!isTurboBaseName(name), name)
})

test('comfyComponents 兼容新旧两种可选列表格式，读不到时返回 null 而不是空列表', () => {
  assert.deepEqual(comfyComponents(objectInfo({clip: ['a\\b.safetensors'], vae: ['c.safetensors']})), {clip: ['a/b.safetensors'], vae: ['c.safetensors']})
  assert.deepEqual(comfyComponents({}), {clip: null, vae: null})
  assert.deepEqual(comfyComponents(null), {clip: null, vae: null})
})
