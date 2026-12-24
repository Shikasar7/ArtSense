// 中文路径下的删除，以及"主动移除模型目录后仍能继续扫描"的回归。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createOnboardingTools} from '../service.js'
import {createModelService} from '../lib/p2-service.mjs'
import {removeFileSync, removeTreeSync} from '../lib/fs-remove.mjs'
import {studio} from '../studio.js'

const APP_ROOT = path.resolve(import.meta.dirname, '..')

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b7-'))
  t.after(() => removeTreeSync(root, {force: true}))
  return root
}

function writeModel(dir, name, seed) {
  const payload = Buffer.alloc(4)
  payload.writeUInt32LE(seed >>> 0, 0)
  let json = JSON.stringify({t: {dtype: 'F32', shape: [1], data_offsets: [0, 4]}})
  while (Buffer.byteLength(json) % 8 !== 0) json += ' '
  const header = Buffer.from(json, 'utf8')
  const size = Buffer.alloc(8)
  size.writeBigUInt64LE(BigInt(header.length), 0)
  fs.mkdirSync(dir, {recursive: true})
  const file = path.join(dir, name)
  fs.writeFileSync(file, Buffer.concat([size, header, payload]))
  return file
}

async function settled(read) {
  const deadline = Date.now() + 8000
  while (read()?.scanning !== false) {
    if (Date.now() > deadline) throw Error('等待扫描结束超时')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

// 这几个名字在受影响的 Node 版本上分别会"整个进程退出"和"静默不删"。
const CN_NAMES = ['工作室1', '素材库 2026', '我的图-AI', '软件', '下载']

test('removeFileSync / removeTreeSync 能真正删除中文路径', t => {
  const root = tempRoot(t)
  for (const name of CN_NAMES) {
    const dir = path.join(root, name)
    fs.mkdirSync(path.join(dir, '子目录', '更深一层'), {recursive: true})
    const file = path.join(dir, '文件1.txt')
    fs.writeFileSync(file, 'x')
    fs.writeFileSync(path.join(dir, '子目录', '更深一层', '图.png'), 'x')
    removeFileSync(file)
    assert.equal(fs.existsSync(file), false, `${name}：单个文件应已删除`)
    removeTreeSync(dir)
    assert.equal(fs.existsSync(dir), false, `${name}：整个目录应已删除`)
  }
})

test('force 只放过"不存在"，其他情况照常报错', t => {
  const missing = path.join(tempRoot(t), '不存在')
  removeFileSync(missing, {force: true})
  removeTreeSync(missing, {force: true})
  assert.throws(() => removeFileSync(missing), {code: 'ENOENT'})
  assert.throws(() => removeTreeSync(missing), {code: 'ENOENT'})
})

test('递归删除遇到目录链接只删链接，不会清空它指向的目录', t => {
  const root = tempRoot(t)
  const target = path.join(root, '真实模型')
  const holder = path.join(root, '待删目录')
  fs.mkdirSync(target)
  fs.mkdirSync(holder)
  fs.writeFileSync(path.join(target, 'keep.safetensors'), 'keep')
  fs.symlinkSync(target, path.join(holder, '链接'), 'junction')
  removeTreeSync(holder)
  assert.equal(fs.existsSync(holder), false)
  assert.equal(fs.readFileSync(path.join(target, 'keep.safetensors'), 'utf8'), 'keep')
})

test('数据目录是中文路径时，自检可用且不留下探针文件', t => {
  const root = tempRoot(t)
  for (const name of CN_NAMES) {
    const dataRoot = path.join(root, name)
    fs.mkdirSync(dataRoot)
    const info = createOnboardingTools({root: dataRoot}).dataDir()
    assert.equal(info.ok, true, `${name}：应判定为可写`)
    assert.deepEqual(fs.readdirSync(dataRoot), [], `${name}：不应残留探针文件`)
  }
})

test('运行时代码不直接调用 fs.rmSync', () => {
  const offenders = []
  const visit = dir => {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!['test', 'local-data', 'node_modules'].includes(entry.name)) visit(full)
      } else if (/\.m?js$/.test(entry.name) && /\brmSync\s*\(/.test(fs.readFileSync(full, 'utf8'))) {
        offenders.push(path.relative(APP_ROOT, full))
      }
    }
  }
  visit(APP_ROOT)
  assert.deepEqual(offenders, [], '请改用 lib/fs-remove.mjs')
})

