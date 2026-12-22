import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {createHash} from 'node:crypto'
import {buildAutoMask} from '../lib/auto-mask.mjs'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1)
    }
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

function makePng({
  width = 6,
  height = 4,
  colorType = 2,
  bitDepth = 8,
  interlace = 0,
  beforeIdat = [],
} = {}) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = bitDepth
  header[9] = colorType
  header[10] = 0
  header[11] = 0
  header[12] = interlace
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 1
  const bytesPerChannel = bitDepth === 16 ? 2 : 1
  const scanlines = []
  for (let y = 0; y < height; y += 1) {
    scanlines.push(Buffer.from([0]))
    for (let x = 0; x < width; x += 1) {
      const pixel = Buffer.alloc(channels * bytesPerChannel, 96 + ((x + y) % 20))
      pixel[0] = 140
      if (channels > 1) pixel[bytesPerChannel] = 100
      if (channels > 2) pixel[2 * bytesPerChannel] = 60
      if (colorType === 6) pixel[3 * bytesPerChannel] = 255
      scanlines.push(pixel)
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', header),
    ...beforeIdat,
    chunk('IDAT', zlib.deflateSync(Buffer.concat(scanlines))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function maskPng(width = 6, height = 4, right = false) {
  const split = Math.max(1, Math.floor(width / 2))
  const rows = []
  for (let y = 0; y < height; y += 1) {
    rows.push(Buffer.from([0]))
    for (let x = 0; x < width; x += 1) {
      const white = right ? x >= split : x < split
      rows.push(Buffer.from([white ? 255 : 0]))
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-auto-mask-'))
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))
  return root
}

function fakeStudio(bytes, mime = 'image/png', value) {
  return {
    image(id) {
      if (id !== 'image-1') throw Error('missing')
      return value ?? {bytes, mime}
    },
  }
}

function baseInput(root, imageBytes, extra = {}) {
  return {
    root,
    client: {sentinel: 'client'},
    workflows: [{id: 'studio23-qwen'}],
    family: 'qwen',
    studio: fakeStudio(imageBytes),
    editSource: {source: 'studio', id: 'image-1'},
    instruction: '把杯子改成蓝色',
    vision: {adapter: 'test-vision'},
    ...extra,
  }
}

test('前检可信原图并向 segmentRegion 传入完整接口与原始 bytes', async (t) => {
  const root = tempRoot(t)
  const imageBytes = makePng()
  const maskBytes = maskPng()
  const input = baseInput(root, imageBytes, {instruction: '  把杯子改成蓝色，保持背景不变。  '})
  const calls = []
  const result = await buildAutoMask({
    ...input,
    segmentRegion(args) {
      calls.push(args)
      return {mask: maskBytes, confidence: 0.92, coverage: 0.25, featherPx: 4}
    },
  })

  assert.equal(calls.length, 1)
  assert.deepEqual(Object.keys(calls[0]).sort(), [
    'bytes', 'client', 'editSource', 'family', 'height', 'imageDigest',
    'instruction', 'position', 'root', 'studio', 'target', 'vision', 'width', 'workflows',
  ])
  assert.equal(calls[0].client, input.client)
  assert.equal(calls[0].workflows, input.workflows)
  assert.equal(calls[0].family, 'qwen')
  assert.equal(calls[0].root, root)
  assert.equal(calls[0].studio, input.studio)
  assert.deepEqual(calls[0].editSource, {source: 'studio', id: 'image-1'})
  assert.equal(calls[0].width, 6)
  assert.equal(calls[0].height, 4)
  assert.equal(calls[0].imageDigest, createHash('sha256').update(imageBytes).digest('hex'))
  assert.equal(calls[0].target, 'cup')
  assert.equal(calls[0].position, '')
  assert.equal(calls[0].vision, input.vision)
  assert.equal(calls[0].instruction, input.instruction)
  assert.equal(Buffer.isBuffer(calls[0].bytes), true)
  assert.deepEqual(calls[0].bytes, imageBytes)

  assert.equal(result.imageDigest, calls[0].imageDigest)
  assert.equal(result.mask.source, 'reference')
  assert.equal(result.mask.polarity, 'white_edit')
  assert.equal(result.mask.id, createHash('sha256').update(maskBytes).digest('hex') + '.png')
  assert.deepEqual(result.summary, {
    target: 'cup',
    confidence: 0.92,
    coverage: 0.25,
    featherPx: 4,
  })
  assert.deepEqual(fs.readFileSync(path.join(root, 'local-masks', result.mask.id)), maskBytes)
})

test('定位优先中英映射，未知中文交给视觉，target 可空且多目标先询问', async (t) => {
  const cases = [
    ['把杯子改成蓝色', undefined, 'cup', ''],
    ['把左侧的茶杯移除', undefined, 'cup', 'left'],
    ['replace the bottle on the right with a glass', undefined, 'bottle', 'right'],
    ['把中间的未知摆件改成绿色', undefined, '未知摆件', 'center'],
    ['直接改成蓝色', undefined, '', ''],
    ['把杯子改成蓝色', 'teapot', 'teapot', ''],
    ['把杯子改成蓝色', '花瓶', 'vase', ''],
  ]
  for (const [instruction, target, expectedTarget, expectedPosition] of cases) {
    const root = tempRoot(t)
    const imageBytes = makePng()
    let seen
    await buildAutoMask({
      ...baseInput(root, imageBytes, {instruction, ...(target === undefined ? {} : {target})}),
      segmentRegion(args) {
        seen = args
        return {mask: maskPng(), confidence: 0.8, coverage: 0.25, featherPx: 2}
      },
    })
    assert.equal(seen.target, expectedTarget)
    assert.equal(seen.position, expectedPosition)
    assert.equal(seen.instruction, instruction)
  }

  for (const instruction of [
    '把杯子和盘子都改成蓝色',
    'remove the cup and bottle',
  ]) {
    const root = tempRoot(t)
    let called = false
    await assert.rejects(
      () => buildAutoMask({
        ...baseInput(root, makePng(), {instruction}),
        segmentRegion() {
          called = true
          return {mask: maskPng(), confidence: 0.8, coverage: 0.25, featherPx: 2}
        },
      }),
      /多个|指定/,
    )
    assert.equal(called, false)
  }

  const root = tempRoot(t)
  await assert.rejects(
    () => buildAutoMask({
      ...baseInput(root, makePng(), {target: '../cup'}),
      segmentRegion() { throw Error('should not run') },
    }),
    /target|物体/,
  )
})

test('只读取受信来源并拒绝不透明/非 8 位/损坏 PNG', async (t) => {
  const root = tempRoot(t)
  const base = {
    root,
    client: {},
    workflows: [],
    family: 'qwen',
    editSource: {source: 'studio', id: 'image-1'},
    instruction: '把杯子改成蓝色',
    segmentRegion() { throw Error('should not run') },
  }
  await assert.rejects(
    () => buildAutoMask({...base, studio: fakeStudio(makePng({colorType: 6}))}),
    /透明|alpha|8 位/i,
  )
  await assert.rejects(
    () => buildAutoMask({...base, studio: fakeStudio(makePng({bitDepth: 16}))}),
    /8 位/,
  )
  await assert.rejects(
    () => buildAutoMask({
      ...base,
      studio: fakeStudio(makePng({beforeIdat: [chunk('tRNS', Buffer.alloc(6, 0))]})),
    }),
    /透明|tRNS/,
  )
  await assert.rejects(
    () => buildAutoMask({...base, editSource: {source: 'file', id: 'C:/private.png'}}),
    /来源|编号|原图/,
  )
  await assert.rejects(
    () => buildAutoMask({...base, editSource: {source: 'studio', id: '../private'}}),
    /编号|来源/,
  )
  await assert.rejects(
    () => buildAutoMask({...base, studio: fakeStudio(Buffer.alloc(0), 'image/png', Promise.resolve({}))}),
    /同步|登记|格式/,
  )
})

test('遮罩结果必须同尺寸且有效，失败时不登记也不写缓存', async (t) => {
  const root = tempRoot(t)
  const imageBytes = makePng()
  const base = baseInput(root, imageBytes)
  await assert.rejects(
    () => buildAutoMask({
      ...base,
      segmentRegion() {
        return {mask: maskPng(4, 2), confidence: 0.9, coverage: 0.5, featherPx: 2}
      },
    }),
    /尺寸/,
  )
  await assert.rejects(
    () => buildAutoMask({
      ...base,
      segmentRegion() {
        return {mask: Buffer.from('not-png'), confidence: 0.9, coverage: 0.5, featherPx: 2}
      },
    }),
    /遮罩|PNG/,
  )
  await assert.rejects(
    () => buildAutoMask({
      ...base,
      segmentRegion() {
        return {mask: maskPng(), confidence: 1.2, coverage: 0.5, featherPx: 2}
      },
    }),
    /置信度/,
  )
  assert.equal(fs.existsSync(path.join(root, 'local-masks')), false)
  assert.equal(fs.existsSync(path.join(root, 'auto-masks')), false)
})

test('同原图同目标位置可复用遮罩，不同目标、位置或不完整缓存不复用', async (t) => {
  const root = tempRoot(t)
  const imageBytes = makePng()
  let calls = 0
  const run = (instruction, extra = {}) => buildAutoMask({
    ...baseInput(root, imageBytes, {instruction, ...extra}),
    segmentRegion(args) {
      calls += 1
      return {
        mask: args.position === 'left' ? maskPng(6, 4, false) : maskPng(6, 4, true),
        confidence: 0.9,
        coverage: 0.25,
        featherPx: 3,
      }
    },
  })

  const first = await run('把杯子改成蓝色')
  const reused = await run('移除杯子')
  assert.equal(calls, 1)
  assert.equal(reused.mask.id, first.mask.id)
  assert.deepEqual(reused.summary, first.summary)

  const left = await run('把左边的杯子改成蓝色')
  assert.equal(calls, 2)
  assert.equal(left.summary.target, 'cup')
  const leftAgain = await run('把左侧杯子移除')
  assert.equal(calls, 2)
  assert.equal(leftAgain.mask.id, left.mask.id)

  const plate = await run('把盘子改成蓝色')
  assert.equal(calls, 3)
  assert.equal(plate.summary.target, 'plate')

  await run('左边改成蓝色')
  await run('右边改成蓝色')
  assert.equal(calls, 5)
  await run('左边改成蓝色')
  assert.equal(calls, 5)

  const cacheDir = path.join(root, 'auto-masks')
  const file = fs.readdirSync(cacheDir).find(name => {
    const saved = JSON.parse(fs.readFileSync(path.join(cacheDir, name), 'utf8'))
    return saved.target === 'cup' && saved.position === ''
  })
  assert.ok(file)
  const cacheFile = path.join(cacheDir, file)
  const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
  saved.position = saved.position === 'left' ? 'right' : 'left'
  fs.writeFileSync(cacheFile, JSON.stringify(saved))
  await run('把杯子改成蓝色')
  assert.equal(calls, 6)
})
