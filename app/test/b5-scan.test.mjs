import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createModelService, isPublicRelativeName} from '../lib/p2-service.mjs'
import {hashPendingModels} from '../lib/p2-scan.mjs'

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

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b5-scan-'))
}

function writeModel(dir, name, seed) {
  const file = path.join(dir, name)
  fs.mkdirSync(path.dirname(file), {recursive: true})
  fs.writeFileSync(file, safetensorsBytes(seed))
  return file
}

function waitFor(predicate, timeoutMs = 8000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (predicate()) return resolve(true)
      } catch {}
      if (Date.now() - started > timeoutMs) return reject(Error('等待超时'))
      setTimeout(tick, 40)
    }
    tick()
  })
}

function historyEvents(database) {
  const db = new DatabaseSync(database)
  try {
    return db.prepare('SELECT model_id,event FROM catalog_history ORDER BY seq').all()
  } finally {
    db.close()
  }
}

function makeDirs(root) {
  const baseDir = path.join(root, 'models', 'base')
  const loraDir = path.join(root, 'models', 'lora')
  fs.mkdirSync(baseDir, {recursive: true})
  fs.mkdirSync(loraDir, {recursive: true})
  return {baseDir, loraDir}
}

test('二次扫描缓存未命中：旧模型保持可用、无同名重复、无假 missing 历史', async () => {
  const root = tempRoot()
  const {baseDir, loraDir} = makeDirs(root)
  writeModel(baseDir, 'alpha.safetensors', 101)
  writeModel(loraDir, 'beta.safetensors', 202)
  const service = createModelService({root, roots: {base: [baseDir], lora: [loraDir]}})
  try {
    await service.scan()
    await waitFor(() => service.scanState().scanning === false)
    const first = service.list()
    assert.equal(first.length, 2)
    assert.ok(first.every(model => model.available === true))
    const alphaBefore = first.find(model => model.name === 'alpha.safetensors')
    assert.ok(alphaBefore)

    // 只删掉 alpha 的指纹缓存：二次扫描时 alpha 以临时身份出现，beta 仍命中缓存。
    const cacheFile = path.join(root, 'scan-cache.json')
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
    let removed = 0
    for (const key of Object.keys(cache.entries)) {
      if (path.basename(key) === 'alpha.safetensors') {
        delete cache.entries[key]
        removed += 1
      }
    }
    assert.equal(removed, 1, '测试前提：alpha 的指纹缓存条目存在')
    fs.writeFileSync(cacheFile, JSON.stringify(cache))

    const second = await service.scan()
    // 列目录阶段的部分列表不能把旧模型标成 missing，也不能和临时身份同名并存。
    const identities = second.models.map(model => `${model.kind}:${model.name}`)
    assert.equal(new Set(identities).size, identities.length, '不能出现同名双条目')
    const alphas = second.models.filter(model => model.name === 'alpha.safetensors')
    assert.equal(alphas.length, 1)
    assert.equal(alphas[0].available, true)
    assert.equal(alphas[0].id, alphaBefore.id)
    assert.ok(second.models.every(model => model.provisional !== true || model.available === false))

    await waitFor(() => service.scanState().scanning === false)
    const state = service.scanState()
    assert.equal(state.scanning, false)
    assert.equal(state.phase, 'done')
    assert.deepEqual(state.warningCodes, [])

    const after = service.list()
    assert.equal(after.length, 2)
    assert.ok(after.every(model => model.available === true))
    assert.ok(after.every(model => model.provisional === undefined))
    assert.ok(after.every(model => /^[0-9a-f]{64}$/.test(model.id)))
    // 后台补哈希写出的真实指纹必须与旧档案重合，不得产生假 missing 历史。
    const events = historyEvents(path.join(root, 'models.sqlite'))
    assert.equal(events.filter(event => event.event === 'missing').length, 0)
  } finally {
    service.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('扫描抛 incomplete_scan 后扫描状态复位为 error，不会永久 scanning', async () => {
  const root = tempRoot()
  const {baseDir, loraDir} = makeDirs(root)
  const baseFile = writeModel(baseDir, 'solo-base.safetensors', 303)
  const loraFile = writeModel(loraDir, 'solo-lora.safetensors', 404)
  const service = createModelService({root, roots: {base: [baseDir], lora: [loraDir]}})
  try {
    await service.scan()
    await waitFor(() => service.scanState().scanning === false)
    assert.equal(service.list().length, 2)

    fs.rmSync(baseFile)
    fs.rmSync(loraFile)
    await assert.rejects(() => service.scan(), error => {
      assert.equal(error.name, 'ModelServiceError')
      assert.equal(error.code, 'incomplete_scan')
      return true
    })
    const state = service.scanState()
    assert.equal(state.scanning, false)
    assert.equal(state.phase, 'error')
    assert.ok(state.finishedAt, '失败必须写入 finishedAt')
    assert.ok(state.error.length > 0)
    // 失败扫描保留旧档案，不因异常清空。
    assert.equal(service.list().length, 2)
    assert.ok(service.list().every(model => model.available === true))
  } finally {
    service.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('连续两次扫描：第二次结果生效，旧代次不会覆盖新状态', async () => {
  const root = tempRoot()
  const {baseDir, loraDir} = makeDirs(root)
  writeModel(baseDir, 'alpha.safetensors', 505)
  const betaFile = writeModel(loraDir, 'beta.safetensors', 606)
  writeModel(loraDir, 'delta.safetensors', 607)
  const service = createModelService({root, roots: {base: [baseDir], lora: [loraDir]}})
  try {
    // 同一轮连续发起两次：第一次的代次立即失效，只允许返回快照，不得写状态。
    const first = service.scan()
    const second = service.scan()
    const [firstResult, secondResult] = await Promise.all([first, second])
    assert.ok(Array.isArray(firstResult.models))
    assert.equal(secondResult.models.length, 3)
    await waitFor(() => service.scanState().scanning === false)
    assert.equal(service.scanState().phase, 'done')

    // 紧接着再发起一次（可能正撞上上一轮的后台哈希）：必须串行收尾。
    const rescan = await service.scan()
    assert.equal(rescan.models.length, 3)
    await waitFor(() => service.scanState().scanning === false)
    assert.equal(service.scanState().scanning, false)
    assert.equal(service.scanState().phase, 'done')

    // 磁盘变化后第三次扫描：最终以最新目录为准。
    writeModel(baseDir, 'gamma.safetensors', 707)
    fs.rmSync(betaFile)
    const third = await service.scan()
    assert.ok(third.models.some(model => model.name === 'gamma.safetensors'))
    assert.equal(new Set(third.models.map(model => `${model.kind}:${model.name}`)).size, third.models.length)
    await waitFor(() => service.scanState().scanning === false)

    const state = service.scanState()
    assert.equal(state.scanning, false)
    assert.equal(state.phase, 'done')
    assert.ok(state.finishedAt)

    const models = service.list()
    const availableRows = models.filter(model => model.available)
    assert.equal(state.models, availableRows.length)
    const available = availableRows.map(model => model.name).sort()
    assert.deepEqual(available, ['alpha.safetensors', 'delta.safetensors', 'gamma.safetensors'])
    const beta = models.find(model => model.name === 'beta.safetensors')
    assert.ok(!beta || beta.available === false, '被删除的 beta 必须转为不可用')
    assert.equal(new Set(models.map(model => `${model.kind}:${model.name}`)).size, models.length)
  } finally {
    service.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('只配置 base 根目录也能扫描并完成指纹入库', async () => {
  const root = tempRoot()
  const baseDir = path.join(root, 'models', 'base')
  fs.mkdirSync(baseDir, {recursive: true})
  writeModel(baseDir, 'base-only.safetensors', 808)
  const service = createModelService({root, roots: {base: [baseDir]}})
  try {
    const result = await service.scan()
    assert.equal(result.models.length, 1)
    assert.equal(result.models[0].kind, 'base')
    await waitFor(() => service.scanState().scanning === false)
    const state = service.scanState()
    assert.equal(state.scanning, false)
    assert.equal(state.phase, 'done')
    assert.equal(state.error, '')
    const models = service.list()
    assert.equal(models.length, 1)
    assert.equal(models[0].kind, 'base')
    assert.equal(models[0].available, true)
    assert.ok(/^[0-9a-f]{64}$/.test(models[0].id))
  } finally {
    service.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('provisional 条目不冒充可用：available:false 且保留 provisional 标记', async () => {
  const root = tempRoot()
  const {baseDir, loraDir} = makeDirs(root)
  writeModel(baseDir, 'fresh-base.safetensors', 909)
  writeModel(loraDir, 'fresh-lora.safetensors', 1001)
  const service = createModelService({root, roots: {base: [baseDir], lora: [loraDir]}})
  try {
    const result = await service.scan()
    const provisional = result.models.filter(model => model.provisional === true)
    assert.equal(provisional.length, 2)
    assert.ok(provisional.every(model => model.available === false), '临时条目不能标成可用')
    assert.ok(result.models.every(model => model.provisional !== true || model.available === false))
    await waitFor(() => service.scanState().scanning === false)
    const after = service.list()
    assert.equal(after.filter(model => model.provisional === true).length, 0)
    assert.ok(after.every(model => model.available === true))
  } finally {
    service.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('哈希读取/校验失败：不复用 old 行当 missing，暴露 warningCodes 且不谎报 100%', async () => {
  const root = tempRoot()
  const {baseDir, loraDir} = makeDirs(root)
  const alpha = writeModel(baseDir, 'alpha.safetensors', 1212)
  writeModel(loraDir, 'beta.safetensors', 1313)
  const service = createModelService({root, roots: {base: [baseDir], lora: [loraDir]}})
  try {
    await service.scan()
    await waitFor(() => service.scanState().scanning === false)
    const alphaBefore = service.list().find(model => model.name === 'alpha.safetensors')
    assert.ok(alphaBefore && alphaBefore.available === true)

    // 内容损坏（非 ENOENT）：文件仍在，旧档案行必须保留为可用。
    fs.writeFileSync(alpha, Buffer.alloc(8))

    const second = await service.scan()
    await waitFor(() => service.scanState().scanning === false)
    const state = service.scanState()
    assert.equal(state.scanning, false)
    assert.ok(state.warningCodes.length > 0, '必须向调用方暴露告警码')
    assert.ok(state.done < state.total, '有文件失败时不能上报全部指纹已完成')
    assert.ok(state.percent < 100)

    const models = service.list()
    const alphas = models.filter(model => model.name === 'alpha.safetensors')
    assert.equal(alphas.length, 1, '旧行与临时身份不得同名并存')
    assert.equal(alphas[0].id, alphaBefore.id)
    assert.equal(alphas[0].available, true, '读取/校验失败不得把旧模型标 missing')
    assert.equal(second.models.filter(model => model.name === 'alpha.safetensors').length, 1)
    const events = historyEvents(path.join(root, 'models.sqlite'))
    assert.equal(events.filter(event => event.event === 'missing').length, 0)
  } finally {
    service.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('哈希层只在 ENOENT 时给出可判定的缺失错误码', async () => {
  const root = tempRoot()
  const missing = path.join(root, 'gone.safetensors')
  const result = await hashPendingModels([{path: missing, kind: 'base', name: 'gone.safetensors'}], {})
  assert.equal(result.models.length, 0)
  assert.equal(result.warnings.length, 1)
  assert.equal(result.warnings[0].code, 'file_unreadable')
  assert.equal(result.warnings[0].osCode, 'ENOENT')
  fs.rmSync(root, {recursive: true, force: true})
})

// ---------------------------------------------------------------------------
// 绝对路径契约：多段相对路径里的分隔符不是绝对路径根（§3 第 1 条）
// ---------------------------------------------------------------------------

// 只有真正的绝对/UNC/盘符/URL/file: 形态才算绝对；目录层级分隔符
// （哪怕首段是大写或 CJK）只是相对路径的一部分。
const ACCEPTED_RELATIVE_NAMES = [
  // 回归点：旧正则用 (?:^|[^a-z0-9])/ 把 `L/`、`底/` 误判成根，整次扫描被拒。
  'SDXL/m.safetensors',
  'FLUX/dev.safetensors',
  '底模/m.safetensors',
  // 小写首段一直是对的，必须继续对。
  'krea2/x.safetensors',
  'moss/x.safetensors',
  'qwen3.5/base/model.safetensors',
  // 单段文件名、带空格与中文的多段路径。
  'x.safetensors',
  'SDXL/SDXL 1.0/foo bar.safetensors',
  'MOss/2026/深色/风格 v2.safetensors',
  // 反斜杠等价形态同样是相对路径。
  'a\\b\\c.safetensors',
  'Krea2\\sub\\x.safetensors',
  '底模\\子目录\\x.safetensors',
]

const REJECTED_ABSOLUTE_NAMES = [
  'C:/x/y.safetensors',
  'C:\\x\\y.safetensors',
  '/abs/x.safetensors',
  '\\abs\\x.safetensors',
  '\\\\srv\\share\\x.safetensors',
  '\\\\server\\share',
  'file:///C:/x.safetensors',
  'file:x.safetensors',
  'https://host/x.safetensors',
  'ftp://host/x.safetensors',
  // 内嵌 `..` 穿越（含反斜杠形态）仍然必须拒绝。
  '../x.safetensors',
  'a/../b.safetensors',
  'a\\..\\b.safetensors',
  'a/b/..',
  './x.safetensors',
  'a/./b.safetensors',
  'a//b.safetensors',
  'x.safetensors/',
  '/',
  '..',
  '',
  '   ',
]

test('绝对路径契约：多段相对路径（大写/CJK 首段）被接受，绝对/UNC/file:/URL 与 .. 穿越仍被拒绝', () => {
  for (const name of ACCEPTED_RELATIVE_NAMES) {
    assert.equal(isPublicRelativeName(name), true, `应当接受相对模型名 ${JSON.stringify(name)}`)
  }
  for (const name of REJECTED_ABSOLUTE_NAMES) {
    assert.equal(isPublicRelativeName(name), false, `仍应拒绝绝对/穿越名 ${JSON.stringify(name)}`)
  }
})

test('真实扫描含 SDXL/、FLUX/、底模/ 子目录的模型库成功入库，不再整单 incomplete_scan', async () => {
  const root = tempRoot()
  const {baseDir, loraDir} = makeDirs(root)
  const written = [
    writeModel(baseDir, path.join('SDXL', 'm.safetensors'), 2101),
    writeModel(baseDir, path.join('FLUX', 'dev.safetensors'), 2102),
    writeModel(baseDir, path.join('底模', 'm.safetensors'), 2103),
    writeModel(loraDir, path.join('SDXL', 'style.safetensors'), 2104),
    writeModel(loraDir, path.join('FLUX', 'detail.safetensors'), 2105),
    writeModel(loraDir, path.join('底模', '角色.safetensors'), 2106),
  ]
  assert.ok(written.every(file => fs.existsSync(file)))
  const service = createModelService({root, roots: {base: [baseDir], lora: [loraDir]}})
  try {
    // 旧实现会在这里抛 incomplete_scan（exposesAbsolutePath 误判），整库扫不进去。
    const result = await service.scan()
    const names = result.models.map(model => model.name)
    assert.ok(names.includes('SDXL/m.safetensors'), names.join(','))
    assert.ok(names.includes('FLUX/dev.safetensors'), names.join(','))
    assert.ok(names.includes('底模/m.safetensors'), names.join(','))
    await waitFor(() => service.scanState().scanning === false)
    const state = service.scanState()
    assert.equal(state.phase, 'done')
    assert.equal(state.error, '')
    assert.deepEqual(state.warningCodes, [])
    const models = service.list()
    assert.equal(models.length, 6)
    assert.ok(models.every(model => model.available === true), '真实扫描后全部模型必须可用')
    assert.ok(models.every(model => /^[0-9a-f]{64}$/.test(model.id)))
    assert.ok(models.every(model => isPublicRelativeName(model.name)))
    assert.equal(models.filter(model => model.kind === 'lora').length, 3)
    assert.equal(models.filter(model => model.kind === 'base').length, 3)
  } finally {
    service.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})