test('移除一个模型目录后可以继续扫描，新模型也能登记', async t => {
  const temp = tempRoot(t)
  const [dirA, dirB, loraDir] = ['底模A', '底模B', 'lora'].map(name => path.join(temp, name))
  writeModel(dirA, 'alpha.safetensors', 1)
  writeModel(dirB, 'beta.safetensors', 2)
  // 同一份内容同时放在两个目录：移除 B 之后仍应可用。
  writeModel(dirA, 'shared.safetensors', 3)
  writeModel(path.join(dirB, 'aaa'), 'shared.safetensors', 3)
  writeModel(loraDir, 'style.safetensors', 4)
  const app = studio({root: path.join(temp, 'data'), client: null, gallery: false,
    service: {status: async () => ({online: false, canStart: false, message: ''})}})
  const settings = data => app.studioFeature('settings', data)
  const scan = async () => { await app.scanModels(); await settled(() => app.modelScanState()) }
  const available = () => app.models().filter(model => model.available).map(model => model.name).sort()
  try {
    await settings({action: 'dir-add', kind: 'model-base', dir: dirA})
    await settings({action: 'dir-add', kind: 'model-base', dir: dirB})
    await settings({action: 'dir-add', kind: 'model-lora', dir: loraDir})
    await scan()
    assert.deepEqual(available(), ['aaa/shared.safetensors', 'alpha.safetensors', 'beta.safetensors', 'style.safetensors'])

    await settings({action: 'dir-remove', kind: 'model-base', dir: dirB})
    // 还没重新扫描，已移除目录里的模型就不应再可用；两边都有的文件改用留下那份的名字。
    assert.deepEqual(available(), ['alpha.safetensors', 'shared.safetensors', 'style.safetensors'])

    writeModel(dirA, 'gamma.safetensors', 5)
    await scan()
    assert.equal(app.modelScanState().phase, 'done')
    assert.deepEqual(available(), ['alpha.safetensors', 'gamma.safetensors', 'shared.safetensors', 'style.safetensors'])

    // 加回来重新扫描，档案原样恢复。
    await settings({action: 'dir-add', kind: 'model-base', dir: dirB})
    await scan()
    assert.deepEqual(available(), ['aaa/shared.safetensors', 'alpha.safetensors', 'beta.safetensors', 'gamma.safetensors', 'style.safetensors'])
  } finally {
    app.close()
  }
})

test('模型档案更新失败时不移除目录，用户可以重试', t => {
  const temp = tempRoot(t)
  const dir = path.join(temp, '底模')
  fs.mkdirSync(dir)
  let broken = true
  const tools = createOnboardingTools({root: path.join(temp, 'data'), onModelDirRemoved: () => { if (broken) throw Error('locked') }})
  tools.add({kind: 'model-base', dir})
  assert.throws(() => tools.remove({kind: 'model-base', dir}), /目录未移除/)
  assert.equal(tools.directories().model.base.length, 1)
  broken = false
  assert.equal(tools.remove({kind: 'model-base', dir}).model.base.length, 0)
})

test('不是用户主动移除时，目录意外缺失的保护仍然生效', async t => {
  const temp = tempRoot(t)
  const [dirA, dirB] = ['a', 'b'].map(name => path.join(temp, name))
  writeModel(dirA, 'alpha.safetensors', 11)
  writeModel(dirB, 'beta.safetensors', 12)
  const data = path.join(temp, 'data')
  const before = createModelService({root: data, roots: {base: [dirA, dirB], lora: []}})
  await before.scan()
  await settled(() => before.scanState())
  before.close()
  // 绕过界面直接改了配置：没有经过 releaseRoot，档案必须保留。
  const after = createModelService({root: data, roots: {base: [dirA], lora: []}})
  try {
    await assert.rejects(() => after.scan(), {code: 'incomplete_scan'})
    assert.equal(after.list().filter(model => model.available).length, 2)
    assert.throws(() => after.releaseRoot({kind: 'vae', dir: dirB, remaining: []}), {code: 'invalid_roots'})
    assert.deepEqual(after.releaseRoot({kind: 'base', dir: dirB, remaining: [dirA]}), {released: 1})
    await after.scan()
    await settled(() => after.scanState())
    assert.deepEqual(after.list().filter(model => model.available).map(model => model.name), ['alpha.safetensors'])
  } finally {
    after.close()
  }
})
