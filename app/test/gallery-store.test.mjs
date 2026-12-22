// Synthetic-only tests for lib/gallery-store.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createGalleryStore } from '../lib/gallery-store.mjs'

const SHA = bytes => createHash('sha256').update(bytes).digest('hex')
const BASE_TIME = 1_700_000_000_000

function tempWorkspace(t, prefix = 'gallery-store-test-') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const stores = []
  t.after(() => {
    for (const store of stores) {
      try { store.close() } catch {}
    }
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
    } catch {}
  })
  return {
    base,
    storeDir: path.join(base, 'store'),
    create(options = {}) {
      const store = createGalleryStore(path.join(base, 'store'), options)
      stores.push(store)
      return store
    },
  }
}

function imageBytes(kind, label, { prompt = `提示-${label}`, base = 'SDXL', meta = 'full' } = {}) {
  const body = Buffer.from(`|label=${label}|prompt=${prompt}|base=${base}|meta=${meta}|`, 'utf8')
  if (kind === 'png') {
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), body])
  }
  if (kind === 'jpg') {
    return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), body])
  }
  if (kind === 'webp') {
    return Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), body])
  }
  throw Error('unsupported synthetic image kind')
}

function writeImage(filePath, bytes, mtimeMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, bytes)
  if (Number.isFinite(mtimeMs)) {
    fs.utimesSync(filePath, new Date(mtimeMs), new Date(mtimeMs))
  }
  return filePath
}

function syntheticMeta(buffer) {
  const text = buffer.toString('utf8')
  const prompt = text.match(/prompt=([^|]*)/)?.[1]
  const base = text.match(/base=([^|]*)/)?.[1]
  const meta = text.match(/meta=([^|]*)/)?.[1]
  if (meta === 'throw') throw Error('synthetic metadata failure')
  const result = {}
  if (prompt !== undefined) result.prompt = prompt
  if (base !== undefined) result.base = base
  if (meta === 'full') {
    result.seed = 123
    result.cfg = 5.5
    result.steps = 28
    result.sampler = 'euler'
    result.loras = [{ name: 'film-grain', strength: 0.45, path: 'C:\\private\\film-grain.safetensors' }]
  }
  return result
}

function syntheticClassify(filePath, rootSpec) {
  if (rootSpec?.section === 'experiment' || rootSpec?.source === 'experiment') return 'experiment'
  const name = path.basename(filePath).toLowerCase()
  if (name.includes('classified-experiment')) return 'experiment'
  if (name.includes('classify-throw')) throw Error('synthetic classify failure')
  return 'daily'
}

function dependencies() {
  return {
    readGalleryMeta: syntheticMeta,
    classifyGalleryFile: syntheticClassify,
  }
}

function itemById(items, id) {
  return items.find(item => item.id === id) || null
}

function trySymlink(target, link, type) {
  try {
    fs.symlinkSync(target, link, type)
    return true
  } catch {
    return false
  }
}

