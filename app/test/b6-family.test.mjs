// B-01 正式回归：真实模型分类 + 真实分类结果下的四系列规划。
//
// 第二轮复核指出 b5 的 presetModels() 曾按系列伪造同名 CLIP/VAE 档案，
// 掩盖了「真实扫描把 qwen3.5 / qwen3vl / flux2-vae 判 unknown + 绑定器把
// clip/vae 也按 family 硬过滤」这个 bug。这里不再伪造：每个真实文件名只有
// 一份档案，系列由真实 classifyModels 判定，再走真实 studio.prepare。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {studio} from '../studio.js'
import {classifyModels} from '../lib/family-catalog.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(HERE, '..')
const PRESETS = path.join(APP_ROOT, '..', 'presets', 'workflows')
const readText = file => fs.readFileSync(file, 'utf8')
const hash = value => createHash('sha256').update(String(value)).digest('hex')

function modelRow(name, kind, index) {
  return {
    id: hash(`${kind}\0${name}`),
    name,
    kind,
    available: true,
    tags: [],
    triggerWords: [],
    source: 'metadata',
  }
}

/** 用真实 classifyModels 从预置引用的文件名构造模型库（每个名字一份档案）。 */
function realModels() {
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
        const name = raw.replaceAll('\\', '/')
        if (seen.has(name)) continue
        seen.add(name)
        rows.push(modelRow(name, key === 'lora_name' ? 'lora' : 'base', rows.length))
      }
    }
  }
  return classifyModels(rows)
}

function mountStudio(models) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b6-family-'))
  fs.mkdirSync(path.join(root, 'workflows'), {recursive: true})
  for (const file of fs.readdirSync(PRESETS)) {
    const source = path.join(PRESETS, file)
    if (fs.statSync(source).isFile()) fs.copyFileSync(source, path.join(root, 'workflows', file))
  }
  const service = {
    list: () => models,
    scan: async () => ({models, warnings: []}),
    close() {},
  }
  const app = studio({root, models: service, client: null, service: null, gallery: false})
  return {app, root}
}

function closeStudio(app, root) {
  try { app.close() } catch {}
  fs.rmSync(root, {recursive: true, force: true})
}

test('classifyModels 认识 Qwen3.5 / qwen3vl 文本编码器与 flux2 VAE，且不误伤其它名字', () => {
  const names = [
    'Qwen3.5-4B-Instruct-abliterated-int8_convrot.safetensors',
    'qwen3.5_9b_ultra_uncensored_heretic_int8_convrot.safetensors',
    'qwen3vl_8b_int8_convrot.safetensors',
    'qwen_image_vae.safetensors',
    'qwen_image_2.1_vae_bf16.safetensors',
    'flux2-vae.safetensors',
    'krea2_turbo_int8_convrot.safetensors',
    'moss_base.safetensors',
    'fibo2_edit_turbo_int8_convrot.safetensors',
  ]
  const rows = names.map((name, index) => modelRow(name, 'base', index))
  const out = classifyModels(rows)
  const familyOf = name => out.find(model => model.name === name)?.family
  for (const name of names.slice(0, 5)) assert.equal(familyOf(name), 'qwen', name)
  assert.equal(familyOf('flux2-vae.safetensors'), 'flux')
  assert.equal(familyOf('krea2_turbo_int8_convrot.safetensors'), 'krea2')
  assert.equal(familyOf('moss_base.safetensors'), 'moss')
  assert.equal(familyOf('fibo2_edit_turbo_int8_convrot.safetensors'), 'fibo2')

  // 负例：不能把别的词里的 qwen / flux 当成系列，也不能把普通底模当共享 VAE。
  const negatives = [
    'sdxl_base.safetensors',
    'anime_style.safetensors',
    'myqwenish.safetensors',
    'qwench.safetensors',
    'flux2-dev.safetensors',
    'flux_schnell.safetensors',
  ]
  const negOut = classifyModels(negatives.map((name, index) => modelRow(name, 'base', index)))
  for (const name of negatives) {
    assert.ok(!['qwen', 'flux', 'krea2', 'moss', 'fibo2'].includes(negOut.find(m => m.name === name)?.family), name)
  }
})

