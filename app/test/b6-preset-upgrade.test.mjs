import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {bootstrapPresets} from '../local.js'
import {base, handler} from '../index.js'
import {studio} from '../studio.js'
import {displayModels} from '../lib/p7-context.mjs'
import {enrichModels} from '../lib/model-knowledge.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(APP_ROOT, '..')
const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b6-'))
const readText = file => fs.readFileSync(file, 'utf8')
const hash = value => createHash('sha256').update(String(value)).digest('hex')
const manifestOf = data => JSON.parse(readText(path.join(data, 'presets-manifest.json')))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), {recursive: true})
  fs.writeFileSync(file, text)
}

// 一个最小预置源：根级预置 + workflows/ 子目录，结构与真实 presets/ 一致。
function presetSource(work) {
  const dir = path.join(work, 'presets')
  write(path.join(dir, 'model-families.json'), 'families-v1\n')
  write(path.join(dir, 'workflows', 'studio23-krea2.json'), 'workflow-v1\n')
  return dir
}

test('预置升级：用户改过的文件连续三次启动都不会被新版覆盖', () => {
  const work = tempRoot()
  try {
    const presets = presetSource(work)
    const data = path.join(work, 'data')
    const rel = 'workflows/studio23-krea2.json'
    const dst = path.join(data, 'workflows', 'studio23-krea2.json')
    const src = path.join(presets, 'workflows', 'studio23-krea2.json')

    // run1：全新数据目录，导入 V1。
    const first = bootstrapPresets(data, presets)
    assert.ok(first.added.includes(rel))
    assert.equal(readText(dst), 'workflow-v1\n')
    assert.equal(manifestOf(data).files[rel], hash('workflow-v1\n'))

    // 用户把文件改成 USER-EDIT；预置源升到 V2。
    fs.writeFileSync(dst, 'USER-EDIT\n')
    fs.writeFileSync(src, 'workflow-v2\n')
    const baselineBefore = manifestOf(data).files[rel]
    assert.equal(baselineBefore, hash('workflow-v1\n'))

    // run2：必须保留用户内容并上报 kept。
    const second = bootstrapPresets(data, presets)
    assert.deepEqual(second.kept, [rel])
    assert.deepEqual(second.upgraded, [])
    assert.equal(readText(dst), 'USER-EDIT\n')
    // 关键回归断言：manifest 基准必须仍是「用户改动前」的 V1 哈希，
    // 不能改写成用户内容（USER-EDIT）的哈希。
    assert.equal(manifestOf(data).files[rel], hash('workflow-v1\n'))
    assert.notEqual(manifestOf(data).files[rel], hash('USER-EDIT\n'))

    // run3：源仍是 V2，第三次启动仍然必须保留 USER-EDIT。
    // 旧代码在这里会因为 manifest 被写成 USER-EDIT 的哈希，判定「未改过」而覆盖成 V2。
    const third = bootstrapPresets(data, presets)
    assert.deepEqual(third.upgraded, [])
    assert.deepEqual(third.kept, [rel])
    assert.equal(readText(dst), 'USER-EDIT\n')
    assert.equal(manifestOf(data).files[rel], hash('workflow-v1\n'))

    // run4：再多跑一次，确认不是「第三次偶然过关」。
    const fourth = bootstrapPresets(data, presets)
    assert.deepEqual(fourth.upgraded, [])
    assert.equal(readText(dst), 'USER-EDIT\n')
  } finally {
    fs.rmSync(work, {recursive: true, force: true})
  }
})

test('预置升级：未被用户改动的文件仍然升级到新版预置', () => {
  const work = tempRoot()
  try {
    const presets = presetSource(work)
    const data = path.join(work, 'data')
    const rel = 'workflows/studio23-krea2.json'
    const dst = path.join(data, 'workflows', 'studio23-krea2.json')
    const src = path.join(presets, 'workflows', 'studio23-krea2.json')

    bootstrapPresets(data, presets)
    assert.equal(readText(dst), 'workflow-v1\n')

    fs.writeFileSync(src, 'workflow-v2\n')
    const second = bootstrapPresets(data, presets)
    assert.deepEqual(second.upgraded, [rel])
    assert.deepEqual(second.kept, [])
    assert.equal(readText(dst), 'workflow-v2\n')
    assert.equal(manifestOf(data).files[rel], hash('workflow-v2\n'))

    fs.writeFileSync(src, 'workflow-v3\n')
    const third = bootstrapPresets(data, presets)
    assert.deepEqual(third.upgraded, [rel])
    assert.equal(readText(dst), 'workflow-v3\n')
    assert.equal(manifestOf(data).files[rel], hash('workflow-v3\n'))

    // 源内容与本地一致时既不上报 upgraded 也不上报 kept。
    const fourth = bootstrapPresets(data, presets)
    assert.deepEqual(fourth.upgraded, [])
    assert.deepEqual(fourth.kept, [])
    assert.equal(readText(dst), 'workflow-v3\n')
  } finally {
    fs.rmSync(work, {recursive: true, force: true})
  }
})