test('deduplicates content across roots, keeps aliases and promotes explicit experiment records', async t => {
  const workspace = tempWorkspace(t)
  const renders = path.join(workspace.base, 'renders')
  const studio = path.join(workspace.base, 'studio')
  const history = path.join(workspace.base, 'history')

  const shared = imageBytes('png', 'shared', { prompt: '胶片人像', base: 'SDXL' })
  const seaside = imageBytes('jpg', 'seaside', { prompt: '海滩风景', base: 'FLUX' })
  const anime = imageBytes('webp', 'anime', { prompt: '动漫少女', base: 'SDXL' })
  const classified = imageBytes('png', 'classified', { prompt: '实验分类样本', base: 'SDXL' })
  const sharedId = SHA(shared)
  const seasideId = SHA(seaside)
  const animeId = SHA(anime)
  const classifiedId = SHA(classified)

  writeImage(path.join(renders, 'shared-a.png'), shared, BASE_TIME + 1000)
  writeImage(path.join(studio, 'shared-copy.png'), shared, BASE_TIME + 2000)
  writeImage(path.join(history, 'shared-history.png'), shared, BASE_TIME + 3000)
  writeImage(path.join(renders, 'nested', 'seaside.jpg'), seaside, BASE_TIME + 4000)
  writeImage(path.join(studio, 'anime.webp'), anime, BASE_TIME + 5000)
  writeImage(path.join(renders, 'classified-experiment.png'), classified, BASE_TIME + 6000)

  const store = workspace.create(dependencies())
  await store.scan({
    roots: [
      { dir: renders, source: 'comfy', section: 'daily' },
      { dir: studio, source: 'studio', section: 'daily' },
    ],
    files: [{
      path: path.join(history, 'shared-history.png'),
      source: 'experiment',
      section: 'experiment',
      jobId: 'job-experiment',
      imageId: 'image-experiment',
      feedback: '实验精选',
      meta: {
        prompt: '实验覆盖提示',
        cfg: 7.5,
        secretPath: 'C:\\private\\secret.png',
      },
    }],
  })

  const daily = store.list({ section: 'daily', limit: 60 })
  assert.equal(daily.total, 2)
  assert.equal(daily.daily, 2)
  assert.equal(daily.experiment, 2)
  assert.deepEqual(daily.items.map(item => item.id), [animeId, seasideId])

  const experiment = store.list({ section: 'experiment', limit: 60 })
  assert.equal(experiment.total, 2)
  assert.equal(experiment.daily, 2)
  assert.equal(experiment.experiment, 2)

  const sharedItem = itemById(experiment.items, sharedId)
  assert.ok(sharedItem)
  assert.equal(sharedItem.section, 'experiment')
  assert.equal(sharedItem.source, 'experiment')
  assert.deepEqual(sharedItem.sources, ['experiment', 'studio', 'comfy'])
  assert.equal(sharedItem.createdAt, BASE_TIME + 1000)
  assert.equal(sharedItem.jobId, 'job-experiment')
  assert.equal(sharedItem.imageId, 'image-experiment')
  assert.equal(sharedItem.feedback, '实验精选')
  assert.equal(sharedItem.meta.prompt, '实验覆盖提示')
  assert.equal(sharedItem.meta.base, 'SDXL')
  assert.equal(sharedItem.meta.cfg, 7.5)
  assert.equal(sharedItem.meta.seed, 123)
  assert.deepEqual(sharedItem.meta.loras, [{ name: 'film-grain', strength: 0.45 }])
  assert.equal('secretPath' in sharedItem.meta, false)

  const seasideItem = itemById(daily.items, seasideId)
  assert.ok(seasideItem)
  assert.equal(seasideItem.source, 'comfy')
  assert.deepEqual(seasideItem.sources, ['comfy'])
  assert.equal(seasideItem.meta.prompt, '海滩风景')
  assert.equal('jobId' in seasideItem, false)
  assert.equal('imageId' in seasideItem, false)
  assert.equal('feedback' in seasideItem, false)
  assert.equal('path' in seasideItem.meta, false)

  const animeItem = itemById(daily.items, animeId)
  assert.ok(animeItem)
  assert.equal(animeItem.source, 'studio')
  assert.deepEqual(animeItem.sources, ['studio'])

  const classifiedItem = itemById(experiment.items, classifiedId)
  assert.ok(classifiedItem)
  assert.equal(classifiedItem.section, 'experiment')
  assert.equal(classifiedItem.source, 'comfy')
  assert.deepEqual(classifiedItem.sources, ['comfy'])

  const serialized = JSON.stringify({ daily, experiment })
  assert.equal(serialized.includes(workspace.base), false)
  assert.equal(serialized.includes('shared-copy.png'), false)
  assert.equal(serialized.includes('C:\\\\private\\\\film-grain.safetensors'), false)

  const searchedDaily = store.list({ section: 'daily', q: '动漫' })
  assert.equal(searchedDaily.total, 1)
  assert.deepEqual(searchedDaily.items.map(item => item.id), [animeId])
  assert.equal(searchedDaily.daily, 2)
  assert.equal(searchedDaily.experiment, 2)

  const searchedLora = store.list({ section: 'experiment', q: 'FILM-GRAIN' })
  assert.equal(searchedLora.total, 2)
  const searchedFeedback = store.list({ section: 'experiment', q: '实验精选' })
  assert.equal(searchedFeedback.total, 1)
  assert.equal(searchedFeedback.items[0].id, sharedId)

  const paged = store.list({ section: 'daily', offset: 1, limit: 1 })
  assert.equal(paged.total, 2)
  assert.deepEqual(paged.items.map(item => item.id), [seasideId])

  await store.scan({
    roots: [
      { dir: renders, source: 'comfy', section: 'daily' },
      { dir: studio, source: 'studio', section: 'daily' },
    ],
    files: [{
      path: path.join(history, 'shared-history.png'),
      source: 'experiment',
      section: 'experiment',
      jobId: 'job-experiment',
      imageId: 'image-experiment',
      feedback: '实验精选',
      meta: { prompt: '实验覆盖提示', cfg: 7.5 },
    }],
  })
  assert.equal(store.list({ section: 'daily' }).daily, 2)
  assert.equal(store.list({ section: 'experiment' }).experiment, 2)
})

