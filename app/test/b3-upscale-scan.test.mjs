import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {
  buildUpscaleWorkflow,
  comfyCapabilities,
  genericUpscaleModels,
  isGenericUpscaleModel,
  publicCapabilities,
  resolveUpscalePlan,
  upscaleModelScale,
} from '../lib/c2-up-comfy.mjs'
import {createModelService} from '../lib/p2-service.mjs'
import {hashPendingModels, scanModels} from '../lib/p2-scan.mjs'
import {SERVER_INFO} from '../../server/mcp-server.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(APP_ROOT, '..')
const readText = file => fs.readFileSync(file, 'utf8')
const repoFile = (...parts) => path.join(REPO_ROOT, ...parts)

const GENERIC_NODES = {
  LoadImage: {input: {required: {image: ['IMAGE']}}},
  UpscaleModelLoader: {
    input: {
      required: {
        model_name: ['COMBO', {options: ['4x-UltraSharp.pth', 'RealESRGAN_x4plus.pth', '2x_Anime.pth', 'seedvr2_7b_int8_convrot.safetensors']}],
      },
    },
  },
  ImageUpscaleWithModel: {input: {required: {upscale_model: ['UPSCALE_MODEL'], image: ['IMAGE']}}},
  ImageScale: {
    input: {
      required: {
        upscale_method: ['lanczos', 'bicubic'],
        width: ['INT'],
        height: ['INT'],
        crop: ['disabled', 'center'],
      },
    },
  },
  ImageScaleBy: {input: {required: {upscale_method: ['lanczos', 'bicubic'], scale_by: ['FLOAT']}}},
  SaveImage: {input: {required: {images: ['IMAGE'], filename_prefix: ['STRING']}}},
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

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b3-scan-'))
}

function writeModel(dir, name, seed) {
  const file = path.join(dir, name)
  fs.mkdirSync(path.dirname(file), {recursive: true})
  fs.writeFileSync(file, safetensorsBytes(seed))
  return file
}

