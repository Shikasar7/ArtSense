import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assertUpscalePlanAvailable,
  buildUpscaleWorkflow,
  comfyCapabilities,
  genericUpscaleModels,
  publicCapabilities,
  resolveUpscalePlan,
  upscaleModelScale,
  upscaleTargetSize,
} from '../lib/c2-up-comfy.mjs'
import {createUpscale} from '../lib/c2-upscale.mjs'

// 真实 upscale_models 里常见命名，用来锁住倍率解析契约。
const MODELS = [
  '4x-UltraSharp.pth',
  'RealESRGAN_x2plus.pth',
  'RealESRGAN_x4plus.pth',
  'RealESRGAN_x4plus_anime_6B.pth',
  '2xNomosUni.pth',
  '2x_Anime.pth',
  '4x_foolhardy_Remacri.pth',
]

function nodesFor(models) {
  return {
    LoadImage: {input: {required: {image: ['IMAGE']}}},
    UpscaleModelLoader: {input: {required: {model_name: ['COMBO', {options: models}]}}},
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
    SaveImage: {input: {required: {images: ['IMAGE'], filename_prefix: ['STRING']}}},
  }
}

// 只带 PNG 签名 + IHDR 的最小图片：inspectImageBytes 只读尺寸头。
function pngBytes(width, height) {
  const bytes = Buffer.alloc(33)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  bytes[24] = 8
  bytes[25] = 2
  return bytes
}

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b5-upscale-'))
}