test('excludes hidden, recycle, thumbnail and input paths from roots and explicit history files', async t => {
  const workspace = tempWorkspace(t)
  const root = path.join(workspace.base, 'renders')
  const history = path.join(workspace.base, 'history')
  const symlinkTarget = path.join(workspace.base, 'symlink-target')

  const okBytes = imageBytes('png', 'ok', { prompt: '可收录' })
  const badMetaBytes = imageBytes('png', 'badmeta', { prompt: '元数据异常', meta: 'throw' })
  const classifyFailBytes = imageBytes('jpg', 'classify-fail', { prompt: '分类异常' })
  const historyBytes = imageBytes('webp', 'history', { prompt: '历史白名单' })
  const forbiddenBytes = imageBytes('png', 'forbidden', { prompt: '禁止收录' })
  const symlinkBytes = imageBytes('png', 'symlink-file', { prompt: '链接文件' })
  const symlinkDirBytes = imageBytes('png', 'symlink-dir', { prompt: '链接目录' })

  const okPath = writeImage(path.join(root, 'ok.png'), okBytes, BASE_TIME + 1000)
  const badMetaPath = writeImage(path.join(root, 'badmeta.png'), badMetaBytes, BASE_TIME + 2000)
  const classifyFailPath = writeImage(path.join(root, 'classify-throw.png'), classifyFailBytes, BASE_TIME + 3000)
  const historyPath = writeImage(path.join(history, 'allowed.png'), historyBytes, BASE_TIME + 4000)

  writeImage(path.join(root, '.hidden.png'), forbiddenBytes)
  writeImage(path.join(root, '.hidden-dir', 'inside.png'), forbiddenBytes)
  writeImage(path.join(root, 'trash', 'inside.png'), forbiddenBytes)
  writeImage(path.join(root, '$RECYCLE.BIN', 'inside.png'), forbiddenBytes)
  writeImage(path.join(root, 'thumbs', 'inside.png'), forbiddenBytes)
  writeImage(path.join(root, 'thumbnails', 'inside.png'), forbiddenBytes)
  writeImage(path.join(root, 'input', 'inside.png'), forbiddenBytes)
  writeImage(path.join(root, 'inputs', 'inside.png'), forbiddenBytes)
  writeImage(path.join(root, 'uploads', 'inside.png'), forbiddenBytes)
  writeImage(path.join(root, 'references', 'inside.png'), forbiddenBytes)
  writeImage(path.join(history, '.hidden-history.png'), forbiddenBytes)
  writeImage(path.join(history, 'trash', 'explicit.png'), forbiddenBytes)
  writeImage(path.join(history, 'input', 'explicit.png'), forbiddenBytes)
  writeImage(path.join(root, 'broken.png'), Buffer.from('not an image'))

  const fileSymlinkCreated = (() => {
    fs.mkdirSync(symlinkTarget, { recursive: true })
    const target = writeImage(path.join(symlinkTarget, 'target.png'), symlinkBytes)
    return trySymlink(target, path.join(root, 'linked-file.png'), 'file')
  })()
  const dirSymlinkCreated = (() => {
    writeImage(path.join(symlinkTarget, 'inside.png'), symlinkDirBytes)
    return trySymlink(symlinkTarget, path.join(root, 'linked-dir'), 'dir')
  })()

  const store = workspace.create({
    ...dependencies(),
    batchSize: 2,
  })
  const report = await store.scan({
    roots: [
      { dir: root, source: 'comfy', section: 'daily' },
      { dir: path.join(root, 'input'), source: 'legacy', section: 'daily' },
    ],
    files: [
      { path: okPath, source: 'comfy', section: 'daily', jobId: 'job-ok', meta: { prompt: '白名单覆盖' } },
      { path: badMetaPath, source: 'comfy', section: 'daily' },
      { path: classifyFailPath, source: 'studio', section: 'daily' },
      { path: historyPath, source: 'legacy', section: 'daily', feedback: '历史反馈' },
      { path: path.join(root, '.hidden.png'), source: 'legacy', section: 'daily' },
      { path: path.join(root, 'trash', 'inside.png'), source: 'legacy', section: 'daily' },
      { path: path.join(history, 'trash', 'explicit.png'), source: 'legacy', section: 'daily' },
      { path: path.join(history, 'input', 'explicit.png'), source: 'legacy', section: 'daily' },
    ],
  })

  assert.ok(report.scanned >= 4)
  const result = store.list({ section: 'daily', limit: 60 })
  assert.equal(result.total, 4)
  assert.equal(result.daily, 4)
  assert.equal(result.experiment, 0)

  const ids = new Set(result.items.map(item => item.id))
  assert.equal(ids.has(SHA(okBytes)), true)
  assert.equal(ids.has(SHA(badMetaBytes)), true)
  assert.equal(ids.has(SHA(classifyFailBytes)), true)
  assert.equal(ids.has(SHA(historyBytes)), true)
  assert.equal(ids.has(SHA(forbiddenBytes)), false)
  if (fileSymlinkCreated) assert.equal(ids.has(SHA(symlinkBytes)), false)
  if (dirSymlinkCreated) assert.equal(ids.has(SHA(symlinkDirBytes)), false)

  const okItem = itemById(result.items, SHA(okBytes))
  assert.equal(okItem.meta.prompt, '白名单覆盖')
  assert.equal(okItem.jobId, 'job-ok')
  const historyItem = itemById(result.items, SHA(historyBytes))
  assert.equal(historyItem.feedback, '历史反馈')

  const serialized = JSON.stringify(result)
  assert.equal(serialized.includes(workspace.base), false)
  assert.equal(serialized.includes('trash'), false)
  assert.equal(serialized.includes('thumbs'), false)
})