function writeRoots(root, baseDir, loraDir) {
  fs.writeFileSync(path.join(root, 'model-roots.json'), JSON.stringify({base: [baseDir], lora: [loraDir]}))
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

test('通用放大模型识别：不再只认 SeedVR2 7B INT8', () => {
  assert.equal(isGenericUpscaleModel('4x-UltraSharp.pth'), true)
  assert.equal(isGenericUpscaleModel('RealESRGAN_x4plus.pth'), true)
  assert.equal(isGenericUpscaleModel('2x_Anime.pth'), true)
  assert.equal(isGenericUpscaleModel('seedvr2_7b_int8_convrot.safetensors'), false)
  assert.equal(isGenericUpscaleModel('not-a-model.txt'), false)
  assert.equal(upscaleModelScale('4x-UltraSharp.pth'), 4)
  assert.equal(upscaleModelScale('RealESRGAN_x4plus.pth'), 4)
  assert.equal(upscaleModelScale('2x_Anime.pth'), 2)
})

test('只有通用放大节点与模型时也能判定超分可用', () => {
  const capabilities = comfyCapabilities(GENERIC_NODES)
  assert.equal(capabilities.available, true)
  assert.equal(capabilities.generic.available, true)
  assert.equal(capabilities.seedvr2.available, false)
  assert.deepEqual(genericUpscaleModels(GENERIC_NODES).map(item => item.name), [
    '2x_Anime.pth', '4x-UltraSharp.pth', 'RealESRGAN_x4plus.pth',
  ])
  const publicInfo = publicCapabilities(capabilities)
  assert.equal(publicInfo.available, true)
  assert.equal(publicInfo.engine, 'upscale-model')
  assert.equal(publicInfo.engines.length, 2)
  assert.equal(publicInfo.upscaleModels.length, 3)
})

test('4x 请求优先通用 4x 放大模型，并生成 UpscaleModelLoader 工作流', () => {
  const capabilities = comfyCapabilities(GENERIC_NODES)
  const plan = resolveUpscalePlan({capabilities, scale: 4})
  assert.equal(plan.engine, 'upscale-model')
  assert.equal(plan.model, '4x-UltraSharp.pth')
  assert.equal(plan.nativeScale, 4)
  const built = buildUpscaleWorkflow({plan, uploadedName: 'input.png', width: 100, height: 80, scale: 4})
  const classes = Object.values(built.workflow).map(node => node.class_type)
  assert.deepEqual(classes, ['LoadImage', 'UpscaleModelLoader', 'ImageUpscaleWithModel', 'SaveImage'])
  assert.equal(built.targetWidth, 400)
  assert.equal(built.targetHeight, 320)
  assert.equal(built.workflow[2].inputs.model_name, '4x-UltraSharp.pth')
})

test('非原生倍率改用精确尺寸 ImageScale，显式模型与未知模型按契约处理', () => {
  const capabilities = comfyCapabilities(GENERIC_NODES)
  const plan = resolveUpscalePlan({capabilities, scale: 4, model: '2x_Anime.pth'})
  assert.equal(plan.model, '2x_Anime.pth')
  const built = buildUpscaleWorkflow({plan, uploadedName: 'input.png', width: 100, height: 80, scale: 4})
  const classes = Object.values(built.workflow).map(node => node.class_type)
  assert.deepEqual(classes, ['LoadImage', 'UpscaleModelLoader', 'ImageUpscaleWithModel', 'ImageScale', 'SaveImage'])
  // 目标是原图 × 请求倍率的精确尺寸，而不是按原生倍率反推的浮点比例。
  assert.equal(built.workflow[4].inputs.width, 400)
  assert.equal(built.workflow[4].inputs.height, 320)
  assert.equal(built.workflow[4].inputs.scale_by, undefined)
  assert.throws(() => resolveUpscalePlan({capabilities, scale: 2, model: 'nope.pth'}), /没有此放大模型/)
  assert.throws(() => resolveUpscalePlan({capabilities, scale: 3}), /倍率仅支持/)
  assert.throws(() => resolveUpscalePlan({capabilities, scale: 2, engine: 'seedvr2-7b'}), /SeedVR2 7B 当前不可用/)
})

test('渐进扫描先入库立即可用，后台再补真实指纹', async () => {
  const root = tempRoot()
  const baseDir = path.join(root, 'models', 'base')
  const loraDir = path.join(root, 'models', 'lora')
  fs.mkdirSync(baseDir, {recursive: true})
  fs.mkdirSync(loraDir, {recursive: true})
  const fileA = writeModel(baseDir, 'a.safetensors', 1)
  const fileB = writeModel(loraDir, 'b.safetensors', 2)
  const roots = {base: [baseDir], lora: [loraDir]}
  const cache = new Map()
  const progress = []
  const fast = await scanModels(roots, {
    cache,
    progressive: true,
    onProgress: event => progress.push(event),
  })
  assert.equal(fast.models.length, 2)
  assert.ok(fast.models.every(model => model.provisional === true))
  assert.ok(fast.models.every(model => /^[0-9a-f]{64}$/.test(model.id)))
  assert.equal(fast.pending.length, 2)
  assert.ok(progress.length > 0)
  // 文件名可立即显示，指纹在后台
  assert.deepEqual(fast.models.map(model => model.name).sort(), ['a.safetensors', 'b.safetensors'])

  const hashed = await hashPendingModels(fast.pending, {cache, onProgress: event => progress.push(event)})
  assert.equal(hashed.models.length, 2)
  assert.ok(hashed.models.every(model => model.provisional === undefined))
  assert.ok(hashed.models.every(model => /^[0-9a-f]{64}$/.test(model.sha256)))
  assert.ok(hashed.byPath.get(fileA))
  assert.ok(hashed.byPath.get(fileB))

  // 二次扫描命中指纹缓存：不再读取文件内容。
  const again = await scanModels(roots, {cache, progressive: true})
  assert.equal(again.models.length, 2)
  assert.ok(again.models.every(model => model.provisional === undefined))
  assert.equal(again.pending.length, 0)
  assert.equal(again.stats.cached, 2)
  assert.equal(again.stats.hashed, 0)
  fs.rmSync(root, {recursive: true, force: true})
})

test('模型服务扫描立即返回并暴露实时进度，后台完成后写入真实指纹', async () => {
  const root = tempRoot()
  const baseDir = path.join(root, 'models', 'base')
  const loraDir = path.join(root, 'models', 'lora')
  fs.mkdirSync(baseDir, {recursive: true})
  fs.mkdirSync(loraDir, {recursive: true})
  writeModel(baseDir, 'base-a.safetensors', 11)
  writeModel(loraDir, 'lora-b.safetensors', 22)
  writeRoots(root, baseDir, loraDir)
  const service = createModelService({root, roots: {base: [baseDir], lora: [loraDir]}})
  try {
    const result = await service.scan()
    assert.equal(result.models.length, 2)
    assert.equal(typeof result.scan, 'object')
    assert.equal(typeof result.scan.scanning, 'boolean')
    await waitFor(() => service.scanState().scanning === false)
    const state = service.scanState()
    assert.equal(state.phase, 'done')
    assert.equal(state.percent, 100)
    const models = service.list()
    assert.equal(models.length, 2)
    assert.ok(models.every(model => model.provisional === undefined))
    assert.ok(models.every(model => /^[0-9a-f]{64}$/.test(model.id)))

    // 再扫一次：全部命中指纹缓存，立即完成且不再标记 provisional。
    const again = await service.scan()
    assert.equal(again.models.length, 2)
    assert.ok(again.models.every(model => model.provisional === undefined))
    assert.equal(again.scan.percent, 100)
  } finally {
    service.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('版本与接线：v1.2.x、MCP 扫描进度、前端展示引擎与进度', () => {
  const plugin = JSON.parse(readText(repoFile('plugin.json')))
  const pkg = JSON.parse(readText(path.join(APP_ROOT, 'package.json')))
  // 版本断言只比真实常量，不做 minor>=N 或源码正则（避免"改文档就变绿"）。
  assert.equal(SERVER_INFO.version, plugin.version, 'MCP serverInfo 版本必须与 plugin.json 一致')
  assert.equal(pkg.version, plugin.version, 'app/package.json 版本必须与 plugin.json 一致')
  const server = readText(repoFile('server', 'mcp-server.mjs'))
  assert.match(server, /'scan-state'/)
  assert.match(server, /action: 'model-scan-state'/)

  const manage = readText(path.join(APP_ROOT, 'ui', 'c2-manage.js'))
  assert.match(manage, /重新扫描模型/)
  assert.match(manage, /model-scan-state/)
  // 术语统一为「校验值」，且读取失败时不能宣称全部入库。
  assert.match(manage, /待算校验值/)
  assert.match(manage, /warningCodes/)
  assert.doesNotMatch(manage, /指纹/)

  const upscaleUi = readText(path.join(APP_ROOT, 'ui', 'c2-upscale.js'))
  assert.match(upscaleUi, /upscale-model/)
  assert.match(upscaleUi, /upscaleModels/)
  assert.match(upscaleUi, /通用放大模型/)
})
