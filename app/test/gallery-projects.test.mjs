import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createGalleryStore } from '../lib/gallery-store.mjs'
import { gallerySources } from '../lib/gallery-sources.mjs'
import { renameGalleryProject, setGalleryProjectCover } from '../lib/gallery-projects.mjs'
import { buildAutoMask } from '../lib/auto-mask.mjs'
import { regionPixels } from '../lib/region-render.mjs'
import { grayPng } from '../lib/region-png.mjs'

function pngBytes(seed = 1) {
  const buf = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
    0x00, 0x00, 0x00, 0x04, 0x74, 0x45, 0x58, 0x74,
    0x61, 0x3d, 0x30 + (seed % 10), 0x30 + ((seed >> 4) % 10),
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ])
  return buf
}

function writeImg(filePath, seed) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, pngBytes(seed))
}

test('作品库过滤 AI 质检裁切图，保留成品拼图并提取项目名与 isOverview 标记', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-gallery-proj-'))
  const dataRoot = path.join(base, 'local-data')
  const rendersRoot = path.join(base, 'renders')
  fs.mkdirSync(dataRoot, { recursive: true })
  fs.mkdirSync(rendersRoot, { recursive: true })

  fs.writeFileSync(
    path.join(dataRoot, 'gallery-roots.json'),
    JSON.stringify({
      version: 1,
      roots: [{ dir: rendersRoot, source: 'legacy', section: 'daily' }],
    }),
  )

  // Normal project images + overview collage
  writeImg(path.join(rendersRoot, '角色设计-A', '01_final.png'), 1)
  writeImg(path.join(rendersRoot, '角色设计-A', '02_final.png'), 2)
  writeImg(path.join(rendersRoot, '角色设计-A', '对比_四张成品总览.png'), 3)
  writeImg(path.join(rendersRoot, '三视图-B', '_contact_sheet.png'), 4)
  writeImg(path.join(rendersRoot, '三视图-B', 'front.png'), 5)

  // AI QA crop / temp images that MUST be excluded
  writeImg(path.join(rendersRoot, '角色设计-A', 'qa', '细节', 'face_zoom.png'), 11)
  writeImg(path.join(rendersRoot, '角色设计-A', 'qa-crops', 'chest-紧裁.png'), 12)
  writeImg(path.join(rendersRoot, '角色设计-A', 'qa-crops-final', 'hand.png'), 13)
  writeImg(path.join(rendersRoot, '角色设计-A', 'crops_R1_main', 'crop_01.png'), 14)
  writeImg(path.join(rendersRoot, '角色设计-A', '_tmp.png'), 15)
  writeImg(path.join(rendersRoot, '三视图-B', 'face-并排放大.png'), 16)
  writeImg(path.join(rendersRoot, '三视图-B', 'inspect', 'detail.png'), 17)

  const store = createGalleryStore(dataRoot)
  try {
    const sources = gallerySources(dataRoot)
    await store.scan(sources)
    const listed = store.list({ section: 'daily', limit: 60 })
    assert.equal(listed.total, 5, '应仅收录 5 张正式图片与成品拼图，排除 7 张质检裁切/临时图')

    const byProj = new Map()
    for (const item of listed.items) {
      assert.ok(item.project, '应自动提取项目名')
      if (!byProj.has(item.project)) byProj.set(item.project, [])
      byProj.get(item.project).push(item)
    }

    assert.equal(byProj.get('角色设计-A')?.length, 3)
    assert.equal(byProj.get('三视图-B')?.length, 2)
    assert.equal(byProj.get('角色设计-A').filter(i => i.isOverview).length, 1)
    assert.equal(byProj.get('三视图-B').filter(i => i.isOverview).length, 1)

    const searched = store.list({ section: 'daily', q: '角色设计', limit: 60 })
    assert.equal(searched.total, 3, '按项目名搜索应命中该项目全部 3 张图')
  } finally {
    store.close()
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('项目重命名、合并与手动指定封面生效', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-gallery-rename-'))
  const dataRoot = path.join(base, 'local-data')
  const rendersRoot = path.join(base, 'renders')
  fs.mkdirSync(dataRoot, { recursive: true })
  fs.mkdirSync(rendersRoot, { recursive: true })
  fs.writeFileSync(
    path.join(dataRoot, 'gallery-roots.json'),
    JSON.stringify({ version: 1, roots: [{ dir: rendersRoot, source: 'legacy', section: 'daily' }] }),
  )
  writeImg(path.join(rendersRoot, '旧项目A', 'a1.png'), 21)
  writeImg(path.join(rendersRoot, '目标项目B', 'b1.png'), 22)

  const store = createGalleryStore(dataRoot)
  try {
    await store.scan(gallerySources(dataRoot))
    renameGalleryProject(dataRoot, '旧项目A', '目标项目B')
    const listed1 = store.list({ section: 'daily', limit: 60 })
    assert.equal(listed1.items.every(it => it.project === '目标项目B'), true, '重命名为已有项目名应自动合并')
    const targetId = listed1.items[0].id
    setGalleryProjectCover(dataRoot, '目标项目B', targetId)
    const listed2 = store.list({ section: 'daily', limit: 60 })
    assert.equal(listed2.items.filter(it => it.pinnedCover).length, 1)
    assert.equal(listed2.items.find(it => it.pinnedCover).id, targetId)
  } finally {
    store.close()
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('auto-mask 边界修复：颜色限定缓存隔离、同类多实例预检拦截、右下方位垂直+水平校验', async () => {
  // 1. 方位校验：居中的多边形 (cx=0.5, cy=0.5) 不应通过 right 或 bottom-right
  assert.throws(
    () => regionPixels({ status: 'ok', confidence: 0.95, polygon: [[400, 200], [600, 200], [600, 800], [400, 800]], holes: [] }, 100, 100, 'right'),
    /没有可靠定位/,
  )
  assert.throws(
    () => regionPixels({ status: 'ok', confidence: 0.95, polygon: [[700, 100], [900, 100], [900, 300], [700, 300]], holes: [] }, 100, 100, 'bottom-right'),
    /没有可靠定位/,
  )
  const okBottomRight = regionPixels(
    { status: 'ok', confidence: 0.95, polygon: [[650, 650], [900, 650], [900, 900], [650, 900]], holes: [] },
    100, 100, 'bottom-right',
  )
  assert.ok(okBottomRight.coverage > 0.05)

  // 2. 同类别不同颜色物体不共用缓存 & 同类多实例直接拦截
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-automask-fix-'))
  try {
    const imgBytes = grayPng(10, 10, new Uint8Array(100).fill(128))
    const imgFile = path.join(root, 'src.png')
    fs.writeFileSync(imgFile, imgBytes)
    const maskA = grayPng(10, 10, new Uint8Array(100).map((_, i) => (i % 10 < 5 ? 255 : 0)))
    const maskB = grayPng(10, 10, new Uint8Array(100).map((_, i) => (i % 10 >= 5 ? 255 : 0)))
    let calls = 0
    const segmentRegion = async () => {
      calls += 1
      return { mask: calls === 1 ? maskA : maskB, confidence: 0.92, coverage: 0.5, featherPx: 2 }
    }
    const studioMock = { image: () => ({ path: imgFile, mime: 'image/png' }) }
    const r1 = await buildAutoMask({
      root, editSource: { source: 'studio', id: 'img-1' },
      instruction: '把白色杯子改成蓝色，其他不变',
      studio: studioMock, segmentRegion, vision: {},
    })
    const r2 = await buildAutoMask({
      root, editSource: { source: 'studio', id: 'img-1' },
      instruction: '把红色杯子改成绿色，其他不变',
      studio: studioMock, segmentRegion, vision: {},
    })
    assert.equal(calls, 2, '白色杯子与红色杯子不应共用同一遮罩缓存')
    assert.notEqual(r1.mask.id, r2.mask.id)

    await assert.rejects(
      () => buildAutoMask({
        root, editSource: { source: 'studio', id: 'img-1' },
        instruction: '把左边的杯子和右边的杯子都改成蓝色',
        studio: studioMock, segmentRegion, vision: {},
      }),
      /检测到多个可能对象/,
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
