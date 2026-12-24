#!/usr/bin/env node
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { normalizeAccelIntent } from '../app/lib/b3-plan.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const STUDIO_ROOT = process.env.STUDIO_ROOT || path.resolve(HERE, '..', 'app')
const STUDIO_ADDR = process.env.STUDIO_ADDR || '127.0.0.1:18944'
const STUDIO_BASE = `http://${STUDIO_ADDR}/plugins/dsh-studio/`
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

/**
 * 数据目录：ARTSENSE_DATA_DIR 非空时优先，让 MCP 与独立版共用同一份数据；
 * 未配置时回退到 app/local-data。返回绝对路径，供子进程环境显式继承。
 */
export function artsenseDataDir(env = process.env, studioRoot = STUDIO_ROOT) {
  const raw = env?.ARTSENSE_DATA_DIR
  const cleaned = typeof raw === 'string' ? raw.trim() : ''
  if (!cleaned || cleaned.includes('\0') || CONTROL.test(cleaned)) {
    return path.resolve(studioRoot, 'local-data')
  }
  return path.resolve(cleaned)
}

const DATA_DIR = artsenseDataDir()
// 使用稳定会话标识，避免 MCP 进程重启后导致 30 分钟有效期内的 planId 失效
const SESSION_ID = process.env.ARTSENSE_SESSION_ID || 'artsense-mcp-default'
const SHA256_RE = /^[0-9a-f]{64}$/i
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024

const RATIO_TABLE = Object.freeze({
  '1:1': [1024, 1024],
  '2:3': [832, 1248],
  '3:2': [1248, 832],
  '3:4': [896, 1152],
  '4:3': [1152, 896],
  '9:16': [768, 1344],
  '16:9': [1344, 768],
  '4:5': [928, 1152],
  '5:4': [1152, 928],
  '21:9': [1536, 656],
})

export const SERVER_INFO = Object.freeze({name: 'art-sense', version: '1.2.0'})

export function normalizeRatioKey(value) {
  if (typeof value !== 'string') return null
  // 必须整串匹配：否则 "-16:9" 会被当成 16:9，"1e3:2" 会被截成 3:2。
  const match = /^(\d+(?:\.\d+)?)\s*[:：/]\s*(\d+(?:\.\d+)?)$/.exec(value.trim())
  if (!match) return null
  const left = Number(match[1])
  const right = Number(match[2])
  if (!Number.isFinite(left) || !Number.isFinite(right) || left <= 0 || right <= 0) return null
  const label = `${left}:${right}`
  if (RATIO_TABLE[label]) return label
  const target = left / right
  let best = null
  let bestError = Infinity
  for (const key of Object.keys(RATIO_TABLE)) {
    const [w, h] = RATIO_TABLE[key]
    const error = Math.abs(Math.log(target / (w / h)))
    if (error < bestError) {
      best = key
      bestError = error
    }
  }
  return bestError <= 0.02 ? best : null
}

/** 将 ratio 换算为 8 的倍数且 ≤ 4096 的 width/height；无法识别时返回 null。 */
export function ratioToSize(ratio) {
  const key = normalizeRatioKey(ratio)
  if (!key) return null
  const [width, height] = RATIO_TABLE[key]
  const snap = value => Math.min(4096, Math.max(64, Math.round(value / 8) * 8))
  return { ratio: key, width: snap(width), height: snap(height) }
}

const isRealSize = value => typeof value === 'number' && Number.isFinite(value) && value > 0
// 对齐到 8 的倍数且限制在 64..4096，与 ratio 表同口径。
const snapSize = value => Math.min(4096, Math.max(64, Math.round(value / 8) * 8))

/**
 * 按比例补齐缺失/无效的单边尺寸，有效的一边永不覆盖。
 *
 * - `{width:1024, height:0}` → 保留 1024，把 0 当无效高度，按 ratio 推出高度；
 * - `{height:768, width:0}` → 保留 768，按 ratio 推出宽度；
 * - 两边都没给 / 只有一边给了无效值 → 两边都按 ratio 表补齐（沿用原行为）；
 * - 两边都有效，或未提供可识别的 ratio → 原样返回，不做任何改写。
 *
 * 只给了一边「有效值」而另一边压根没给时保持原样（不加另一维），避免覆盖调用方
 * 只关心单边尺寸的既有语义。
 */
export function applyRatioDefaults(args = {}) {
  if (!args || typeof args !== 'object') return args
  const size = ratioToSize(args.ratio)
  if (!size) return args
  const widthOk = isRealSize(args.width)
  const heightOk = isRealSize(args.height)
  if (widthOk && heightOk) return args
  const hasWidth = args.width !== undefined
  const hasHeight = args.height !== undefined
  // 单边推算用比例标签本身的比值（ratio 表的宽高已对齐过 8 的倍数，不等于精确比例）。
  const [left, right] = size.ratio.split(':').map(Number)
  if (widthOk) {
    if (!hasHeight) return args
    return { ...args, height: snapSize((args.width * right) / left) }
  }
  if (heightOk) {
    if (!hasWidth) return args
    return { ...args, width: snapSize((args.height * left) / right) }
  }
  // 两边都不有效（都没给，或显式给了 0 / 非法值）：整对按表补齐。
  return { ...args, width: size.width, height: size.height }
}