test('预置升级：无标记的旧数据目录先备份再替换，备份文件真实存在', () => {
  const work = tempRoot()
  try {
    const presets = presetSource(work)
    const legacy = path.join(work, 'legacy')
    const rel = 'workflows/studio23-krea2.json'
    const dst = path.join(legacy, 'workflows', 'studio23-krea2.json')
    // 旧数据目录：文件存在、内容与新预置不同、且没有 presets-manifest.json。
    write(dst, 'legacy-old\n')
    write(path.join(legacy, 'model-families.json'), 'legacy-families\n')
    assert.equal(fs.existsSync(path.join(legacy, 'presets-manifest.json')), false)

    const report = bootstrapPresets(legacy, presets)
    assert.deepEqual(report.added, [])
    assert.deepEqual(report.kept, [])
    assert.ok(report.migrated.includes(rel), '旧模板必须记入 migrated')
    assert.ok(report.migrated.includes('model-families.json'))
    assert.ok(report.backupDir, '必须给出备份目录')

    // 替换成新版。
    assert.equal(readText(dst), 'workflow-v1\n')
    assert.equal(readText(path.join(legacy, 'model-families.json')), 'families-v1\n')

    // 备份文件真实存在，且内容是旧版本。
    const backupDir = report.backupDir
    assert.ok(fs.statSync(backupDir).isDirectory())
    const backup = path.join(backupDir, rel)
    assert.ok(fs.existsSync(backup), '备份文件必须存在：' + backup)
    assert.equal(readText(backup), 'legacy-old\n')
    assert.equal(readText(path.join(backupDir, 'model-families.json')), 'legacy-families\n')

    // 迁移只发生一次：第二次启动不再备份、不再 migrated。
    const again = bootstrapPresets(legacy, presets)
    assert.deepEqual(again.migrated, [])
    assert.equal(again.backupDir, null)
    assert.equal(readText(dst), 'workflow-v1\n')
    assert.equal(manifestOf(legacy).files[rel], hash('workflow-v1\n'))
  } finally {
    fs.rmSync(work, {recursive: true, force: true})
  }
})

test('预置升级：源里下架的用户修改文件，重新上架后也不会被覆盖', () => {
  const work = tempRoot()
  try {
    const presets = presetSource(work)
    const data = path.join(work, 'data')
    const rel = 'workflows/studio23-krea2.json'
    const dst = path.join(data, 'workflows', 'studio23-krea2.json')
    const src = path.join(presets, 'workflows', 'studio23-krea2.json')

    bootstrapPresets(data, presets)
    // 用户改过文件后，预置源把这个文件下架（不会再出现在 sources 里）。
    fs.writeFileSync(dst, 'USER-EDIT\n')
    fs.rmSync(src)
    const offline = bootstrapPresets(data, presets)
    assert.deepEqual(offline.kept, [])
    assert.deepEqual(offline.upgraded, [])
    assert.equal(readText(dst), 'USER-EDIT\n', '下架不得删除用户文件')
    // 基准必须仍是源发布过的 V1 哈希，不能变成用户内容哈希。
    assert.equal(manifestOf(data).files[rel], hash('workflow-v1\n'))

    // 源重新上架一个更新的版本：仍然必须保留用户内容。
    write(src, 'workflow-v2\n')
    const back = bootstrapPresets(data, presets)
    assert.deepEqual(back.upgraded, [])
    assert.deepEqual(back.kept, [rel])
    assert.equal(readText(dst), 'USER-EDIT\n')
    const again = bootstrapPresets(data, presets)
    assert.deepEqual(again.upgraded, [])
    assert.equal(readText(dst), 'USER-EDIT\n')
  } finally {
    fs.rmSync(work, {recursive: true, force: true})
  }
})

test('预置 p7-profiles.json 不含私有微调文件名，且仍是合法 UTF-8 JSON（无 BOM）', () => {
  const profileFile = path.join(REPO_ROOT, 'presets', 'p7-profiles.json')
  const bytes = fs.readFileSync(profileFile)

  // 无 BOM、无 UTF-16 迹象。
  assert.equal(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, false, '不得带 UTF-8 BOM')
  const text = bytes.toString('utf8')
  assert.ok(Buffer.from(text, 'utf8').equals(bytes), '必须是合法 UTF-8')

  const rows = JSON.parse(text)
  assert.ok(Array.isArray(rows) && rows.length > 0)

  // 作者私有微调文件名不得再出现在任何 id/name 字段（含两个已修复的样例文件名）。
  const FORBIDDEN = ['tweaker_', 'rank2', '_silder_', 'silder']
  const offenders = []
  for (const row of rows) {
    for (const key of ['name', 'role', 'family', 'level']) {
      const value = typeof row?.[key] === 'string' ? row[key] : ''
      for (const needle of FORBIDDEN) {
        if (value.includes(needle)) offenders.push({id: row?.id, key, value, needle})
      }
    }
  }
  assert.deepEqual(offenders, [], '预置档案里仍有私有文件名：' + JSON.stringify(offenders))

  // 同一份扫描覆盖整个 presets/ 树（根级与 workflows/ 子目录的全部 json）。
  const remaining = []
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.json')) {
        const body = readText(full)
        for (const needle of FORBIDDEN) {
          if (body.includes(needle)) remaining.push({file: path.relative(REPO_ROOT, full), needle})
        }
      }
    }
  }
  walk(path.join(REPO_ROOT, 'presets'))
  assert.deepEqual(remaining, [], 'presets/ 里仍有私有文件名：' + JSON.stringify(remaining))

  // 空占位名不得让下游读取崩溃：档案行必须仍带完整结构字段。
  for (const row of rows) {
    assert.equal(typeof row.id, 'string')
    assert.equal(typeof row.name, 'string', 'name 必须是字符串（空串表示无对应本地文件）')
    assert.ok(['base', 'lora'].includes(row.kind))
    assert.equal(row.conflict, false)
  }
})