test('caps pages at 60, orders newest first and searches text case-insensitively', async t => {
  const workspace = tempWorkspace(t)
  const root = path.join(workspace.base, 'batch')
  const expectedOrder = []

  for (let index = 0; index < 65; index += 1) {
    const bytes = imageBytes('png', `item-${index}`, {
      prompt: index === 42 ? 'Needle Portrait' : `批量提示-${index}`,
    })
    const mtime = BASE_TIME + index * 1000
    writeImage(path.join(root, `item-${String(index).padStart(2, '0')}.png`), bytes, mtime)
    expectedOrder.push({ id: SHA(bytes), index })
  }

  const store = workspace.create({ ...dependencies(), batchSize: 7 })
  await store.scan({
    roots: [{ dir: root, source: 'studio', section: 'daily' }],
    files: [],
  })

  const firstPage = store.list({ section: 'daily', offset: 0, limit: 999 })
  assert.equal(firstPage.total, 65)
  assert.equal(firstPage.daily, 65)
  assert.equal(firstPage.experiment, 0)
  assert.equal(firstPage.items.length, 60)
  assert.equal(firstPage.items[0].id, expectedOrder[64].id)
  assert.equal(firstPage.items[59].id, expectedOrder[5].id)

  const secondPage = store.list({ section: 'daily', offset: 60, limit: 60 })
  assert.equal(secondPage.items.length, 5)
  assert.equal(secondPage.items[0].id, expectedOrder[4].id)
  assert.equal(secondPage.items[4].id, expectedOrder[0].id)

  const found = store.list({ section: 'daily', q: 'needle portrait' })
  assert.equal(found.total, 1)
  assert.equal(found.items[0].id, expectedOrder[42].id)
  assert.equal(found.daily, 65)

  const missing = store.list({ section: 'daily', q: '不存在的内容' })
  assert.equal(missing.total, 0)
  assert.deepEqual(missing.items, [])
  assert.equal(missing.daily, 65)

  const negativeOffset = store.list({ section: 'daily', offset: -10, limit: 2 })
  assert.equal(negativeOffset.items.length, 2)
  assert.equal(negativeOffset.items[0].id, expectedOrder[64].id)
})