const PLAN_SUMMARY_KEYS = Object.freeze([
  'planId', 'hash', 'project', 'count', 'seed', 'prompt', 'negative',
  'width', 'height', 'steps', 'family', 'modelSelection', 'modelApplied',
  'modelReasons', 'workflowId', 'recipe', 'expires', 'blockers', 'missing',
  'ok', 'reason', 'execution', 'accelerated', 'acceleration', 'coldStart',
  'unverified', 'familyTrace', 'planSignature', 'effectivePrompt',
])

/**
 * 精简 studio_plan 默认返回：保留规划关键字段，丢弃 workflow/slots 等大对象，
 * 避免整张工作流图塞满模型上下文。
 */
export function summarizePlan(plan) {
  if (!plan || typeof plan !== 'object') return plan
  const summary = {}
  for (const key of PLAN_SUMMARY_KEYS) {
    if (plan[key] !== undefined) summary[key] = plan[key]
  }
  const args = plan.args && typeof plan.args === 'object' ? plan.args : null
  // 真实 prepare 顶层用 workflow 表示模板 id；不要把它误写成 id，也不要
  // 把整张工作流图（对象）塞进摘要。
  const workflow = args?.workflow ?? plan.workflow ?? plan.template
  if (typeof workflow === 'string' && workflow) summary.workflow = workflow
  if (args) {
    if (args.prompt !== undefined) summary.prompt = args.prompt
    if (args.seed !== undefined) summary.seed = args.seed
  }
  // 真实 prepare 总是把规范化后的负面提示词放在计划顶层（空串也放），
  // args.negative 只是给历史调用方留的兜底。
  const negative = typeof plan.negative === 'string' ? plan.negative : args?.negative
  if (typeof negative === 'string') summary.negative = negative
  const effectivePrompt = args?.effectivePrompt ?? plan.effectivePrompt
  if (typeof effectivePrompt === 'string') summary.effectivePrompt = effectivePrompt
  if (summary.modelReasons && Array.isArray(summary.modelReasons)) {
    summary.modelReasons = summary.modelReasons.slice(0, 8)
  }
  if (summary.modelSelection === null) summary.modelSelection = null
  if (Array.isArray(summary.blockers) && summary.blockers.length) {
    summary.blockers = summary.blockers.map(item => (item && typeof item === 'object'
      ? { code: item.code, field: item.field, message: item.message }
      : item))
  }
  summary.planTrimmed = true
  return summary
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function clampWaitSeconds(val, max = 180) {
  const n = Number(val)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(max, Math.floor(n))
}

function apiTimeoutMs(route) {
  if (route === 'plan') return 180_000
  if (route === 'generate') return 90_000
  if (route === 'gallery-scan' || route === 'models') return 60_000
  return 15_000
}

// STUDIO_ADDR 允许 localhost，但 Node 的 fetch 在部分系统不会把它解析到
// 127.0.0.1；网络失败时给出可直接照做的提示，避免只看到 "fetch failed"。
function localhostHint() {
  const match = /^(?:https?:\/\/)?localhost(?::(\d+))?/i.exec(String(STUDIO_ADDR || '').trim())
  if (!match) return ''
  return `（当前 STUDIO_ADDR=${STUDIO_ADDR}；请改用 127.0.0.1:${match[1] || '18944'}，例如 STUDIO_ADDR=127.0.0.1:${match[1] || '18944'}）`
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
    env: { ...process.env, ARTSENSE_DATA_DIR: DATA_DIR },
  })
  child.unref()
  for (let i = 0; i < 30; i += 1) {
    await sleep(400)
    if (await isHealthy()) return { started: true, healthy: true }
  }
  throw new Error(`ArtSense 服务启动超时（${STUDIO_ADDR}），请检查 Node.js 版本（需 >= 22）或端口占用${localhostHint()}`)
}

async function studioApi(route, body = null) {
  await ensureStudioRunning()
  const init = {
    redirect: 'error',
    signal: AbortSignal.timeout(apiTimeoutMs(route)),
  }
  if (body !== null) {
    init.method = 'POST'
    init.headers = {
      'content-type': 'application/json',
      'x-studio': '1',
    }
    init.body = JSON.stringify(body)
  }
  let res
  try {
    res = await fetch(`${STUDIO_BASE}${route}`, init)
  } catch (error) {
    const code = error?.cause?.code || error?.code || ''
    throw new Error(`无法连接知画服务 ${STUDIO_ADDR}${code ? `（${code}）` : ''}：${error?.message || error}${localhostHint()}`)
  }
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = { raw: text }
  }
  if (!res.ok) {
    throw new Error(data?.error || `知画服务请求失败 (${res.status})`)
  }
  return data
}