test('真实分类模型库下 krea2 / moss / qwen 三个系列 prepare 均成功（不再缺 CLIP/VAE）', () => {
  const models = realModels()
  // 共享 CLIP/VAE 只能是各一份：按 (family, name) 去重就会制造出「同名两档案」的假象。
  const byName = new Map()
  for (const model of models) {
    const key = `${model.kind}\0${model.name.toLowerCase()}`
    byName.set(key, (byName.get(key) ?? 0) + 1)
  }
  for (const [key, count] of byName) assert.equal(count, 1, `模型档案不应同名重复：${key}`)

  for (const family of ['krea2', 'moss', 'qwen']) {
    const {app, root} = mountStudio(models)
    try {
      const plan = app.prepare({prompt: '一只猫在窗台上', project: 'studio', count: 1, family, session: `s-${family}`})
      assert.equal(plan.family, family)
      assert.ok(Number.isInteger(plan.steps) && plan.steps > 0, `${family} 必须有步数`)
      assert.equal(typeof plan.planSignature, 'string')
    } finally {
      closeStudio(app, root)
    }
  }
})

test('fibo2 有真实分类档案时不再报缺文本编码器，而是如实要求原图', () => {
  const models = realModels()
  const {app, root} = mountStudio(models)
  try {
    let message = ''
    try {
      app.prepare({prompt: '一只猫在窗台上', project: 'studio', count: 1, family: 'fibo2', session: 's-fibo2'})
    } catch (error) {
      message = error.message
    }
    assert.match(message, /FIBO2.*原图/, '应要求上传原图，而不是「缺少文本编码器/VAE」')
    assert.doesNotMatch(message, /缺少(文本编码器|VAE)/)
  } finally {
    closeStudio(app, root)
  }
})

test('family 传空串等于不传：不报 family_invalid，且规划与省略 family 完全一致', () => {
  const models = realModels()
  const {app, root} = mountStudio(models)
  try {
    const omitted = app.prepare({prompt: '一只猫在窗台上', project: 'studio', count: 1, session: 's'})
    const empty = app.prepare({prompt: '一只猫在窗台上', project: 'studio', count: 1, family: '', session: 's'})
    const blank = app.prepare({prompt: '一只猫在窗台上', project: 'studio', count: 1, family: '   ', session: 's'})
    assert.equal(empty.family, omitted.family)
    assert.equal(blank.family, omitted.family)
    assert.equal(empty.planSignature, omitted.planSignature)
    assert.equal(blank.planSignature, omitted.planSignature)
  } finally {
    closeStudio(app, root)
  }
})

test('显式 series 仍受校验：乱写的 family 还是报错，不会被空串规则放过', () => {
  const models = realModels()
  const {app, root} = mountStudio(models)
  try {
    assert.throws(
      () => app.prepare({prompt: '一只猫', project: 'studio', count: 1, family: 'sdxl', session: 's'}),
      /family 必须是|系列/,
    )
  } finally {
    closeStudio(app, root)
  }
})

test('baseId 传文本编码器（CLIP）或 VAE 档案必须报错，绝不能绑进 UNETLoader', () => {
  const models = realModels()
  const clip = models.find(model => model.family === 'qwen' && /qwen3\.5_9b/i.test(model.name))
  const vae = models.find(model => model.family === 'qwen' && /vae/i.test(model.name))
  assert.ok(clip, '测试集应包含 qwen3.5_9b 文本编码器')
  assert.ok(vae, '测试集应包含 qwen VAE')
  const {app, root} = mountStudio(models)
  try {
    assert.throws(
      () => app.prepare({
        prompt: '一只猫在窗台上',
        project: 'studio',
        count: 1,
        family: 'qwen',
        workflow: 'studio23-qwen',
        modelSelection: {baseId: clip.id, loras: []},
        session: 's-clip-reject',
      }),
      /不是底模|文本编码器|VAE|base_role_mismatch/,
    )
    assert.throws(
      () => app.prepare({
        prompt: '一只猫在窗台上',
        project: 'studio',
        count: 1,
        family: 'qwen',
        workflow: 'studio23-qwen',
        modelSelection: {baseId: vae.id, loras: []},
        session: 's-vae-reject',
      }),
      /不是底模|文本编码器|VAE|base_role_mismatch/,
    )
  } finally {
    closeStudio(app, root)
  }
})