test('verifies image hashes, prefers readable aliases, removes deleted directories and persists feedback', async t => {
  const workspace = tempWorkspace(t)
  const rootA = path.join(workspace.base, 'root-a')
  const rootB = path.join(workspace.base, 'root-b')
  const shared = imageBytes('png', 'alias-shared', { prompt: '别名回退' })
  const jpeg = imageBytes('jpg', 'solo-jpeg', { prompt: '单张 JPEG' })
  const webp = imageBytes('webp', 'solo-webp', { prompt: '单张 WebP' })
  const nested = imageBytes('png', 'nested', { prompt: '子目录清理' })
  const sharedId = SHA(shared)
  const jpegId = SHA(jpeg)
  const webpId = SHA(webp)
  const nestedId = SHA(nested)

  const primaryShared = writeImage(path.join(rootB, 'shared.png'), shared, BASE_TIME + 1000)
  const backupShared = writeImage(path.join(rootA, 'shared.png'), shared, BASE_TIME + 2000)
  writeImage(path.join(rootA, 'solo.jpg'), jpeg, BASE_TIME + 3000)
  writeImage(path.join(rootB, 'solo.webp'), webp, BASE_TIME + 4000)
  writeImage(path.join(rootA, 'nested-dir', 'nested.png'), nested, BASE_TIME + 5000)

  const store = workspace.create({ ...dependencies(), batchSize: 2 })
  await store.scan({
    roots: [
      { dir: rootA, source: 'comfy', section: 'daily' },
      { dir: rootB, source: 'studio', section: 'daily' },
    ],
    files: [{
      path: backupShared,
      source: 'comfy',
      section: 'daily',
      jobId: 'job-shared',
      imageId: 'image-shared',
      feedback: '保留反馈',
    }],
  })

  assert.deepEqual(store.image(sharedId), { bytes: shared, mime: 'image/png' })
  assert.deepEqual(store.image(jpegId), { bytes: jpeg, mime: 'image/jpeg' })
  assert.deepEqual(store.image(webpId), { bytes: webp, mime: 'image/webp' })
  assert.equal(store.image('not-a-hash'), null)
  assert.equal(store.image('../outside'), null)

  fs.writeFileSync(primaryShared, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('corrupt-primary')]))
  assert.deepEqual(store.image(sharedId), { bytes: shared, mime: 'image/png' })

  fs.writeFileSync(backupShared, imageBytes('png', 'changed', { prompt: '已改动但未重扫' }))
  assert.equal(store.image(sharedId), null)

  writeImage(primaryShared, shared, BASE_TIME + 5500)
  writeImage(backupShared, shared, BASE_TIME + 6000)
  fs.rmSync(path.join(rootA, 'nested-dir'), { recursive: true, force: true })
  await store.scan({
    roots: [
      { dir: rootA, source: 'comfy', section: 'daily' },
      { dir: rootB, source: 'studio', section: 'daily' },
    ],
    files: [],
  })
  const afterDelete = store.list({ section: 'daily', limit: 60 })
  assert.equal(afterDelete.total, 3)
  assert.equal(itemById(afterDelete.items, nestedId), null)
  assert.ok(itemById(afterDelete.items, sharedId))

  fs.rmSync(primaryShared, { force: true })
  fs.rmSync(backupShared, { force: true })
  assert.equal(store.image(sharedId), null)
  await store.scan({
    roots: [
      { dir: rootA, source: 'comfy', section: 'daily' },
      { dir: rootB, source: 'studio', section: 'daily' },
    ],
    files: [],
  })
  assert.equal(store.list({ section: 'daily' }).total, 2)

  writeImage(backupShared, shared, BASE_TIME + 7000)
  await store.scan({
    roots: [
      { dir: rootA, source: 'comfy', section: 'daily' },
      { dir: rootB, source: 'studio', section: 'daily' },
    ],
    files: [{
      path: backupShared,
      source: 'comfy',
      section: 'daily',
      jobId: 'job-shared',
      imageId: 'image-shared',
      feedback: '保留反馈',
    }],
  })
  const restored = store.list({ section: 'daily' })
  const restoredItem = itemById(restored.items, sharedId)
  assert.ok(restoredItem)
  assert.equal(restoredItem.feedback, '保留反馈')
  assert.equal(restoredItem.jobId, 'job-shared')
  assert.equal(restoredItem.imageId, 'image-shared')

  store.close()
  assert.equal(fs.existsSync(path.join(workspace.storeDir, 'gallery.sqlite')), true)
  assert.equal(fs.existsSync(path.join(workspace.storeDir, 'studio.sqlite')), false)

  const reopened = workspace.create(dependencies())
  const persisted = reopened.list({ section: 'daily' })
  assert.equal(persisted.total, 3)
  assert.equal(itemById(persisted.items, sharedId).feedback, '保留反馈')
  assert.deepEqual(reopened.image(sharedId), { bytes: shared, mime: 'image/png' })

  reopened.close()
  assert.deepEqual(reopened.close(), { closed: true })
  assert.equal(reopened.image(sharedId), null)
  assert.throws(() => reopened.list({ section: 'daily' }), /关闭/)
  await assert.rejects(() => reopened.scan({ roots: [], files: [] }), /关闭/)
})