function summarizeJob(job) {
  if (!job || typeof job !== 'object') return null
  const images = Array.isArray(job.images)
    ? job.images.map(img => ({
        image_id: img.image_id,
        batch_id: img.batch_id,
        selected: Boolean(img.selected),
        seed: img.seed,
        ...(img.filename ? { filename: img.filename } : {}),
      }))
    : []
  return {
    id: job.id,
    project: job.project || 'studio',
    stage: job.stage || (job.end ? '已完成' : '运行中'),
    finished: Boolean(job.end || job.error),
    start: job.start,
    end: job.end || null,
    error: job.error || null,
    uncertain: Boolean(job.uncertain),
    count: job.count,
    template: job.template,
    prompt: job.prompt,
    seed: job.seed,
    ...(job.modelSelection ? { modelSelection: job.modelSelection } : {}),
    images,
  }
}

async function waitUntilIdle(maxWaitSeconds) {
  const deadline = Date.now() + maxWaitSeconds * 1000
  while (true) {
    const state = await studioApi('state')
    if (!state?.busy) return { idle: true, state }
    if (Date.now() >= deadline) {
      const active = Array.isArray(state?.jobs) ? state.jobs.find(j => !j.end && !j.error) : null
      return { idle: false, state, active }
    }
    await sleep(2000)
  }
}

async function waitForJobCompletion(jobId, maxWaitSeconds) {
  const deadline = Date.now() + maxWaitSeconds * 1000
  let lastState = null
  while (true) {
    lastState = await studioApi('state')
    const jobs = Array.isArray(lastState?.jobs) ? lastState.jobs : []
    const found = jobs.find(j => j.id === jobId)
    if (found && (found.end || found.error)) {
      return { busy: Boolean(lastState?.busy), job: summarizeJob(found), finished: true, timedOut: false }
    }
    if (!lastState?.busy && !found) {
      return { busy: false, job: null, finished: false, timedOut: false }
    }
    if (Date.now() >= deadline) {
      return {
        busy: Boolean(lastState?.busy),
        job: summarizeJob(found),
        finished: Boolean(found?.end || found?.error),
        timedOut: true,
      }
    }
    await sleep(2000)
  }
}

async function openWorkbenchInBrowser() {
  await ensureStudioRunning()
  const url = `${STUDIO_BASE}index.html`
  if (process.platform === 'win32') {
    const child = spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' })
    child.unref()
  } else if (process.platform === 'darwin') {
    const child = spawn('open', [url], { detached: true, stdio: 'ignore' })
    child.unref()
  } else {
    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' })
    child.unref()
  }
  return { ok: true, url }
}

