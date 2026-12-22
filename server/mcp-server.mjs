#!/usr/bin/env node
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const STUDIO_ROOT = process.env.STUDIO_ROOT || path.resolve(HERE, '..', 'app')
const STUDIO_ADDR = process.env.STUDIO_ADDR || '127.0.0.1:18944'
const STUDIO_BASE = `http://${STUDIO_ADDR}/plugins/dsh-studio/`
const SESSION_ID = `artsense-${process.pid}`

function apiTimeoutMs(route) {
  if (route === 'plan') return 180_000
  if (route === 'generate') return 90_000
  if (route === 'gallery-scan') return 60_000
  return 15_000
}

async function isHealthy() {
  try {
    const res = await fetch(`${STUDIO_BASE}health`, {
      signal: AbortSignal.timeout(2500),
      redirect: 'error',
    })
    return res.ok
  } catch {
    return false
  }
}

async function ensureStudioRunning() {
  if (await isHealthy()) return { started: false, healthy: true }
  const localEntry = path.join(STUDIO_ROOT, 'local.js')
  if (!fs.existsSync(localEntry)) {
    throw new Error(`找不到 ArtSense 入口文件: ${localEntry}`)
  }
  const child = spawn(process.execPath, [localEntry], {
    cwd: STUDIO_ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.unref()
  for (let i = 0; i < 30; i += 1) {
    await new Promise(r => setTimeout(r, 400))
    if (await isHealthy()) return { started: true, healthy: true }
  }
  throw new Error(`ArtSense 服务启动超时（${STUDIO_ADDR}），请检查 Node.js 版本（需 >= 22）或端口占用`)
}

async function studioApi(route, body = null) {
  await ensureStudioRunning()
  const init = {
    redirect: 'error',
    signal: AbortSignal.timeout(apiTimeoutMs(route)),
  }
  if (body !== null) {
    init.method = 'POST'
    init.headers = { 'content-type': 'application/json', 'x-studio': '1' }
    init.body = JSON.stringify(body)
  }
  const res = await fetch(`${STUDIO_BASE}${route}`, init)
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = { raw: text }
  }
  if (!res.ok) {
    throw new Error(data?.error || `ArtSense 请求失败 (${res.status})`)
  }
  return data
}

async function openWorkbenchInBrowser() {
  await ensureStudioRunning()
  const url = `${STUDIO_BASE}index.html`
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const child = spawn(cmd, [url], { detached: true, stdio: 'ignore' })
  child.unref()
  return { ok: true, url }
}

const TOOLS = [
  {
    name: 'studio_health',
    description: '检查本地知画（ArtSense）与 ComfyUI 运行状态；若服务未运行会自动在后台启动。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'studio_plan',
    description: '只读规划生图方案（不启动 GPU）。根据提示词与项目历史经验自动选择工作流、底模、LoRA 与安全权重，返回 planId（有效 30 分钟）。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '生图或改图的自然语言描述' },
        project: { type: 'string', description: '项目名称（不同项目的反馈与作品按项目分组，默认 studio）' },
        count: { type: 'number', description: '生成张数（1-8）' },
        ratio: { type: 'string', description: '画面比例，如 2:3、3:4、1:1、16:9' },
        workflow: { type: 'string', description: '指定工作流标识（可选）' },
        ignoreMemory: { type: 'boolean', description: '是否忽略历史记忆（可选）' },
        modelSelection: { type: 'object', description: '显式指定的底模与 LoRA（可选）' },
        revision: { type: 'object', description: '复刻或续改已有作品时的参数（可选）' },
      },
      required: ['prompt'],
      additionalProperties: true,
    },
  },
  {
    name: 'studio_generate',
    description: '提交 studio_plan 返回的方案开始生图（submit），或查询任务进度（status），或核对中断任务（reconcile）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['submit', 'status', 'reconcile'], description: '操作类型' },
        planId: { type: 'string', description: 'studio_plan 返回的方案编号（submit 时必填）' },
        job: { type: 'string', description: '任务编号（status 查询时使用）' },
        project: { type: 'string', description: '项目名称（可选）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_review',
    description: '按用户明确反馈记录或撤回对作品的评价（adopted/kept/rejected/undo/read），让知画持续积累偏好经验。',
    inputSchema: {
      type: 'object',
      properties: {
        imageId: { type: 'string', description: '作品编号' },
        verdict: { type: 'string', enum: ['read', 'adopted', 'kept', 'rejected', 'undo'], description: '评价动作' },
        project: { type: 'string', description: '项目名称（可选）' },
        note: { type: 'string', description: '用户原话或摘要（可选）' },
        scope: { type: 'string', enum: ['task', 'project', 'category', 'global'], description: '作用范围，默认 task' },
        category: { type: 'string', description: '类别（scope 为 category 时必填）' },
      },
      required: ['imageId', 'verdict'],
      additionalProperties: true,
    },
  },
  {
    name: 'studio_models',
    description: '按关键词检索本地已登记的底模（Checkpoint/UNet）和 LoRA 列表。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '搜索关键词（可选）' },
        type: { type: 'string', description: '筛选类型如 checkpoint / lora（可选）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'studio_gallery',
    description: '查询本地作品库。支持按分区（daily/experiment）、关键词搜索，以及按项目聚合查看各项目封面与张数。',
    inputSchema: {
      type: 'object',
      properties: {
        section: { type: 'string', enum: ['daily', 'experiment'], description: '分区，默认 daily' },
        q: { type: 'string', description: '按项目名、提示词或模型搜索（可选）' },
        groupByProject: { type: 'boolean', description: '是否按项目聚合返回项目清单（默认 true）' },
        limit: { type: 'number', description: '返回条数上限（1-60，默认 24）' },
        offset: { type: 'number', description: '分页偏移量（默认 0）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'studio_gallery_scan',
    description: '触发本地作品库重新扫描，收录新生成作品并自动过滤 AI 质检裁切图。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'studio_open_workbench',
    description: '确保本地知画（ArtSense）服务已启动，并在浏览器中打开完整的可视化共创画台与作品库。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'studio_upscale',
    description: '本地高清超分放大：支持查询能力(info)、查询某图已有超分版本(list)、启动放大(start)、查进度(status)和取消(cancel)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['info', 'list', 'start', 'status', 'cancel'], description: '操作类型' },
        imageId: { type: 'string', description: '作品编号（64位作品库 SHA-256 或 Studio image_id，list/start 时必填）' },
        scale: { type: 'number', description: '放大倍数（如 1.5、2、4，start 时默认 2）' },
        jobId: { type: 'string', description: '超分任务编号（status/cancel 时必填）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_local_edit',
    description: '零成本多模态局部改图：由 AI 主模型看图后提供归一化多边形轮廓点集（0~1000 坐标系），本地渲染羽化遮罩并生成局部改图方案（planId），无需第三方视觉 API。',
    inputSchema: {
      type: 'object',
      properties: {
        imageId: { type: 'string', description: '原图编号（64位 SHA-256 或 Studio image_id）' },
        sourceType: { type: 'string', enum: ['gallery', 'studio'], description: '原图来源类型（可选，自动推断）' },
        prompt: { type: 'string', description: '局部修改指令，如“把白色杯子改成蓝色，其他不变”' },
        polygon: {
          type: 'array',
          description: '目标外轮廓顺时针顶点数组 [[x,y], ...]，坐标范围 0 到 1000',
          items: { type: 'array', items: { type: 'number' } },
        },
        holes: { type: 'array', description: '可选内部镂空多边形数组' },
        project: { type: 'string', description: '项目名称（可选）' },
      },
      required: ['imageId', 'prompt', 'polygon'],
      additionalProperties: false,
    },
  },
]

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'studio_health': {
      const boot = await ensureStudioRunning()
      const health = await studioApi('health')
      return { ...health, autoStarted: boot.started, workbenchUrl: `${STUDIO_BASE}index.html` }
    }
    case 'studio_plan':
      return await studioApi('plan', { ...args, sessionId: SESSION_ID })
    case 'studio_generate': {
      const action = args.action
      if (action === 'submit') return await studioApi('generate', { planId: args.planId, project: args.project, sessionId: SESSION_ID })
      if (action === 'reconcile') return await studioApi('reconcile', { project: args.project, sessionId: SESSION_ID })
      const q = new URLSearchParams()
      if (args.job) q.set('job', args.job)
      if (args.project) q.set('project', args.project)
      const qs = q.toString()
      return await studioApi(`state${qs ? '?' + qs : ''}`)
    }
    case 'studio_review':
      return await studioApi('review', args)
    case 'studio_models': {
      const data = await studioApi('models')
      const models = Array.isArray(data?.models) ? data.models : []
      const q = (args.q || '').trim().toLowerCase()
      const t = (args.type || '').trim().toLowerCase()
      const filtered = models.filter(m => {
        if (t && String(m.type || m.kind || '').toLowerCase() !== t) return false
        return !q || JSON.stringify(m).toLowerCase().includes(q)
      })
      return { total: filtered.length, items: filtered.slice(0, 40) }
    }
    case 'studio_gallery': {
      const section = args.section === 'experiment' ? 'experiment' : 'daily'
      const q = typeof args.q === 'string' ? args.q : ''
      const limit = Math.min(60, Math.max(1, Number(args.limit) || 24))
      const offset = Math.max(0, Number(args.offset) || 0)
      if (args.groupByProject !== false) {
        const all = []
        let off = 0
        let total = 0
        for (let page = 0; page < 40; page += 1) {
          const qs = new URLSearchParams({ section, q, offset: String(off), limit: '60' }).toString()
          const res = await studioApi(`gallery?${qs}`)
          const items = Array.isArray(res?.items) ? res.items : []
          all.push(...items)
          total = Number(res?.total) || all.length
          off += items.length
          if (!items.length || off >= total) break
        }
        const groups = new Map()
        for (const it of all) {
          const proj = it.project || '未分组作品'
          let g = groups.get(proj)
          if (!g) {
            g = { project: proj, count: 0, latestAt: 0, hasOverviewCover: false, coverId: '' }
            groups.set(proj, g)
          }
          g.count += 1
          if ((it.createdAt || 0) > g.latestAt) g.latestAt = it.createdAt || 0
          if (it.pinnedCover) {
            g.coverId = it.id
          } else if (it.isOverview && !g.hasOverviewCover) {
            g.hasOverviewCover = true
            g.coverId = it.id
          } else if (!g.coverId) {
            g.coverId = it.id
          }
        }
        const list = [...groups.values()].sort((a, b) => b.latestAt - a.latestAt)
        return {
          section,
          totalImages: all.length,
          totalProjects: list.length,
          projects: list.slice(offset, offset + limit),
          workbenchUrl: `${STUDIO_BASE}index.html`,
        }
      }
      const qs = new URLSearchParams({ section, q, offset: String(offset), limit: String(limit) }).toString()
      return await studioApi(`gallery?${qs}`)
    }
    case 'studio_gallery_scan':
      return await studioApi('gallery-scan', {})
    case 'studio_open_workbench':
      return await openWorkbenchInBrowser()
    case 'studio_upscale': {
      const action = args.action
      if (action === 'info') return await studioApi('upscale', { action: 'info' })
      if (action === 'status' || action === 'cancel') {
        if (!args.jobId) throw new Error('status/cancel 需要提供 jobId')
        return await studioApi('upscale', { action, jobId: String(args.jobId).trim() })
      }
      const rawId = String(args.imageId || '').trim()
      if (!rawId) throw new Error('list/start 需要提供 imageId')
      const sourceField = /^[0-9a-f]{64}$/i.test(rawId) ? { galleryId: rawId } : { imageId: rawId }
      return await studioApi('upscale', {
        action,
        ...sourceField,
        ...(action === 'start' ? { scale: Number(args.scale) || 2 } : {}),
      })
    }
    case 'studio_local_edit': {
      await ensureStudioRunning()
      const imageId = String(args.imageId || '').trim()
      const isSha = /^[0-9a-f]{64}$/i.test(imageId)
      const sourceType = args.sourceType || (isSha ? 'gallery' : 'studio')
      const imgUrl = sourceType === 'gallery'
        ? `${STUDIO_BASE}gallery-image?id=${encodeURIComponent(imageId)}`
        : `${STUDIO_BASE}image?id=${encodeURIComponent(imageId)}`
      const imgRes = await fetch(imgUrl, { signal: AbortSignal.timeout(15_000), redirect: 'error' })
      if (!imgRes.ok) throw new Error(`无法读取原图 (${imgRes.status})`)
      const imgBytes = Buffer.from(await imgRes.arrayBuffer())
      const metaMod = await import(pathToFileURL(path.join(STUDIO_ROOT, 'lib', 'gallery-meta.mjs')).href)
      const dims = metaMod.readImageDimensions(imgBytes)
      if (!dims?.width || !dims?.height) throw new Error('无法读取原图尺寸')
      const renderMod = await import(pathToFileURL(path.join(STUDIO_ROOT, 'lib', 'region-render.mjs')).href)
      const pngMod = await import(pathToFileURL(path.join(STUDIO_ROOT, 'lib', 'region-png.mjs')).href)
      const { pixels, coverage } = renderMod.regionPixels(
        { status: 'ok', confidence: 0.95, polygon: args.polygon, holes: args.holes || [] },
        dims.width,
        dims.height,
        '',
      )
      const maskPng = pngMod.grayPng(dims.width, dims.height, pixels)
      const uploadRes = await fetch(`${STUDIO_BASE}local-mask`, {
        method: 'POST',
        headers: { 'content-type': 'image/png', 'x-studio': '1' },
        body: maskPng,
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      })
      const uploadData = await uploadRes.json()
      if (!uploadRes.ok || !uploadData?.id) throw new Error(uploadData?.error || '上传局部遮罩失败')
      const plan = await studioApi('plan', {
        prompt: args.prompt,
        project: args.project || 'studio',
        sessionId: SESSION_ID,
        editSource: { source: sourceType, id: imageId },
        mask: { source: 'reference', id: uploadData.id, polarity: 'white_edit' },
      })
      return { maskId: uploadData.id, width: dims.width, height: dims.height, coverage: Number(coverage.toFixed(4)), plan }
    }
    default:
      throw new Error(`未知工具: ${name}`)
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return
  const { id, method, params } = msg
  if (method === 'notifications/initialized') return
  if (id === undefined) return
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'art-sense', version: '1.0.0' },
        },
      })
      return
    }
    if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return }
    if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return }
    if (method === 'tools/call') {
      try {
        const result = await handleToolCall(params?.name, params?.arguments || {})
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] } })
      } catch (err) {
        send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] } })
      }
      return
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  } catch (err) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message || err) } })
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  const trimmed = line.trim()
  if (!trimmed) return
  try { void handleMessage(JSON.parse(trimmed)) } catch {}
})
