import crypto from 'node:crypto'
import path from 'node:path'
import {
  inspectImageBytes,
  mimeExtension,
  resolveSource,
  sourceKey,
} from './c2-up-image.mjs'
import {
  assertUpscalePlanAvailable,
  buildUpscaleWorkflow,
  comfyCapabilities,
  DEFAULT_POLL_MS,
  DEFAULT_TIMEOUT_MS,
  inspectComfy,
  interruptComfyJob,
  publicCapabilities,
  resolveUpscalePlan,
  SEEDVR2_ENGINE,
  SEEDVR2_UPSCALER,
  submitAndWait,
  unavailableCapabilities,
  upscaleTargetSize,
  uploadTemporaryInput,
  UpscaleCancelledError,
} from './c2-up-comfy.mjs'
import { createUpscaleStore } from './c2-up-store.mjs'

const ACTIONS = new Set(['info', 'list', 'start', 'status', 'cover', 'trash', 'restore', 'cancel'])
const SCALES = new Set([1.5, 2, 4])
const JOB_ID = /^upj-[0-9a-f-]{36}$/
const VERSION_ID = /^upv-[0-9a-f-]{36}$/
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f]/g
const MAX_OUTPUT_PIXELS = 100_000_000

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function normalizeError(error, root) {
  let text = typeof error?.message === 'string' ? error.message : String(error ?? '')
  text = text.replaceAll(root, '[本地目录]')
    .replace(/[a-z]:[\\/][^\s"'<>]+/gi, '[本地路径]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[本地地址]')
    .replace(CONTROL_ALL, ' ')
    .trim()
  if (!text) text = '超分任务失败'
  return text.slice(0, 360)
}

function normalizeScale(value) {
  const scale = typeof value === 'string' && value.trim() ? Number(value) : value
  if (typeof scale !== 'number' || !Number.isFinite(scale) || !SCALES.has(scale)) {
    throw Error('倍率仅支持 1.5、2 或 4')
  }
  return scale
}

function normalizeMode(value) {
  const mode = value === undefined || value === null || value === '' ? 'auto' : String(value).trim()
  if (!['auto', 'faithful', 'detail', 'redraw'].includes(mode)) {
    throw Error('模式仅支持 auto、faithful、detail 或 redraw')
  }
  return mode
}

function normalizeModel(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw Error('放大模型名称无效')
  const model = value.trim()
  if (model.length > 512 || CONTROL.test(model)) throw Error('放大模型名称无效')
  return model
}

// 引擎选择：不传时由 resolveUpscalePlan 按倍率自动挑（原生倍率匹配的通用放大模型优先）。
function normalizeEngine(value) {
  if (value === undefined || value === null || value === '') return ''
  const engine = String(value).trim()
  if (!['upscale-model', SEEDVR2_ENGINE].includes(engine)) throw Error('超分引擎仅支持 upscale-model 或 seedvr2-7b')
  return engine
}

function parseSourceArgs(data) {
  const hasImage = typeof data.imageId === 'string' && data.imageId.trim() !== ''
  const hasGallery = typeof data.galleryId === 'string' && data.galleryId.trim() !== ''
  if (hasImage && hasGallery) throw Error('imageId 和 galleryId 只能提供一个')
  if (!hasImage && !hasGallery) throw Error('请提供 imageId 或 galleryId')
  return hasGallery
    ? { kind: 'gallery', id: data.galleryId.trim() }
    : { kind: 'studio', id: data.imageId.trim() }
}

function publicVersion(version) {
  const engine = [SEEDVR2_ENGINE, 'upscale-model'].includes(version.engine) ? version.engine : 'legacy'
  const mode = typeof version.mode === 'string' ? version.mode.slice(0, 40) : ''
  const storedModel = typeof version.model === 'string' ? version.model.slice(0, 512) : ''
  return {
    id: version.id,
    src: `upscale-image?id=${encodeURIComponent(version.id)}`,
    width: version.width,
    height: version.height,
    scale: version.scale,
    mode,
    model: engine === SEEDVR2_ENGINE ? SEEDVR2_UPSCALER : storedModel,
    engine,
    trashed: version.trashed === true,
  }
}

function publicSource(source, original = source.original) {
  return {
    versions: source.versions.map(publicVersion),
    coverId: source.coverId ?? null,
    original: {
      src: original.src,
      width: original.width,
      height: original.height,
    },
  }
}

function publicJob(job) {
  return {
    jobId: job.jobId,
    status: job.status,
    ...(job.error ? { error: job.error } : {}),
    ...(job.versionId ? { versionId: job.versionId } : {}),
  }
}

function findVersion(source, versionId) {
  if (typeof versionId !== 'string' || !VERSION_ID.test(versionId)) throw Error('超分版本编号无效')
  const version = source.versions.find(item => item.id === versionId)
  if (!version) throw Error('没有此超分版本')
  return version
}

export function createUpscale({
  root,
  studio,
  client,
  service,
  pollIntervalMs = DEFAULT_POLL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0') || !path.isAbsolute(root)) {
    throw Error('超分服务需要绝对数据目录')
  }
  const resolvedRoot = path.resolve(root)
  const store = createUpscaleStore(resolvedRoot)
  const active = new Map()
  const resolvingSources = new Map()
  let activeJobId = null
  let startingJobId = null
  let closed = false
  let closing = null

  function assertOpen() {
    if (closed) throw Error('超分服务已关闭')
  }

  async function resolveShared(kind, id) {
    const key = sourceKey(kind, id)
    const pending = resolvingSources.get(key)
    if (pending) return pending
    const promise = resolveSource({
      root: resolvedRoot,
      studio,
      kind,
      rawId: id,
    })
    resolvingSources.set(key, promise)
    try {
      return await promise
    } finally {
      if (resolvingSources.get(key) === promise) resolvingSources.delete(key)
    }
  }

  function rememberSource(resolved) {
    const current = store.findSource(resolved.kind, resolved.id)
    const knownSha = typeof current?.source.original.sha256 === 'string'
      ? current.source.original.sha256.toLowerCase()
      : ''
    if (current && knownSha && knownSha !== resolved.sha256) {
      throw Error('原图内容已变化，请刷新后重试')
    }
    return store.registerSource(resolved)
  }

  async function ensureSource(kind, rawId) {
    const id = typeof rawId === 'string' ? rawId.trim() : ''
    if (!id) throw Error('作品编号无效')
    const existing = store.findSource(kind, id)
    if (existing) return existing
    if (kind === 'gallery' && /^[0-9a-f]{64}$/i.test(id)) {
      const linked = store.linkAlias({
        kind,
        id,
        sha256: id,
        src: `gallery-image?id=${encodeURIComponent(id)}`,
      })
      if (linked) return linked
    }
    const resolved = await resolveShared(kind, id)
    const current = store.findSource(kind, id)
    const knownSha = typeof current?.source.original.sha256 === 'string'
      ? current.source.original.sha256.toLowerCase()
      : ''
    if (current && knownSha && knownSha !== resolved.sha256) {
      throw Error('原图内容已变化，请刷新后重试')
    }
    return rememberSource(resolved)
  }

  async function info() {
    let objectInfo
    try {
      objectInfo = await inspectComfy(client, { skipEnsure: true, timeoutMs: 8000 })
    } catch {
      return publicCapabilities(unavailableCapabilities('无法读取 ComfyUI 节点信息，超分引擎暂不可用'))
    }
    return publicCapabilities(comfyCapabilities(objectInfo))
  }

  async function requireCapabilities() {
    let objectInfo
    try {
      objectInfo = await inspectComfy(client, { skipEnsure: true, timeoutMs: 8000 })
    } catch {
      throw Error('当前无法读取 ComfyUI 节点信息，超分引擎暂不可用')
    }
    const capabilities = comfyCapabilities(objectInfo)
    if (!capabilities.available) throw Error(`超分引擎当前不可用：${capabilities.reason}`)
    return capabilities
  }

  async function executeJob({ job, sourceRecord, resolved, scale, plan: requestedPlan }) {
    const entry = active.get(job.jobId)
    try {
      if (service && typeof service.ready === 'function') await service.ready()
      if (closed || entry?.controller.signal.aborted || job.status === 'cancelled') {
        throw new UpscaleCancelledError()
      }
      let objectInfo
      try {
        objectInfo = await inspectComfy(client, { skipEnsure: false, timeoutMs: 15000 })
      } catch {
        throw Error('当前无法读取 ComfyUI 节点信息，超分引擎暂不可用')
      }
      const capabilities = comfyCapabilities(objectInfo)
      // 与 buildUpscaleWorkflow 共用同一套精确目标尺寸，避免计划/提交/记录三处各算一套。
      const target = upscaleTargetSize(resolved.width, resolved.height, scale)
      const plan = isRecord(requestedPlan)
        ? requestedPlan
        : resolveUpscalePlan({
          capabilities,
          mode: 'auto',
          scale,
          targetPixels: target.width * target.height,
        })
      // 计划可能生成于上一次扫描：执行前重新确认模型仍在实时目录里，缺失就直接失败。
      assertUpscalePlanAvailable(capabilities, plan)
      job.mode = 'auto'
      job.model = plan.model
      job.engine = plan.engine
      job.updatedAt = new Date().toISOString()
      store.persist()
      const uploadedName = await uploadTemporaryInput(client, resolved)
      if (closed || entry?.controller.signal.aborted || job.status === 'cancelled') {
        throw new UpscaleCancelledError()
      }
      const built = buildUpscaleWorkflow({
        plan,
        uploadedName,
        width: resolved.width,
        height: resolved.height,
        scale,
      })
      const result = await submitAndWait(client, built.workflow, {
        signal: entry?.controller.signal,
        pollIntervalMs,
        timeoutMs,
        onPrompt: async promptId => {
          if (entry) entry.promptId = promptId
          job.promptId = promptId
          job.updatedAt = new Date().toISOString()
          store.persist()
        },
      })
      if (closed || entry?.controller.signal.aborted || job.status === 'cancelled') {
        throw new UpscaleCancelledError()
      }
      const output = inspectImageBytes(result.bytes)
      const versionId = `upv-${crypto.randomUUID()}`
      const filename = `${versionId}.${mimeExtension(output.mime)}`
      store.writeVersionFile(filename, output.bytes)
      const version = {
        id: versionId,
        filename,
        mime: output.mime,
        width: output.width,
        height: output.height,
        scale,
        mode: 'auto',
        model: plan.model,
        engine: plan.engine,
        trashed: false,
        createdAt: new Date().toISOString(),
        jobId: job.jobId,
      }
      sourceRecord.versions.unshift(version)
      if (!sourceRecord.coverId) sourceRecord.coverId = versionId
      job.status = 'done'
      job.versionId = versionId
      delete job.error
      delete job.promptId
      job.updatedAt = new Date().toISOString()
      store.persist()
    } catch (error) {
      if (job.status !== 'cancelled') {
        const cancelled = closed || entry?.controller.signal.aborted
          || error instanceof UpscaleCancelledError || error?.code === 'CANCELLED'
        job.status = cancelled ? 'cancelled' : 'error'
        if (cancelled) {
          delete job.error
        } else {
          job.error = normalizeError(error, resolvedRoot)
        }
        delete job.promptId
        job.updatedAt = new Date().toISOString()
        try {
          store.persist()
        } catch {}
      }
    } finally {
      active.delete(job.jobId)
      if (activeJobId === job.jobId) activeJobId = null
    }
  }

  async function start(data) {
    const parsed = parseSourceArgs(data)
    const scale = normalizeScale(data.scale)
    normalizeMode(data.mode)
    const requestedModel = normalizeModel(data.model)
    const requestedEngine = normalizeEngine(data.engine)
    if (activeJobId || startingJobId) throw Error('已有超分任务正在运行，请勿重复提交')
    const jobId = `upj-${crypto.randomUUID()}`
    startingJobId = jobId
    try {
      const capabilities = await requireCapabilities()
      assertOpen()
      const resolved = await resolveShared(parsed.kind, parsed.id)
      assertOpen()
      const target = upscaleTargetSize(resolved.width, resolved.height, scale)
      if (target.width * target.height > MAX_OUTPUT_PIXELS) {
        throw Error('输出像素过大，已阻止本次超分以保护显存')
      }
      const plan = resolveUpscalePlan({
        capabilities,
        mode: 'auto',
        scale,
        model: requestedModel,
        engine: requestedEngine,
        targetPixels: target.width * target.height,
      })
      const { source: sourceRecord } = rememberSource(resolved)
      const state = store.load()
      const now = new Date().toISOString()
      const job = {
        jobId,
        sourceKey: sourceRecord.key,
        status: 'running',
        scale,
        mode: 'auto',
        model: plan.model,
        engine: plan.engine,
        createdAt: now,
        updatedAt: now,
      }
      state.jobs[jobId] = job
      try {
        store.persist()
      } catch (error) {
        delete state.jobs[jobId]
        throw error
      }
      const controller = new AbortController()
      const entry = { controller, promptId: '' }
      active.set(jobId, entry)
      activeJobId = jobId
      entry.promise = executeJob({ job, sourceRecord, resolved, scale, plan })
      return { jobId, status: 'running' }
    } finally {
      if (startingJobId === jobId) startingJobId = null
    }
  }

  async function run(data) {
    assertOpen()
    if (!isRecord(data) || typeof data.action !== 'string' || !ACTIONS.has(data.action)) {
      throw Error('超分操作无效')
    }
    if (data.action === 'info') return info()
    if (data.action === 'start') return start(data)
    if (data.action === 'status' || data.action === 'cancel') {
      const jobId = typeof data.jobId === 'string' ? data.jobId.trim() : ''
      if (!JOB_ID.test(jobId)) throw Error('超分任务编号无效')
      const state = store.load()
      const job = state.jobs[jobId]
      if (!job) throw Error('没有此超分任务')
      if (data.action === 'status') return publicJob(job)
      if (['done', 'error', 'cancelled'].includes(job.status)) return publicJob(job)
      job.status = 'cancelled'
      delete job.error
      delete job.promptId
      job.updatedAt = new Date().toISOString()
      store.persist()
      const entry = active.get(jobId)
      if (entry) {
        entry.controller.abort()
        await interruptComfyJob(client, entry.promptId)
      }
      return publicJob(job)
    }
    const parsed = parseSourceArgs(data)
    const target = await ensureSource(parsed.kind, parsed.id)
    const source = target.source
    const original = target.original
    if (data.action === 'list') return publicSource(source, original)
    if (data.action === 'cover') {
      if (data.versionId === null || data.versionId === '') {
        source.coverId = null
      } else {
        const version = findVersion(source, data.versionId)
        if (version.trashed) throw Error('已移入回收站的版本不能设为封面')
        source.coverId = version.id
      }
      store.persist()
      return publicSource(source, original)
    }
    const version = findVersion(source, data.versionId)
    if (data.action === 'trash') {
      version.trashed = true
      if (source.coverId === version.id) source.coverId = null
    } else if (data.action === 'restore') {
      version.trashed = false
    }
    store.persist()
    return publicSource(source, original)
  }

  function image(id) {
    if (closed) return null
    try {
      return store.image(id)
    } catch {
      return null
    }
  }

  function close() {
    if (closing) return closing
    closed = true
    const entries = [...active.entries()]
    for (const [jobId, entry] of entries) {
      entry.controller.abort()
      try {
        const state = store.load()
        const job = state.jobs[jobId]
        if (job && job.status === 'running') {
          job.status = 'cancelled'
          delete job.error
          delete job.promptId
          job.updatedAt = new Date().toISOString()
          store.persist()
        }
      } catch {}
    }
    closing = (async () => {
      await Promise.allSettled(entries.map(([, entry]) => interruptComfyJob(client, entry.promptId)))
      await Promise.allSettled(entries.map(([, entry]) => entry.promise))
    })()
    return closing
  }

  return { run, image, close }
}