export const TOOLS = [
  {
    name: 'studio_health',
    description: '检查本地「知画 · ArtSense」服务与 ComfyUI 运行状态；若服务未运行会自动在后台启动。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'studio_plan',
    description: '只读规划生图方案（不启动 GPU）。根据提示词与项目历史经验自动选择工作流、底模、LoRA 与参数，返回 planId（有效 30 分钟）。如需显式指定底模/LoRA，请先调用 studio_models 获取真实 id。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '生图或改图的自然语言描述' },
        negative: { type: 'string', description: '负面提示词（可选）。会随计划一起锁定，按 planId 提交时由服务端从计划恢复；要求更多负面词请重新规划。' },
        project: { type: 'string', description: '项目名称（不同项目的反馈与作品按项目分组，默认 studio）' },
        count: { type: 'number', description: '生成张数（1-8）' },
        ratio: { type: 'string', description: '画面比例，如 2:3、3:4、1:1、16:9。只为缺失或无效（含传 0）的一边补尺寸，显式给出的有效尺寸永远不会被覆盖；宽高都有效时本参数不生效。' },
        width: { type: 'number', description: '画面宽度（可选，显式传入时优先于 ratio）' },
        height: { type: 'number', description: '画面高度（可选，显式传入时优先于 ratio）' },
        steps: { type: 'number', description: '采样步数（可选，显式覆盖速度档位推导；局部编辑与加速模板会按真实加速件校正）' },
        speed: {
          type: 'string',
          enum: ['preview', 'standard', 'fine'],
          description: '速度档位（可选，默认 standard）：preview 快速预览、standard 标准、fine 精细。显式 steps 优先。',
        },
        workflow: { type: 'string', description: '指定工作流标识（可选）' },
        family: {
          type: 'string',
          enum: ['krea2', 'moss', 'qwen', 'fibo2'],
          description: '指定系列（可选）。与网页同一套规划：不传则按可用底模/模板与加速设置自动选择。',
        },
        accel: {
          type: 'string',
          enum: ['auto', 'native', 'accel'],
          description: '加速偏好（可选，默认 auto）：auto 与网页默认一致，native 只走原生工作流，accel 优先已验证的加速工作流。',
        },
        ignoreMemory: { type: 'boolean', description: '是否忽略历史记忆（可选）' },
        modelSelection: {
          type: 'object',
          description: '显式锁定底模与 LoRA（可选；不传则由知画自动搭配）。必须严格遵循 { baseId, loras: [{ id, strength }] } 格式，id 必须来自 studio_models 返回的真实条目。',
          properties: {
            baseId: { type: 'string', description: '底模 id（来自 studio_models 中 kind 为 base 的条目 id）' },
            loras: {
              type: 'array',
              description: '要叠加的 LoRA 列表（不需要 LoRA 时传空数组 []）',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: 'LoRA 的 id（来自 studio_models 中 kind 为 lora 的条目 id）' },
                  strength: { type: 'number', description: 'LoRA 权重强度，常见范围 0.4 ~ 1.0' },
                },
                required: ['id', 'strength'],
                additionalProperties: false,
              },
            },
          },
          required: ['baseId', 'loras'],
          additionalProperties: false,
        },
        revision: {
          type: 'object',
          description: '基于已有知画作品复刻或续改时的参数（可选）',
          properties: {
            parentImageId: { type: 'string', description: '父作品的 Studio image_id' },
            mode: { type: 'string', enum: ['revise', 'replay'], description: 'revise 续改 / replay 复刻' },
            instruction: { type: 'string', description: '续改说明（可选）' },
          },
          additionalProperties: true,
        },
      },
      required: ['prompt'],
      additionalProperties: true,
    },
  },
  {
    name: 'studio_generate',
    description: '提交 studio_plan 返回的方案开始生图（submit）、查询任务进度（status）或核对中断任务（reconcile）。支持 waitSeconds 等待任务完成，以及 waitIfBusy 在前一个任务未结束时自动排队等待，减少轮询和撞锁。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['submit', 'status', 'reconcile'], description: '操作类型' },
        planId: { type: 'string', description: 'studio_plan 返回的方案编号（submit 时必填）' },
        job: { type: 'string', description: '任务编号（status 精准查询或 reconcile 核对时使用）' },
        project: { type: 'string', description: '项目名称（可选；status 时可按项目筛选最近任务）' },
        waitSeconds: { type: 'number', description: '可选等待秒数（0~180）：submit 或 status 时自动轮询等待任务完成，超时后返回当前进度' },
        waitIfBusy: { type: 'boolean', description: 'submit 时若已有任务在跑，是否先等待空闲再提交（默认在 waitSeconds > 0 时自动开启）' },
        limit: { type: 'number', description: 'status 查询列表时返回的任务条数上限（1~30，默认 10）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_image',
    description: '直接读取知画作品图片（返回尺寸元数据与图片本体），供多模态模型直接看图质检或在 studio_local_edit 前定位目标多边形坐标，无需借助终端命令下载。',
    inputSchema: {
      type: 'object',
      properties: {
        imageId: { type: 'string', description: '作品编号（自动识别 64 位作品库 SHA-256、Studio image_id 或超分版本 ID）' },
        sourceType: { type: 'string', enum: ['auto', 'gallery', 'studio', 'upscale'], description: '图片来源类型，默认 auto 自动识别' },
        includeImage: { type: 'boolean', description: '是否直接内联返回图片供视觉查看（默认 true）' },
      },
      required: ['imageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_review',
    description: '按用户明确反馈记录或撤回对作品的评价（adopted/kept/rejected/undo/read）。自动兼容 Studio image_id 与 64 位作品库 SHA-256。',
    inputSchema: {
      type: 'object',
      properties: {
        imageId: { type: 'string', description: '作品编号（Studio image_id 或 64 位作品库 SHA-256）' },
        verdict: { type: 'string', enum: ['read', 'adopted', 'kept', 'rejected', 'undo'], description: '评价动作' },
        project: { type: 'string', description: '项目名称（Studio 作品评价时建议传入）' },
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
    description: '查询本地已登记的底模（base/checkpoint）和 LoRA 列表，或触发重新扫描本地模型目录（action: "scan"）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'scan', 'scan-state'], description: 'list 查询模型（默认），scan 重新扫描本地新放进目录的模型与 LoRA（先入库立即可用，后台算指纹），scan-state 查询扫描/指纹进度' },
        q: { type: 'string', description: '搜索关键词（可选，空则返回概览）' },
        type: { type: 'string', description: '筛选类型：base / checkpoint / unet 或 lora（可选）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'studio_gallery',
    description: '查询本地知画作品库。支持按分区（daily/experiment）、关键词搜索、按项目聚合查看各项目封面，或传入 project 精准查看某个项目下的全部作品。',
    inputSchema: {
      type: 'object',
      properties: {
        section: { type: 'string', enum: ['daily', 'experiment'], description: '分区，默认 daily' },
        project: { type: 'string', description: '按项目名称精确筛选该项目的作品（传入后自动返回单图列表）' },
        q: { type: 'string', description: '按项目名、提示词或模型搜索（可选）' },
        groupByProject: { type: 'boolean', description: '是否按项目聚合返回项目清单（默认 true；指定 project 时忽略）' },
        limit: { type: 'number', description: '返回条数上限（1-60，默认 24）' },
        offset: { type: 'number', description: '分页偏移量（默认 0）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'studio_gallery_scan',
    description: '触发本地作品库重新扫描，收录新生成作品并清理已排除的质检裁切图。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'studio_open_workbench',
    description: '确保本地「知画 · ArtSense」服务已启动，并在系统浏览器中打开完整的可视化画台与作品库页面。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'studio_upscale',
    description: '本地高清超分放大：支持查询能力(info)、查询某图已有超分版本(list)、启动放大(start)、查进度(status)和取消(cancel)。支持 waitSeconds 等待超分完成。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['info', 'list', 'start', 'status', 'cancel'], description: '操作类型' },
        imageId: { type: 'string', description: '作品编号（自动识别 64 位作品库 SHA-256 或 Studio image_id，list/start 时必填）' },
        scale: { type: 'number', description: '放大倍数（1.5、2 或 4，start 时可选，默认 2；非模型原生倍率时会用精确尺寸 ImageScale 收口）' },
        engine: {
          type: 'string',
          enum: ['upscale-model', 'seedvr2-7b'],
          description: '可选超分引擎（仅 start 生效）：upscale-model=通用放大模型（upscale_models），seedvr2-7b=SeedVR2 7B；不传时按倍率自动选择。可先用 action:info 查看 engines[].id 与 models[]。',
        },
        model: {
          type: 'string',
          maxLength: 512,
          description: '可选放大模型文件名（仅 start 生效，必须来自 info 的 upscaleModels[].name，如 4x-UltraSharp.pth / RealESRGAN_x2plus.pth）；文件名未标注倍率的模型会按目标尺寸精确缩放。',
        },
        jobId: { type: 'string', description: '超分任务编号（status/cancel 时必填）' },
        waitSeconds: { type: 'number', description: '可选等待秒数（0~180）：start 或 status 时等待超分完成' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_local_edit',
    description: '零成本多模态局部改图：先用 studio_image 看原图，再直接提供归一化多边形轮廓点集（0~1000 坐标系），本地渲染羽化遮罩并生成知画局部改图方案（planId），无需第三方视觉 API。',
    inputSchema: {
      type: 'object',
      properties: {
        imageId: { type: 'string', description: '原图编号（作品库 64 位 SHA-256 或 Studio image_id）' },
        sourceType: { type: 'string', enum: ['gallery', 'studio'], description: '原图来源类型，默认自动识别（64 位哈希为 gallery，否则为 studio）' },
        prompt: { type: 'string', description: '局部修改指令，如“把白色杯子改成蓝色，其他不变”' },
        polygon: {
          type: 'array',
          description: '目标外轮廓顺时针顶点数组 [[x,y], ...]，坐标范围 0 到 1000（至少 3 个点，建议 12~32 个点贴合边缘）',
          items: { type: 'array', items: { type: 'number' } },
        },
        holes: {
          type: 'array',
          description: '可选内部镂空多边形数组 [[[x,y], ...], ...]（如杯子把手内部）',
          items: {
            type: 'array',
            items: { type: 'array', items: { type: 'number' } },
          },
        },
        family: {
          type: 'string',
          enum: ['qwen', 'fibo2', 'krea2', 'moss'],
          description: '局部改图系列（可选）：不传时与网页一致，本机有 Qwen/FIBO2 时优先于 Krea 2。',
        },
        project: { type: 'string', description: '项目名称（可选）' },
      },
      required: ['imageId', 'prompt', 'polygon'],
      additionalProperties: false,
    },
  },
]

async function fetchStudioImage(imageId, sourceType = 'auto') {
  await ensureStudioRunning()
  const rawId = String(imageId || '').trim()
  if (!rawId) throw new Error('必须提供 imageId')

  let resolvedType = sourceType
  if (!resolvedType || resolvedType === 'auto') {
    resolvedType = SHA256_RE.test(rawId) ? 'gallery' : 'studio'
  }

  const endpointMap = {
    gallery: `${STUDIO_BASE}gallery-image?id=${encodeURIComponent(rawId)}`,
    studio: `${STUDIO_BASE}image?id=${encodeURIComponent(rawId)}`,
    upscale: `${STUDIO_BASE}upscale-image?id=${encodeURIComponent(rawId)}`,
  }
  const url = endpointMap[resolvedType]
  if (!url) throw new Error(`不支持的 sourceType: ${resolvedType}`)

  let res = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: 'error' })
  if (!res.ok && sourceType === 'auto' && resolvedType === 'studio') {
    const upUrl = endpointMap.upscale
    const upRes = await fetch(upUrl, { signal: AbortSignal.timeout(15_000), redirect: 'error' })
    if (upRes.ok) {
      res = upRes
      resolvedType = 'upscale'
    }
  }
  if (!res.ok) {
    throw new Error(`无法读取图片（sourceType=${resolvedType}, status=${res.status}）`)
  }
  const bytes = Buffer.from(await res.arrayBuffer())
  const mimeType = (res.headers.get('content-type') || 'image/png').split(';')[0].trim()
  let dims = null
  try {
    const metaMod = await import(pathToFileURL(path.join(STUDIO_ROOT, 'lib', 'gallery-meta.mjs')).href)
    dims = metaMod.readImageDimensions(bytes)
  } catch {}
  return {
    imageId: rawId,
    sourceType: resolvedType,
    url: endpointMap[resolvedType],
    mimeType,
    bytes,
    width: dims?.width || null,
    height: dims?.height || null,
  }
}

export async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'studio_health': {
      const boot = await ensureStudioRunning()
      const health = await studioApi('health')
      return { ...health, autoStarted: boot.started, workbenchUrl: `${STUDIO_BASE}index.html` }
    }
    case 'studio_plan': {
      const planArgs = applyRatioDefaults({ ...args })
      delete planArgs.session
      delete planArgs.sessionId
      // 与网页共用同一套规划输入：accel 归一化后随计划一起下发，
      // 后端 chooseFamilyRoute 用同一个函数判定加速与步数。
      if (planArgs.accel !== undefined) planArgs.accel = normalizeAccelIntent(planArgs.accel)
      const plan = await studioApi('plan', { ...planArgs, session: SESSION_ID, sessionId: SESSION_ID })
      return summarizePlan(plan)
    }
    case 'studio_generate': {
      const action = args.action
      const waitSec = clampWaitSeconds(args.waitSeconds)
      if (action === 'submit') {
        if (!args.planId) throw new Error('submit 需要提供 studio_plan 返回的 planId')
        const shouldWaitIdle = args.waitIfBusy === true || (args.waitIfBusy !== false && waitSec > 0)
        if (shouldWaitIdle) {
          const idleWait = Math.max(waitSec, 60)
          const idleCheck = await waitUntilIdle(idleWait)
          if (!idleCheck.idle) {
            throw new Error(
              `等待 ${idleWait}s 后仍有任务未结束（job=${idleCheck.active?.id || 'unknown'}, stage=${idleCheck.active?.stage || '运行中'}），请稍后再试或用 status 查询进度。`,
            )
          }
        }
        const submitted = await studioApi('generate', {
          planId: args.planId,
          project: args.project,
          session: SESSION_ID,
          sessionId: SESSION_ID,
        })
        if (waitSec > 0 && submitted?.id) {
          const waited = await waitForJobCompletion(submitted.id, waitSec)
          return { submitted: summarizeJob(submitted), ...waited }
        }
        return summarizeJob(submitted) || submitted
      }
      if (action === 'reconcile') {
        if (!args.job) throw new Error('reconcile 需要提供待核对的任务编号 job')
        return await studioApi('reconcile', {
          id: String(args.job).trim(),
          project: args.project,
          session: SESSION_ID,
          sessionId: SESSION_ID,
        })
      }
      if (args.job && waitSec > 0) {
        return await waitForJobCompletion(String(args.job).trim(), waitSec)
      }
      const state = await studioApi('state')
      const jobs = Array.isArray(state?.jobs) ? state.jobs : []
      if (args.job) {
        const targetId = String(args.job).trim()
        const match = jobs.find(j => j.id === targetId)
        return {
          busy: Boolean(state?.busy),
          found: Boolean(match),
          job: summarizeJob(match),
        }
      }
      const limit = Math.min(30, Math.max(1, Number(args.limit) || 10))
      const filtered = args.project
        ? jobs.filter(j => (j.project || 'studio') === args.project)
        : jobs
      const activeJob = jobs.find(j => !j.end && !j.error) || null
      return {
        busy: Boolean(state?.busy),
        activeJob: summarizeJob(activeJob),
        ...(args.project ? { project: args.project } : {}),
        totalJobs: filtered.length,
        recentJobs: filtered.slice(0, limit).map(summarizeJob),
      }
    }
    case 'studio_image': {
      const img = await fetchStudioImage(args.imageId, args.sourceType || 'auto')
      const meta = {
        imageId: img.imageId,
        sourceType: img.sourceType,
        width: img.width,
        height: img.height,
        mimeType: img.mimeType,
        bytes: img.bytes.length,
        url: img.url,
      }
      const content = [{ type: 'text', text: JSON.stringify(meta, null, 2) }]
      if (args.includeImage !== false) {
        if (img.bytes.length <= MAX_INLINE_IMAGE_BYTES) {
          content.push({
            type: 'image',
            data: img.bytes.toString('base64'),
            mimeType: img.mimeType,
          })
        } else {
          content.push({
            type: 'text',
            text: `图片体积 ${(img.bytes.length / 1024 / 1024).toFixed(2)} MB 超过内联上限（8 MB），请通过画台 URL 查看：${img.url}`,
          })
        }
      }
      return { __mcpContent: content }
    }
    case 'studio_review': {
      const rawId = String(args.imageId || '').trim()
      if (SHA256_RE.test(rawId) && args.verdict !== 'read') {
        const mappedVerdict = args.verdict === 'undo' ? 'pending' : args.verdict
        const res = await studioApi('gallery-verdict', { id: rawId, verdict: mappedVerdict })
        return { ...res, source: 'gallery-verdict', imageId: rawId, verdict: mappedVerdict }
      }
      return await studioApi('review', args)
    }
    case 'studio_models': {
      if (args.action === 'scan') {
        return await studioApi('models', { action: 'scan' })
      }
      if (args.action === 'scan-state') {
        const reply = await studioApi('v2-settings', { action: 'model-scan-state' })
        return reply?.scan ?? { scanning: false, phase: 'idle' }
      }
      const data = await studioApi('models')
      const models = Array.isArray(data?.models) ? data.models : []
      const q = (args.q || '').trim().toLowerCase()
      const rawType = (args.type || '').trim().toLowerCase()
      const normType = ['checkpoint', 'unet', 'ckpt', 'base'].includes(rawType) ? 'base' : rawType
      const filtered = models.filter(m => {
        if (normType) {
          const kind = String(m.kind || m.type || '').toLowerCase()
          const mappedKind = ['checkpoint', 'unet', 'ckpt', 'base'].includes(kind) ? 'base' : kind
          if (mappedKind !== normType) return false
        }
        if (!q) return true
        return JSON.stringify(m).toLowerCase().includes(q)
      })
      return {
        total: filtered.length,
        usageHint: '在 studio_plan.modelSelection 中传入 { baseId: "<kind为base的id>", loras: [{ id: "<kind为lora的id>", strength: 0.8 }] }',
        items: filtered.slice(0, 40),
      }
    }
    case 'studio_gallery': {
      const section = args.section === 'experiment' ? 'experiment' : 'daily'
      const q = typeof args.q === 'string' ? args.q : ''
      const projectFilter = typeof args.project === 'string' ? args.project.trim() : ''
      const limit = Math.min(60, Math.max(1, Number(args.limit) || 24))
      const offset = Math.max(0, Number(args.offset) || 0)

      if (projectFilter) {
        const matched = []
        let off = 0
        let total = 0
        const searchQ = q || projectFilter
        for (let page = 0; page < 40; page += 1) {
          const qs = new URLSearchParams({ section, q: searchQ, offset: String(off), limit: '60' }).toString()
          const res = await studioApi(`gallery?${qs}`)
          const items = Array.isArray(res?.items) ? res.items : []
          for (const it of items) {
            if ((it.project || '未分组作品') === projectFilter) matched.push(it)
          }
          total = Number(res?.total) || off + items.length
          off += items.length
          if (!items.length || off >= total) break
        }
        return {
          section,
          project: projectFilter,
          total: matched.length,
          items: matched.slice(offset, offset + limit),
          workbenchUrl: `${STUDIO_BASE}index.html`,
        }
      }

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
          if (it.isOverview && !g.hasOverviewCover) {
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
    case 'studio_gallery_scan': {
      return await studioApi('gallery-scan', {})
    }
    case 'studio_open_workbench': {
      return await openWorkbenchInBrowser()
    }
    case 'studio_upscale': {
      const action = args.action
      const waitSec = clampWaitSeconds(args.waitSeconds)
      if (action === 'info') return await studioApi('upscale', { action: 'info' })
      if (action === 'status' || action === 'cancel') {
        if (!args.jobId) throw new Error('status/cancel 需要提供 jobId')
        const jobId = String(args.jobId).trim()
        if (action === 'status' && waitSec > 0) {
          const deadline = Date.now() + waitSec * 1000
          while (true) {
            const st = await studioApi('upscale', { action: 'status', jobId })
            const stateStr = String(st?.status || st?.state || '').toLowerCase()
            if (['done', 'completed', 'succeeded', 'failed', 'error', 'cancelled', 'canceled'].includes(stateStr) || st?.done || st?.error) {
              return st
            }
            if (Date.now() >= deadline) return { ...st, timedOut: true }
            await sleep(2000)
          }
        }
        return await studioApi('upscale', { action, jobId })
      }
      const rawId = String(args.imageId || '').trim()
      if (!rawId) throw new Error('list/start 需要提供 imageId')
      const sourceField = SHA256_RE.test(rawId) ? { galleryId: rawId } : { imageId: rawId }
      const requestedEngine = typeof args.engine === 'string' ? args.engine.trim() : ''
      const requestedModel = typeof args.model === 'string' ? args.model.trim() : ''
      const started = await studioApi('upscale', {
        action,
        ...sourceField,
        ...(action === 'start' ? {
          scale: Number(args.scale) || 2,
          ...(requestedEngine ? { engine: requestedEngine } : {}),
          ...(requestedModel ? { model: requestedModel } : {}),
        } : {}),
      })
      if (action === 'start' && waitSec > 0 && started?.jobId) {
        const deadline = Date.now() + waitSec * 1000
        while (true) {
          const st = await studioApi('upscale', { action: 'status', jobId: started.jobId })
          const stateStr = String(st?.status || st?.state || '').toLowerCase()
          if (['done', 'completed', 'succeeded', 'failed', 'error', 'cancelled', 'canceled'].includes(stateStr) || st?.done || st?.error) {
            return { started, status: st }
          }
          if (Date.now() >= deadline) return { started, status: st, timedOut: true }
          await sleep(2000)
        }
      }
      return started
    }
    case 'studio_local_edit': {
      const img = await fetchStudioImage(args.imageId, args.sourceType || 'auto')
      if (!img.width || !img.height) throw new Error('无法读取原图尺寸')
      const renderMod = await import(pathToFileURL(path.join(STUDIO_ROOT, 'lib', 'region-render.mjs')).href)
      const pngMod = await import(pathToFileURL(path.join(STUDIO_ROOT, 'lib', 'region-png.mjs')).href)
      const { pixels, coverage } = renderMod.regionPixels(
        { status: 'ok', confidence: 0.95, polygon: args.polygon, holes: args.holes || [] },
        img.width,
        img.height,
        '',
      )
      const maskPng = pngMod.grayPng(img.width, img.height, pixels)
      const uploadRes = await fetch(`${STUDIO_BASE}local-mask`, {
        method: 'POST',
        headers: { 'content-type': 'image/png', 'x-studio': '1' },
        body: maskPng,
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      })
      const uploadData = await uploadRes.json()
      if (!uploadRes.ok || !uploadData?.id) {
        throw new Error(uploadData?.error || '上传局部遮罩失败')
      }
      const planBody = {
        prompt: args.prompt,
        project: args.project || 'studio',
        session: SESSION_ID,
        sessionId: SESSION_ID,
        editSource: { source: img.sourceType === 'gallery' ? 'gallery' : 'studio', id: img.imageId },
        mask: { source: 'reference', id: uploadData.id, polarity: 'white_edit' },
      }
      // 系列选择与网页一致：显式传入时锁定，不传时后端按 Qwen → FIBO2 → Krea2 → MOSS 选可用系列。
      if (args.family !== undefined) planBody.family = String(args.family).trim()
      if (!planBody.family) delete planBody.family
      const plan = await studioApi('plan', planBody)
      const planning = summarizePlan(plan)
      // 只返回摘要与提交必需的少量字段，绝不把整张 workflow 图塞回模型上下文。
      return {
        maskId: uploadData.id,
        width: img.width,
        height: img.height,
        coverage: Number(coverage.toFixed(4)),
        planId: planning.planId ?? null,
        workflow: planning.workflow ?? null,
        family: planning.family ?? plan?.family,
        steps: planning.steps ?? plan?.steps,
        accelerated: planning.accelerated === true,
        acceleration: planning.acceleration ?? null,
        modelUnverified: planning.unverified === true,
        blockers: Array.isArray(planning.blockers) ? planning.blockers : [],
        planning,
      }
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
          serverInfo: SERVER_INFO,
        },
      })
      return
    }
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} })
      return
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
      return
    }
    if (method === 'tools/call') {
      const toolName = params?.name
      const toolArgs = params?.arguments || {}
      try {
        const result = await handleToolCall(toolName, toolArgs)
        const content = Array.isArray(result?.__mcpContent)
          ? result.__mcpContent
          : [{ type: 'text', text: JSON.stringify(result, null, 2) }]
        send({
          jsonrpc: '2.0',
          id,
          result: { content },
        })
      } catch (err) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: String(err?.message || err) }],
          },
        })
      }
      return
    }
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: String(err?.message || err) },
    })
  }
}

const isCli = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (isCli) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return
    }
    void handleMessage(parsed)
  })
}