test('空的预置档案名不会被下游当成命中，也不会抛错', () => {
  const work = tempRoot()
  try {
    // 用真实预置档案副本作为数据目录，验证 app/lib 的两个读取方都安全。
    const root = path.join(work, 'data')
    fs.mkdirSync(root, {recursive: true})
    fs.copyFileSync(path.join(REPO_ROOT, 'presets', 'p7-profiles.json'), path.join(root, 'p7-profiles.json'))
    const rows = JSON.parse(readText(path.join(root, 'p7-profiles.json')))
    const blanked = rows.find(row => row.name === '')
    assert.ok(blanked, '修复后的档案里应存在空名占位行')

    // displayModels：空名档案永远无法与真实模型「同名」匹配，原样返回模型。
    const realModel = {id: blanked.id, name: 'moss/some_local_file.safetensors', kind: blanked.kind, family: 'moss', available: true}
    const displayed = displayModels(root, [realModel])
    assert.equal(displayed.length, 1)
    assert.equal(displayed[0].name, realModel.name)
    assert.equal(displayed[0].tags, undefined, '空名档案不得给模型打标签')

    // 即使上游真的送来空名模型，也不能抛错。
    const blankModel = {id: blanked.id, name: '', kind: blanked.kind, family: 'moss', available: true}
    assert.doesNotThrow(() => displayModels(root, [blankModel]))
    assert.equal(displayModels(root, [blankModel])[0].name, '')

    // enrichModels：空名档案不匹配，模型不带 knowledge；非对象输入也安全。
    assert.doesNotThrow(() => enrichModels(root, [realModel]))
    assert.equal(enrichModels(root, [realModel])[0].knowledge, undefined)
    assert.doesNotThrow(() => enrichModels(root, [null, undefined, realModel]))
    assert.equal(enrichModels(root, [null])[0], null)
  } finally {
    fs.rmSync(work, {recursive: true, force: true})
  }
})

test('studio({root}) 自身返回 root，references 走该目录而不是默认数据目录', async () => {
  const work = tempRoot()
  const previousDataDir = process.env.ARTSENSE_DATA_DIR ?? ''
  const root = path.join(work, 'studio-data')
  const references = path.join(root, 'references')
  const decoy = path.join(work, 'decoy-data')
  const id = 'b'.repeat(64) + '.png'
  const bytes = Buffer.from('b6-fake-png-bytes')
  fs.mkdirSync(references, {recursive: true})
  fs.writeFileSync(path.join(references, 'index.json'), JSON.stringify([{id, name: 'B6 样例'}]))
  fs.writeFileSync(path.join(references, id), bytes)
  // 默认数据目录放一份不同内容：一旦 handler 回退到 ensureDataDir() 就会读到它。
  fs.mkdirSync(path.join(decoy, 'references'), {recursive: true})
  fs.writeFileSync(path.join(decoy, 'references', 'index.json'), JSON.stringify([{id, name: '错误来源'}]))

  process.env.ARTSENSE_DATA_DIR = decoy
  const app = studio({root, client: null, gallery: false, service: null})
  const server = http.createServer((req, res) => handler(app, () => true)(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    // (1) studioApi 自身就有 root，而不是靠外部补丁赋值。
    assert.equal(app.root, path.resolve(root), 'studioApi.root 必须就是传入的绝对路径')
    assert.equal(Object.hasOwn(app, 'root'), true)

    // (2) handler 用 app.root 定位 references：返回的是我们准备的样例，不是 decoy。
    const list = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: base + 'references',
        headers: {host: `127.0.0.1:${port}`},
      }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({status: res.statusCode, body: Buffer.concat(chunks).toString('utf8')}))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(list.status, 200)
    assert.deepEqual(JSON.parse(list.body), [{id, name: 'B6 样例'}])

    // (3) 参考图本体也来自同一个目录。
    const image = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: base + 'reference?id=' + id,
        headers: {host: `127.0.0.1:${port}`},
      }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({status: res.statusCode, body: Buffer.concat(chunks).toString('utf8')}))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(image.status, 200)
    assert.equal(image.body, bytes.toString('utf8'))
  } finally {
    await new Promise(resolve => server.close(resolve))
    try {
      app.close()
    } catch {}
    if (previousDataDir) process.env.ARTSENSE_DATA_DIR = previousDataDir
    else delete process.env.ARTSENSE_DATA_DIR
    fs.rmSync(work, {recursive: true, force: true})
  }
})