test('incremental scans aggregate aliases across roots without dropping other roots', async t => {
  const workspace = tempWorkspace(t)
  const rootA = path.join(workspace.base, 'part-a')
  const rootB = path.join(workspace.base, 'part-b')
  const shared = imageBytes('png', 'incremental-shared', { prompt: '增量共享' })
  const onlyA = imageBytes('png', 'only-a', { prompt: '仅 A' })
  const onlyB = imageBytes('jpg', 'only-b', { prompt: '仅 B' })
  const sharedId = SHA(shared)
  const onlyAId = SHA(onlyA)
  const onlyBId = SHA(onlyB)

  writeImage(path.join(rootA, 'shared.png'), shared, BASE_TIME + 1000)
  writeImage(path.join(rootA, 'only-a.png'), onlyA, BASE_TIME + 2000)
  writeImage(path.join(rootB, 'shared.png'), shared, BASE_TIME + 3000)
  writeImage(path.join(rootB, 'only-b.jpg'), onlyB, BASE_TIME + 4000)

  const store = workspace.create(dependencies())
  await store.scan({
    roots: [{ dir: rootA, source: 'comfy', section: 'daily' }],
    files: [],
  })
  assert.equal(store.list({ section: 'daily' }).total, 2)

  await store.scan({
    roots: [{ dir: rootB, source: 'studio', section: 'daily' }],
    files: [],
  })
  const both = store.list({ section: 'daily', limit: 60 })
  assert.equal(both.total, 3)
  assert.deepEqual(both.items.map(item => item.id), [onlyBId, onlyAId, sharedId])

  const sharedItem = itemById(both.items, sharedId)
  assert.equal(sharedItem.source, 'studio')
  assert.deepEqual(sharedItem.sources, ['studio', 'comfy'])
  assert.equal(sharedItem.createdAt, BASE_TIME + 1000)
  assert.deepEqual(store.image(sharedId), { bytes: shared, mime: 'image/png' })
})

