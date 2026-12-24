// 第二轮复核收尾项回归：c2-profiles 的步数/倍率口径，以及高级折叠摘要。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {studio} from '../studio.js'
import {classifyModels} from '../lib/family-catalog.mjs'
import {aspectRatioOf} from '../lib/c2-profiles.mjs'
import {FAMILY_STEP_PROFILE} from '../lib/b2-lora-adapt.mjs'
import {loadUi} from './ui-harness.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PRESETS = path.resolve(HERE, '..', '..', 'presets', 'workflows')
const readText = file => fs.readFileSync(file, 'utf8')
const hash = value => createHash('sha256').update(String(value)).digest('hex')

function realModels({withLoras = true} = {}) {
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
        if (key === 'lora_name' && !withLoras) continue
        const name = raw.replaceAll('\\', '/')
        if (seen.has(name)) continue
        seen.add(name)
        rows.push({id: hash(name), name, kind: key === 'lora_name' ? 'lora' : 'base', available: true, tags: [], triggerWords: [], source: 'metadata'})
      }
    }
  }
  return classifyModels(rows)
}

function mountStudio(models) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b6-prof-'))
  fs.mkdirSync(path.join(root, 'workflows'), {recursive: true})
  for (const file of fs.readdirSync(PRESETS)) {
    const source = path.join(PRESETS, file)
    if (fs.statSync(source).isFile()) fs.copyFileSync(source, path.join(root, 'workflows', file))
  }
  const service = {list: () => models, scan: async () => ({models, warnings: []}), close() {}}
  const app = studio({root, models: service, client: null, service: null, gallery: false})
  return {app, root}
}

test('aspectRatioOf 只接受整串比例：-16:9 / 1e3:2 / 16:9 extra 都是 null', () => {
  assert.deepEqual(aspectRatioOf('16:9'), [16, 9])
  assert.deepEqual(aspectRatioOf('4：3'), [4, 3])
  assert.deepEqual(aspectRatioOf('  1:1  '), [1, 1])
  for (const bad of ['-16:9', '1e3:2', '16:9 extra', 'x16:9', '16:9x', '0:1', '']) {
    assert.equal(aspectRatioOf(bad), null, bad)
  }
})

test('缺加速件时 c2Profiles 报的步数与后端 prepare 一致（moss 24 / qwen 20），不再用模板静态步数', () => {
  const models = realModels({withLoras: false})
  const {app, root} = mountStudio(models)
  try {
    const profiles = app.c2Profiles()
    assert.ok(Array.isArray(profiles), 'c2Profiles 应返回数组')
    const mossProfile = profiles.find(item => item.id === 'studio23-moss')
    assert.ok(mossProfile, '必须有 studio23-moss 的画像')
    assert.equal(mossProfile.accelerated, false)
    assert.equal(mossProfile.steps, FAMILY_STEP_PROFILE.moss.regular, '画像步数必须回退常规步数')

    const plan = app.prepare({prompt: '一只猫', project: 'studio', count: 1, workflow: 'studio23-moss', session: 's'})
    assert.equal(plan.steps, mossProfile.steps, '网页画像步数必须等于后端 prepare 的步数')
    assert.equal(plan.accelerated, mossProfile.accelerated)
  } finally {
    app.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('高级折叠摘要如实显示已锁定项数量（不再写死）', () => {
  const ui = loadUi({controls: true})
  ui.S.locks = {steps: true, seed: true}
  const html = String(ui.C2Controls.__test.render())
  assert.match(html, /已锁定 2 项/, '摘要应写明已锁定 2 项')
  assert.match(html, /步数/)
  assert.match(html, /种子/)
})