async function waitForStatus(upscale, jobId) {
  let status = {status: 'running'}
  for (let attempt = 0; attempt < 200; attempt += 1) {
    status = await upscale.run({action: 'status', jobId})
    if (status.status !== 'running') return status
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return status
}

test('upscaleModelScale 从真实模型名解析 2/3/4/8 倍，未知返回 0（不再猜 4x）', () => {
  const cases = new Map([
    ['RealESRGAN_x2plus.pth', 2],
    ['RealESRGAN_x4plus.pth', 4],
    ['RealESRGAN_x4plus_anime_6B.pth', 4],
    ['4x-UltraSharp.pth', 4],
    ['2xNomosUni.pth', 2],
    ['2x_Anime.pth', 2],
    ['4x_foolhardy_Remacri.pth', 4],
    ['8x_NMKD-Superscale.pth', 8],
    ['003_realSR_BSRGAN_DFOWMFC_s64w8_SwinIR-L_x4_GAN.pth', 4],
    ['SwinIR_x2.pth', 2],
    ['upscale_models/REALESRGAN_X2PLUS.PTH', 2],
    ['4x-UltraSharp_x4.pth', 4],
  ])
  for (const [name, expected] of cases) {
    assert.equal(upscaleModelScale(name), expected, name)
  }
  for (const name of ['UnknownModel.pth', 'UltraSharp.pth', 'anime_6B.pth', 'model_v2.pth', '', null, 42]) {
    assert.equal(upscaleModelScale(name), 0, String(name))
  }
  // 已知模型族但文件名没有倍率：识别为通用放大模型，但倍率如实为 0，不伪装成 4x。
  const listed = genericUpscaleModels(nodesFor(['UltraSharp.pth', '2xNomosUni.pth']))
  assert.deepEqual(listed, [
    {name: '2xNomosUni.pth', scale: 2},
    {name: 'UltraSharp.pth', scale: 0},
  ])
  const publicInfo = publicCapabilities(comfyCapabilities(nodesFor(['UltraSharp.pth', 'RealESRGAN_x2plus.pth'])))
  assert.deepEqual(
    publicInfo.upscaleModels.map(item => [item.name, item.scale]),
    [['RealESRGAN_x2plus.pth', 2], ['UltraSharp.pth', 0]],
  )
})

test('1.5x 请求在 4x 原生模型上用精确尺寸 ImageScale，放大节点不产出最终倍率', () => {
  const capabilities = comfyCapabilities(nodesFor(MODELS))
  // 自动选择会优先挑刚好覆盖 1.5x 的最小原生倍率（2x）；这里固定用 4x 模型验证原先出问题的路径。
  const auto = resolveUpscalePlan({capabilities, scale: 1.5})
  assert.equal(auto.nativeScale, 2)
  assert.equal(upscaleModelScale(auto.model), 2)
  const plan = resolveUpscalePlan({capabilities, scale: 1.5, model: '4x-UltraSharp.pth'})
  assert.equal(plan.engine, 'upscale-model')
  assert.equal(upscaleModelScale(plan.model), 4)
  assert.equal(plan.nativeScale, 4)

  const built = buildUpscaleWorkflow({plan, uploadedName: 'input.png', width: 320, height: 240, scale: 1.5})
  const classes = Object.values(built.workflow).map(node => node.class_type)
  assert.deepEqual(classes, ['LoadImage', 'UpscaleModelLoader', 'ImageUpscaleWithModel', 'ImageScale', 'SaveImage'])
  assert.equal(built.nativeScale, 4)
  assert.equal(built.pureNative, false)
  assert.equal(built.workflow[2].inputs.model_name, '4x-UltraSharp.pth')
  // 放大节点只负责原生 4x：没有任何 scale_by / width 参数替它“宣告”最终倍率。
  assert.deepEqual(Object.keys(built.workflow[3].inputs).sort(), ['image', 'upscale_model'])
  const scaled = Object.values(built.workflow).filter(node => node.inputs && Object.hasOwn(node.inputs, 'scale_by'))
  assert.equal(scaled.length, 0)
  // 最后一步按原图 × 1.5 的精确尺寸收口。
  assert.equal(built.workflow[4].class_type, 'ImageScale')
  assert.equal(built.workflow[4].inputs.width, Math.round(320 * 1.5))
  assert.equal(built.workflow[4].inputs.height, Math.round(240 * 1.5))
  assert.deepEqual(
    {width: built.workflow[4].inputs.width, height: built.workflow[4].inputs.height},
    {width: 480, height: 360},
  )
  assert.equal(built.workflow[4].inputs.scale_by, undefined)
  assert.equal(built.targetWidth, 480)
  assert.equal(built.targetHeight, 360)

  // 非 8 倍数原图也精确按请求倍率输出（ImageScale 是像素节点，没有潜空间 8 倍数约束）。
  const odd = buildUpscaleWorkflow({plan, uploadedName: 'input.png', width: 100, height: 80, scale: 1.5})
  assert.deepEqual(upscaleTargetSize(100, 80, 1.5), {width: 150, height: 120})
  assert.equal(odd.workflow[4].inputs.width, 150)
  assert.equal(odd.workflow[4].inputs.height, 120)
  assert.equal(odd.targetWidth, Math.round(100 * 1.5))
  assert.equal(odd.targetHeight, Math.round(80 * 1.5))
  // 原生倍率未知的模型同样用精确尺寸兜底，永远不会走“同倍率即原生”的捷径。
  const unknown = resolveUpscalePlan({capabilities: comfyCapabilities(nodesFor(['UltraSharp.pth'])), scale: 4, model: 'UltraSharp.pth'})
  assert.equal(unknown.nativeScale, 0)
  const unknownBuilt = buildUpscaleWorkflow({plan: unknown, uploadedName: 'input.png', width: 320, height: 240, scale: 4})
  assert.equal(unknownBuilt.pureNative, false)
  assert.equal(unknownBuilt.workflow[4].class_type, 'ImageScale')
  assert.equal(unknownBuilt.workflow[4].inputs.width, 1280)
})

test('2x 请求在 2x 原生模型上保持纯原生路径，不补缩放节点', () => {
  const capabilities = comfyCapabilities(nodesFor(MODELS))
  const plan = resolveUpscalePlan({capabilities, scale: 2})
  assert.equal(plan.engine, 'upscale-model')
  assert.equal(plan.nativeScale, 2)
  assert.equal(upscaleModelScale(plan.model), 2)
  const built = buildUpscaleWorkflow({plan, uploadedName: 'input.png', width: 320, height: 240, scale: 2})
  const classes = Object.values(built.workflow).map(node => node.class_type)
  assert.deepEqual(classes, ['LoadImage', 'UpscaleModelLoader', 'ImageUpscaleWithModel', 'SaveImage'])
  assert.equal(built.pureNative, true)
  assert.equal(built.targetWidth, 640)
  assert.equal(built.targetHeight, 480)
  assert.equal(built.workflow[3].class_type, 'ImageUpscaleWithModel')
  assert.equal(built.workflow[4].class_type, 'SaveImage')
  assert.equal(built.workflow[4].inputs.images[0], '3')
})

test('执行前复核：模型下架后 assertUpscalePlanAvailable 直接拒绝', () => {
  const capabilities = comfyCapabilities(nodesFor(MODELS))
  const plan = resolveUpscalePlan({capabilities, scale: 4, model: '4x-UltraSharp.pth'})
  assert.equal(plan.model, '4x-UltraSharp.pth')
  assert.equal(assertUpscalePlanAvailable(capabilities, plan), plan)
  const stale = comfyCapabilities(nodesFor(['2x_Anime.pth']))
  assert.throws(() => assertUpscalePlanAvailable(stale, plan), /没有此放大模型，请先重新扫描 upscale_models 目录/)
  const seedPlan = {engine: 'seedvr2-7b', unet: 'seedvr2_7b_int8_convrot.safetensors', vae: 'seedvr2_ema_vae_fp16.safetensors'}
  assert.throws(
    () => assertUpscalePlanAvailable(comfyCapabilities(nodesFor([])), seedPlan),
    /SeedVR2 7B 当前不可用/,
  )
})

test('executeJob 在放大模型失效时拒绝提交，不调用 ComfyUI 队列', async () => {
  const root = tempRoot()
  let calls = 0
  let submitted = 0
  const client = {
    async objectInfo() {
      calls += 1
      // 规划时还在，执行时已被移走/改名。
      return calls === 1 ? nodesFor(['4x-UltraSharp.pth']) : nodesFor(['2x_Anime.pth'])
    },
    async uploadImage() {
      throw Error('模型失效时不应上传临时输入')
    },
    async queuePrompt() {
      submitted += 1
      return 'prompt-should-not-exist'
    },
    async history() {
      return null
    },
    async view() {
      return Buffer.alloc(0)
    },
  }
  const upscale = createUpscale({
    root,
    studio: {image: async () => ({bytes: pngBytes(320, 240), mime: 'image/png'})},
    client,
  })
  try {
    const started = await upscale.run({action: 'start', imageId: 'studio-image-1', scale: 4})
    assert.equal(started.status, 'running')
    const status = await waitForStatus(upscale, started.jobId)
    assert.equal(status.status, 'error')
    assert.match(status.error, /没有此放大模型，请先重新扫描 upscale_models 目录/)
    assert.equal(submitted, 0)
    assert.ok(calls >= 2)
  } finally {
    await upscale.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('1.5x 任务按精确目标尺寸收口并记录请求倍率', async () => {
  const root = tempRoot()
  let workflow = null
  const client = {
    async objectInfo() {
      return nodesFor(['4x-UltraSharp.pth', 'RealESRGAN_x2plus.pth'])
    },
    async uploadImage() {
      return 'studio-upscale-input.png'
    },
    async queuePrompt(graph) {
      workflow = graph
      return 'prompt-1'
    },
    async history() {
      return {outputs: {5: {images: [{filename: 'out.png', subfolder: '', type: 'output'}]}}}
    },
    async view() {
      return pngBytes(480, 360)
    },
  }
  const upscale = createUpscale({
    root,
    studio: {image: async () => ({bytes: pngBytes(320, 240), mime: 'image/png'})},
    client,
  })
  try {
    const started = await upscale.run({
      action: 'start',
      imageId: 'studio-image-2',
      scale: 1.5,
      model: '4x-UltraSharp.pth',
    })
    const status = await waitForStatus(upscale, started.jobId)
    assert.equal(status.status, 'done', status.error)
    assert.ok(workflow)
    assert.equal(workflow[4].class_type, 'ImageScale')
    assert.equal(workflow[4].inputs.width, Math.round(320 * 1.5))
    assert.equal(workflow[4].inputs.height, Math.round(240 * 1.5))
    assert.equal(workflow[4].inputs.scale_by, undefined)
    const listed = await upscale.run({action: 'list', imageId: 'studio-image-2'})
    assert.equal(listed.versions.length, 1)
    assert.equal(listed.versions[0].scale, 1.5)
    assert.equal(listed.versions[0].width, 480)
    assert.equal(listed.versions[0].height, 360)
    assert.equal(listed.versions[0].model, '4x-UltraSharp.pth')
  } finally {
    await upscale.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})