test('unchanged rescans do not read bytes or write rows, while metadata, aliases, renames and recovery stay incremental', async t => {
  const workspace = tempWorkspace(t)
  const root = path.join(workspace.base, 'renders')
  const studioRoot = path.join(workspace.base, 'studio')
  const bytesA = imageBytes('png', 'incremental-a', { prompt: '增量 A' })
  const bytesB = imageBytes('jpg', 'incremental-b', { prompt: '增量 B' })
  const idA = SHA(bytesA)
  const idB = SHA(bytesB)
  const pathA = writeImage(path.join(root, 'a.png'), bytesA, BASE_TIME + 1000)
  const pathB = writeImage(path.join(root, 'b.jpg'), bytesB, BASE_TIME + 2000)
  fs.mkdirSync(studioRoot, { recursive: true })

  let readCount = 0
  let clock = BASE_TIME + 10_000
  const store = workspace.create({
    ...dependencies(),
    batchSize: 2,
    now: () => {
      clock += 1
      return clock
    },
    readFile: async filePath => {
      readCount += 1
      return fs.promises.readFile(filePath)
    },
  })

  const roots = [
    { dir: root, source: 'comfy', section: 'daily' },
    { dir: studioRoot, source: 'studio', section: 'daily' },
  ]
  let files = [{
    path: pathA,
    source: 'studio',
    section: 'daily',
    jobId: 'job-old',
    imageId: 'image-old',
    feedback: '旧反馈',
    meta: { prompt: '显式旧提示' },
  }]

  const first = await store.scan({ roots, files })
  assert.equal(first.indexed, 2)
  assert.equal(readCount, 2)

  const dbPath = path.join(workspace.storeDir, 'gallery.sqlite')
  const aliasRows = () => {
    const db = new DatabaseSync(dbPath)
    try {
      return db.prepare(`
        SELECT path_key, updated_at, meta_fingerprint, mtime_ns, ctime_ns, stat_size
        FROM gallery_aliases ORDER BY path_key
      `).all().map(row => ({ ...row }))
    } finally {
      db.close()
    }
  }

  const before = aliasRows()
  assert.equal(before.length, 2)
  for (const row of before) {
    assert.match(row.meta_fingerprint, /^[0-9a-f]{64}$/)
    assert.notEqual(row.mtime_ns, '')
    assert.notEqual(row.ctime_ns, '')
    assert.notEqual(row.stat_size, '')
  }

  readCount = 0
  const second = await store.scan({ roots, files })
  assert.equal(second.unchanged, 2)
  assert.equal(second.indexed, 0)
  assert.equal(readCount, 0)
  assert.deepEqual(aliasRows(), before)

  files = [{
    path: pathA,
    source: 'studio',
    section: 'daily',
    jobId: 'job-new',
    imageId: 'image-new',
    feedback: '新反馈',
    meta: { prompt: '显式新提示' },
  }]
  readCount = 0
  const metadataOnly = await store.scan({ roots, files })
  assert.equal(metadataOnly.unchanged, 1)
  assert.equal(metadataOnly.indexed, 1)
  assert.equal(readCount, 0)

  const afterMetadata = aliasRows()
  const beforeById = new Map(before.map(row => [row.path_key, row]))
  const afterById = new Map(afterMetadata.map(row => [row.path_key, row]))
  const keyA = [...beforeById.keys()].find(key => key.endsWith('a.png'))
  const keyB = [...beforeById.keys()].find(key => key.endsWith('b.jpg'))
  assert.ok(keyA && keyB)
  assert.notEqual(afterById.get(keyA).updated_at, beforeById.get(keyA).updated_at)
  assert.equal(afterById.get(keyB).updated_at, beforeById.get(keyB).updated_at)

  const updatedItem = itemById(store.list({ section: 'daily' }).items, idA)
  assert.equal(updatedItem.jobId, 'job-new')
  assert.equal(updatedItem.imageId, 'image-new')
  assert.equal(updatedItem.feedback, '新反馈')
  assert.equal(updatedItem.meta.prompt, '显式新提示')

  const future = new Date(Date.now() + 60_000)
  fs.utimesSync(pathA, future, future)
  readCount = 0
  const touched = await store.scan({ roots, files })
  assert.equal(touched.unchanged, 1)
  assert.equal(touched.indexed, 1)
  assert.equal(readCount, 1)
  assert.equal(store.list({ section: 'daily' }).total, 2)

  writeImage(path.join(studioRoot, 'b-copy.jpg'), bytesB, BASE_TIME + 3000)
  readCount = 0
  const newAlias = await store.scan({ roots, files })
  assert.equal(newAlias.unchanged, 2)
  assert.equal(newAlias.indexed, 1)
  assert.equal(readCount, 1)
  const aliasedItem = itemById(store.list({ section: 'daily' }).items, idB)
  assert.equal(aliasedItem.source, 'studio')
  assert.deepEqual(aliasedItem.sources, ['studio', 'comfy'])

  const renamedA = path.join(root, 'a-renamed.png')
  fs.renameSync(pathA, renamedA)
  readCount = 0
  const renamed = await store.scan({ roots, files: [] })
  assert.equal(renamed.indexed, 1)
  assert.equal(readCount, 1)
  const renamedItems = store.list({ section: 'daily' })
  assert.equal(renamedItems.total, 2)
  const renamedItem = itemById(renamedItems.items, idA)
  assert.ok(renamedItem)
  assert.equal(renamedItem.feedback, '新反馈')
  assert.equal(renamedItem.jobId, 'job-new')

  fs.writeFileSync(renamedA, Buffer.from('broken synthetic image'))
  readCount = 0
  const broken = await store.scan({ roots, files: [] })
  assert.equal(broken.skipped, 1)
  assert.equal(readCount, 1)
  assert.equal(itemById(store.list({ section: 'daily' }).items, idA), null)

  writeImage(renamedA, bytesA, BASE_TIME + 5000)
  readCount = 0
  const recovered = await store.scan({ roots, files: [] })
  assert.equal(recovered.indexed, 1)
  assert.equal(readCount, 1)
  const recoveredItem = itemById(store.list({ section: 'daily' }).items, idA)
  assert.ok(recoveredItem)
  assert.equal(recoveredItem.feedback, '新反馈')
  assert.equal(recoveredItem.jobId, 'job-new')
  assert.equal(recoveredItem.imageId, 'image-new')
})
