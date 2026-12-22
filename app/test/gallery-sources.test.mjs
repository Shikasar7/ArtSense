import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { classifyGalleryFile, gallerySources } from '../lib/gallery-sources.mjs'

const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.isBuffer(data) ? data : typeof data === 'string' ? data : JSON.stringify(data, null, 2))
}
const writeJson = (file, value) => write(file, JSON.stringify(value, null, 2))
const image = file => write(file, Buffer.from(`synthetic-image:${path.basename(file)}`))

function fixture(t, prefix = 'studio-gallery-sources-') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const root = path.join(base, 'local-data')
  fs.mkdirSync(root, { recursive: true })
  return { base, root }
}

function createHistory(root, rows) {
  const file = path.join(root, 'studio.sqlite')
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      CREATE TABLE history(
        source TEXT, sourceId TEXT, project TEXT NOT NULL, digest TEXT, payload TEXT NOT NULL,
        PRIMARY KEY(source, sourceId)
      )
    `)
    const insert = db.prepare('INSERT INTO history VALUES(?,?,?,?,?)')
    for (const row of rows) {
      insert.run(row.source, row.sourceId, row.project ?? 'synthetic', row.digest ?? '', JSON.stringify(row.payload))
    }
  } finally {
    db.close()
  }
}

function createP6Ledger(root, rows) {
  const file = path.join(root, 'p6-iteration', 'p6-loop.sqlite')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY)')
    db.exec('CREATE TABLE rounds(artifact_id TEXT, recipe TEXT)')
    const insert = db.prepare('INSERT INTO rounds VALUES(?,?)')
    for (const row of rows) insert.run(row.artifactId, JSON.stringify(row.recipe))
  } finally {
    db.close()
  }
}

test('classifyGalleryFile 仅按明确证据识别实验并保留日常自动优化为 daily', () => {
  const base = path.join('C:', 'synthetic-gallery')
  const experiments = [
    'StudioBatch1219/a.png',
    '_lora_probe/b.png',
    '风格实验室-2026/c.png',
    'sop-smoke-test/d.png',
    'riotests/e.png',
    'keyed_test/f.png',
    '_probes/g.png',
    'probe2/h.png',
    'ab-tests/i.png',
    '试验组/j.png',
    '验证结果/k.png',
    '对照A/l.png',
    'p6-iteration/m.png',
    'p7-reports/n.png',
  ]
  for (const relative of experiments) {
    assert.equal(classifyGalleryFile(path.join(base, relative), { dir: base }), 'experiment', relative)
  }

  const ordinary = [
    'outputs/2026/portrait.png',
    'StudioBatch1218/a.png',
    '风格实验室/a.png',
    'probe/a.png',
    'ab-test/a.png',
    'studio-daily-abc/a.png',
  ]
  for (const relative of ordinary) {
    assert.equal(classifyGalleryFile(path.join(base, relative), { dir: base }), 'daily', relative)
  }

  const dailyFile = path.join(base, 'outputs', 'one.png')
  assert.equal(classifyGalleryFile(dailyFile, { dir: base, source: 'studio', section: 'experiment' }), 'experiment')
  assert.equal(classifyGalleryFile(dailyFile, { dir: base, source: 'experiment', section: 'daily' }), 'experiment')
  assert.equal(classifyGalleryFile(dailyFile, { dir: base, job: { experiment: true } }), 'experiment')
  assert.equal(classifyGalleryFile(dailyFile, { dir: base, section: 'daily', requestId: 'p6-round-1' }), 'experiment')
  assert.equal(classifyGalleryFile(dailyFile, { dir: base, section: 'daily', requestId: 'p7-study-1' }), 'experiment')
  assert.equal(classifyGalleryFile(dailyFile, { dir: base, section: 'daily', job: { requestId: 'p6-nested' } }), 'experiment')
  assert.equal(classifyGalleryFile(dailyFile, { dir: base, section: 'daily', requestId: 'xp6-not-prefix' }), 'daily')
  assert.equal(
    classifyGalleryFile(dailyFile, {
      dir: base,
      section: 'daily',
      requestId: 'studio-daily-task-r0',
      autoOptimize: true,
      parameterChange: { strength: 0.7 },
    }),
    'daily',
  )
})

test('gallerySources 读取并校验配置根，拒绝隐藏、回收站和非法项', t => {
  const f = fixture(t)
  const comfy = path.join(f.base, 'comfy-daily')
  const legacy = path.join(f.base, 'legacy-sop')
  const experiment = path.join(f.base, 'experiment-root')
  const deniedUploads = path.join(f.base, 'uploads')
  const deniedReferences = path.join(f.base, 'references')
  const deniedHidden = path.join(f.base, '.hidden-root')
  const deniedTrash = path.join(f.base, 'trash')
  for (const dir of [comfy, legacy, experiment, deniedUploads, deniedReferences, deniedHidden, deniedTrash]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  writeJson(path.join(f.root, 'gallery-roots.json'), {
    version: 1,
    roots: [
      { dir: comfy, source: 'comfy', section: 'daily' },
      { dir: legacy, source: 'legacy', section: 'daily' },
      { dir: experiment, source: 'experiment', section: 'experiment' },
      { dir: comfy, source: 'comfy', section: 'daily' },
      { dir: deniedUploads, source: 'comfy', section: 'daily' },
      { dir: deniedReferences, source: 'legacy', section: 'daily' },
      { dir: deniedHidden, source: 'comfy', section: 'daily' },
      { dir: deniedTrash, source: 'comfy', section: 'daily' },
      { dir: path.join(f.base, 'missing-dir'), source: 'comfy', section: 'daily' },
      { dir: comfy, source: 'unknown', section: 'daily' },
      { dir: comfy, source: 'comfy', section: 'other' },
      { dir: 'https://example.invalid/outputs', source: 'comfy', section: 'daily' },
    ],
  })

  const result = gallerySources(f.root)
  assert.deepEqual(result.roots, [
    { dir: path.resolve(comfy), source: 'comfy', section: 'daily' },
    { dir: path.resolve(legacy), source: 'legacy', section: 'daily' },
    { dir: path.resolve(experiment), source: 'experiment', section: 'experiment' },
  ])
  assert.deepEqual(result.files, [])
})

test('jobs.json 与 renders 关联元数据、反馈和 p6/p7 实验分区，忽略未引用文件', t => {
  const f = fixture(t)
  const renders = path.join(f.root, 'renders')
  const dailyImage = path.join(renders, 'daily-job', 'daily-01.png')
  const p6Image = path.join(renders, 'p6-job', 'exp-01.png')
  const p6BatchImage = path.join(renders, 'p6-job', 'B1_B1_02.png')
  const p7Image = path.join(renders, 'p7-job', 'p7-img.png')
  const autoImage = path.join(renders, 'daily-auto-job', 'daily-auto.png')
  for (const file of [dailyImage, p6Image, p6BatchImage, p7Image, autoImage]) image(file)
  image(path.join(renders, 'daily-job', 'unreferenced.png'))
  image(path.join(renders, 'daily-job', '.hidden.png'))

  writeJson(`${dailyImage}.json`, {
    prompt: 'sidecar synthetic prompt',
    negative: 'sidecar synthetic negative',
    seed: 17,
    base: 'C:\\models\\base.safetensors',
    loras: [{ name: 'D:\\loras\\film.safetensors', strength: 0.45 }],
    steps: 24,
    cfg: 3.5,
    sampler: 'euler',
    workflowId: 'wf-sidecar',
    vars: { seed: 999 },
  })
  writeJson(`${p6BatchImage}.json`, { sop: { image_id: 'B1-02' }, vars: { steps: 8 } })

  writeJson(path.join(f.root, 'jobs.json'), [
    {
      id: 'daily-job',
      requestId: 'user-daily-1',
      prompt: 'job synthetic prompt',
      negative: 'job negative',
      template: 'wf-job',
      loras: [{ name: 'folder/model.safetensors', strength: 0.6 }],
      images: [{ image_id: 'daily-01', seed: 101, selected: true, notes: 'keep synthetic' }],
    },
    {
      id: 'p6-job',
      requestId: 'p6-round-synthetic',
      template: 'wf-p6',
      images: [
        { image_id: 'exp-01', seed: 202 },
        { batch_id: 'B1', image_id: 'B1-02', seed: 203 },
      ],
    },
    {
      id: 'p7-job',
      requestId: 'p7-study-synthetic',
      template: 'wf-p7',
      images: [{ image_id: 'p7-img', seed: 303 }],
    },
    {
      id: 'daily-auto-job',
      requestId: 'studio-daily-task-r0',
      template: 'wf-job-fallback',
      images: [{ image_id: 'daily-auto', seed: 404 }],
    },
    {
      id: 'daily-job',
      requestId: 'user-daily-hidden',
      images: [{ image_id: '.hidden' }],
    },
  ])
  writeJson(path.join(f.root, 'studio-daily-state.json'), {
    version: 1,
    tasks: {
      'daily-task': {
        taskId: 'daily-task',
        workflowId: 'wf-daily',
        autoOptimize: true,
        planSnapshot: {
          prompt: 'daily synthetic prompt',
          negative: 'daily synthetic negative',
          workflowId: 'wf-daily',
        },
        rounds: [{
          index: 1,
          jobId: 'daily-auto-job',
          imageId: 'daily-auto',
          seed: 404,
          parameterChange: { strength: 0.55 },
          generationSpec: {
            seed: 404,
            modelSelection: {
              baseId: 'base-daily-id',
              loras: [{ id: 'lora-daily-id', strength: 0.55 }],
            },
          },
        }],
      },
    },
    idempotency: {},
  })

  const result = gallerySources(f.root)
  const byPath = new Map(result.files.map(file => [path.resolve(file.path), file]))
  assert.equal(result.files.length, 5)
  assert.equal(byPath.has(path.resolve(path.join(renders, 'daily-job', 'unreferenced.png'))), false)
  assert.equal(byPath.has(path.resolve(path.join(renders, 'daily-job', '.hidden.png'))), false)

  const daily = byPath.get(path.resolve(dailyImage))
  assert.equal(daily.source, 'studio')
  assert.equal(daily.section, 'daily')
  assert.equal(daily.jobId, 'daily-job')
  assert.equal(daily.imageId, 'daily-01')
  assert.equal(daily.feedback, 'adopted: keep synthetic')
  assert.equal(daily.meta.prompt, 'sidecar synthetic prompt')
  assert.equal(daily.meta.negative, 'sidecar synthetic negative')
  assert.equal(daily.meta.seed, 17)
  assert.equal(daily.meta.base, 'base.safetensors')
  assert.deepEqual(daily.meta.loras, [{ name: 'film.safetensors', strength: 0.45 }])
  assert.equal(daily.meta.steps, 24)
  assert.equal(daily.meta.cfg, 3.5)
  assert.equal(daily.meta.sampler, 'euler')
  assert.equal(daily.meta.workflow, 'wf-sidecar')
  assert.equal(JSON.stringify(daily.meta).includes('C:\\\\models'), false)
  assert.equal(JSON.stringify(daily.meta).includes('D:\\\\loras'), false)

  assert.equal(byPath.get(path.resolve(p6Image)).section, 'experiment')
  assert.equal(byPath.get(path.resolve(p6Image)).jobId, 'p6-job')
  const batch = byPath.get(path.resolve(p6BatchImage))
  assert.equal(batch.section, 'experiment')
  assert.equal(batch.imageId, 'B1-02')
  assert.equal(batch.meta.steps, 8)
  assert.equal(byPath.get(path.resolve(p7Image)).section, 'experiment')

  const auto = byPath.get(path.resolve(autoImage))
  assert.equal(auto.section, 'daily')
  assert.equal(auto.jobId, 'daily-auto-job')
  assert.equal(auto.meta.prompt, 'daily synthetic prompt')
  assert.equal(auto.meta.workflow, 'wf-daily')
  assert.equal(auto.meta.base, 'base-daily-id')
  assert.deepEqual(auto.meta.loras, [{ name: 'lora-daily-id', strength: 0.55 }])
})

test('P7 报告、经验、P6 账本和明确命名目录把关联作品标为实验', t => {
  const f = fixture(t)
  const renders = path.join(f.root, 'renders')
  const p6 = path.join(renders, 'p6-job', 'p6-img.png')
  const p7 = path.join(renders, 'p7-job', 'p7-img.png')
  const p7Experience = path.join(renders, 'experience-job', 'p7-exp.png')
  const named = path.join(renders, '验证-job', 'named.png')
  const normalDaily = path.join(renders, 'normal-job', 'normal.png')
  for (const file of [p6, p7, p7Experience, named, normalDaily]) image(file)
  writeJson(path.join(f.root, 'jobs.json'), [
    { id: 'p6-job', requestId: 'user-for-p6', images: [{ image_id: 'p6-img' }] },
    { id: 'p7-job', requestId: 'user-for-p7', images: [{ image_id: 'p7-img' }] },
    { id: 'experience-job', requestId: 'user-for-exp', images: [{ image_id: 'p7-exp' }] },
    { id: '验证-job', requestId: 'user-for-named', images: [{ image_id: 'named' }] },
    { id: 'normal-job', requestId: 'user-normal', images: [{ image_id: 'normal' }] },
  ])
  createP6Ledger(f.root, [{
    artifactId: 'p6-img',
    recipe: {
      prompt: 'p6 synthetic prompt',
      seed: 606,
      workflow: 'wf-p6-ledger',
      modelSelection: { baseId: 'p6-base', loras: [{ id: 'p6-lora', strength: 0.35 }] },
    },
  }])
  writeJson(path.join(f.root, 'p7-reports', 'study-synthetic.json'), {
    schemaVersion: 2,
    id: 'study-synthetic',
    project: 'synthetic-project',
    workflow: 'wf-p7-report',
    seed: 707,
    baseId: 'p7-base',
    loraId: 'p7-lora',
    rounds: [{ artifactId: 'p7-img', strength: 0.65, score: 91, hardPass: true }],
  })
  writeJson(path.join(f.root, 'p7-experience.json'), [{
    project: 'synthetic-project',
    workflow: 'wf-p7-exp',
    keywords: ['synthetic'],
    baseId: 'exp-base',
    loraId: 'exp-lora',
    strength: 0.4,
    summary: 'synthetic experience',
    artifactId: 'p7-exp',
    experimentId: 'study-synthetic',
  }])
  writeJson(path.join(f.root, 'studio-daily-state.json'), {
    version: 1,
    tasks: {
      normal: {
        taskId: 'normal',
        workflowId: 'wf-normal-daily',
        autoOptimize: true,
        planSnapshot: { prompt: 'normal daily prompt', workflowId: 'wf-normal-daily' },
        rounds: [{
          imageId: 'normal',
          jobId: 'normal-job',
          seed: 808,
          parameterChange: { strength: 0.6 },
          generationSpec: { modelSelection: { baseId: 'normal-base', loras: [{ id: 'normal-lora', strength: 0.6 }] } },
        }],
      },
    },
    idempotency: {},
  })

  const result = gallerySources(f.root)
  const byImage = new Map(result.files.map(file => [file.imageId, file]))
  const p6Entry = byImage.get('p6-img')
  assert.equal(p6Entry.section, 'experiment')
  assert.equal(p6Entry.meta.prompt, 'p6 synthetic prompt')
  assert.equal(p6Entry.meta.seed, 606)
  assert.equal(p6Entry.meta.workflow, 'wf-p6-ledger')
  assert.equal(p6Entry.meta.base, 'p6-base')
  assert.deepEqual(p6Entry.meta.loras, [{ name: 'p6-lora', strength: 0.35 }])

  const p7Entry = byImage.get('p7-img')
  assert.equal(p7Entry.section, 'experiment')
  assert.equal(p7Entry.meta.seed, 707)
  assert.equal(p7Entry.meta.workflow, 'wf-p7-report')
  assert.equal(p7Entry.meta.base, 'p7-base')
  assert.deepEqual(p7Entry.meta.loras, [{ name: 'p7-lora', strength: 0.65 }])

  const expEntry = byImage.get('p7-exp')
  assert.equal(expEntry.section, 'experiment')
  assert.equal(expEntry.meta.workflow, 'wf-p7-exp')
  assert.equal(expEntry.meta.base, 'exp-base')
  assert.deepEqual(expEntry.meta.loras, [{ name: 'exp-lora', strength: 0.4 }])

  assert.equal(byImage.get('named').section, 'experiment')
  const daily = byImage.get('normal')
  assert.equal(daily.section, 'daily')
  assert.equal(daily.meta.prompt, 'normal daily prompt')
  assert.equal(daily.meta.workflow, 'wf-normal-daily')
  assert.deepEqual(daily.meta.loras, [{ name: 'normal-lora', strength: 0.6 }])
})

test('studio.sqlite history 仅白名单收录配置根与 renders 内文件，排除隐私目录并合并关联', t => {
  const f = fixture(t)
  const comfyRoot = path.join(f.base, 'comfy-output')
  const legacyRoot = path.join(f.base, 'sop-output')
  const outside = path.join(f.base, 'outside-output')
  for (const dir of [comfyRoot, legacyRoot, outside]) fs.mkdirSync(dir, { recursive: true })
  writeJson(path.join(f.root, 'gallery-roots.json'), {
    version: 1,
    roots: [
      { dir: comfyRoot, source: 'comfy', section: 'daily' },
      { dir: legacyRoot, source: 'legacy', section: 'daily' },
    ],
  })

  const normal = path.join(comfyRoot, 'normal.png')
  const legacy = path.join(legacyRoot, 'old.jpeg')
  const loose = path.join(f.root, 'renders', 'loose', 'loose.png')
  const looseOther = path.join(f.root, 'renders', 'loose', 'other.png')
  const mergeImage = path.join(f.root, 'renders', 'merge-job', 'merge-01.png')
  for (const file of [normal, legacy, loose, looseOther, mergeImage]) image(file)
  writeJson(`${mergeImage}.json`, { prompt: 'sidecar merge prompt', vars: { steps: 20 } })
  writeJson(path.join(f.root, 'jobs.json'), [{
    id: 'merge-job',
    requestId: 'user-merge',
    prompt: 'job merge prompt',
    template: 'wf-merge',
    images: [{ image_id: 'merge-01', seed: 55 }],
  }])

  const denied = [
    path.join(comfyRoot, 'uploads', 'up.png'),
    path.join(comfyRoot, 'references', 'ref.png'),
    path.join(comfyRoot, '.trash', 'trash.png'),
    path.join(comfyRoot, '.hidden', 'hidden.png'),
    path.join(outside, 'outside.png'),
  ]
  for (const file of denied) image(file)

  createHistory(f.root, [
    {
      source: 'community', sourceId: 'c1',
      payload: { path: normal, imageId: 'community-1', prompt: 'community prompt', workflow: 'wf-community', verdict: 'kept', note: 'good' },
    },
    {
      source: 'sop', sourceId: 'sop:1',
      payload: { path: legacy, imageId: 'legacy-1', prompt: 'legacy prompt', workflow: 'wf-legacy', verdict: 'rejected', note: 'bad' },
    },
    {
      source: 'community', sourceId: 'loose-1',
      payload: { path: loose, imageId: 'loose-1', prompt: 'loose prompt', workflow: 'wf-loose' },
    },
    {
      source: 'sop', sourceId: 'sop:loose',
      payload: { path: path.join(f.root, 'renders', 'loose-sop', 'sop.png'), imageId: 'loose-sop', workflow: 'wf-sop' },
    },
    {
      source: 'studio', sourceId: 'merge-01',
      payload: { path: mergeImage, imageId: 'merge-01', verdict: 'kept', note: 'history merge note', params: { steps: 22, cfg: 4.5 } },
    },
    {
      source: 'community', sourceId: 'hidden-1',
      payload: { path: denied[0], imageId: 'hidden-1' },
    },
    {
      source: 'community', sourceId: 'hidden-2',
      payload: { path: denied[1], imageId: 'hidden-2' },
    },
    {
      source: 'community', sourceId: 'hidden-3',
      payload: { path: denied[2], imageId: 'hidden-3' },
    },
    {
      source: 'community', sourceId: 'hidden-4',
      payload: { path: denied[3], imageId: 'hidden-4' },
    },
    {
      source: 'sop', sourceId: 'outside-1',
      payload: { path: denied[4], imageId: 'outside-1' },
    },
    {
      source: 'sop', sourceId: 'unavailable',
      payload: { path: normal, imageId: 'unavailable', available: false },
    },
    {
      source: 'sop', sourceId: 'requires-check',
      payload: { path: normal, imageId: 'requires-check', requiresCheck: true },
    },
    {
      source: 'unknown', sourceId: 'unknown-source',
      payload: { path: normal, imageId: 'unknown-source' },
    },
  ])
  image(path.join(f.root, 'renders', 'loose-sop', 'sop.png'))

  const result = gallerySources(f.root)
  const byPath = new Map(result.files.map(file => [path.resolve(file.path), file]))
  for (const file of denied) assert.equal(byPath.has(path.resolve(file)), false, file)
  assert.equal(byPath.has(path.resolve(looseOther)), false, '不得扩扫 renders 目录')

  const normalEntry = byPath.get(path.resolve(normal))
  assert.equal(normalEntry.source, 'comfy')
  assert.equal(normalEntry.section, 'daily')
  assert.equal(normalEntry.feedback, 'kept: good')
  assert.equal(normalEntry.meta.prompt, 'community prompt')

  const legacyEntry = byPath.get(path.resolve(legacy))
  assert.equal(legacyEntry.source, 'legacy')
  assert.equal(legacyEntry.feedback, 'rejected: bad')

  const looseEntry = byPath.get(path.resolve(loose))
  assert.equal(looseEntry.source, 'comfy')
  assert.equal(looseEntry.section, 'daily')
  assert.equal(looseEntry.imageId, 'loose-1')

  const sopLoose = byPath.get(path.resolve(f.root, 'renders', 'loose-sop', 'sop.png'))
  assert.equal(sopLoose.source, 'legacy')
  assert.equal(sopLoose.section, 'daily')

  const merged = byPath.get(path.resolve(mergeImage))
  assert.equal(merged.jobId, 'merge-job')
  assert.equal(merged.imageId, 'merge-01')
  assert.equal(merged.source, 'studio')
  assert.equal(merged.feedback, 'kept: history merge note')
  assert.equal(merged.meta.prompt, 'sidecar merge prompt')
  assert.equal(merged.meta.steps, 20)
  assert.equal(merged.meta.cfg, 4.5)
  assert.equal(merged.meta.workflow, 'wf-merge')
})

test('无配置不返回外部根，内部 jobs 仍可收录；非法根与链接配置被拒绝', t => {
  const f = fixture(t)
  const external = path.join(f.base, 'external')
  fs.mkdirSync(external, { recursive: true })
  image(path.join(external, 'external.png'))
  const internal = path.join(f.root, 'renders', 'job-1', 'one.png')
  image(internal)
  writeJson(path.join(f.root, 'jobs.json'), [{
    id: 'job-1',
    requestId: 'user-one',
    images: [{ image_id: 'one' }],
  }])

  const noConfig = gallerySources(f.root)
  assert.deepEqual(noConfig.roots, [])
  assert.equal(noConfig.files.length, 1)
  assert.equal(noConfig.files[0].path, path.resolve(internal))

  assert.throws(() => gallerySources('relative-local-data'), /绝对路径/)
  assert.throws(() => gallerySources(path.join(f.root, 'bad\0root')), /绝对路径|根目录/)

  const link = path.join(f.base, 'linked-root')
  let linkCreated = false
  try {
    fs.symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir')
    linkCreated = true
  } catch {}
  if (linkCreated) {
    assert.throws(() => gallerySources(link), /根目录/)
    writeJson(path.join(f.root, 'gallery-roots.json'), {
      version: 1,
      roots: [{ dir: link, source: 'comfy', section: 'daily' }],
    })
    assert.deepEqual(gallerySources(f.root).roots, [])
  }
})
