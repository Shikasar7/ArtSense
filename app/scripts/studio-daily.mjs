#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createStudioDaily } from '../lib/studio-daily.mjs'
import { ensureDataDir } from '../service.js'

const ACTIONS = new Set(['start', 'state', 'image', 'stop', 'resume'])
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const STUDIO_ROOT = path.resolve(SCRIPT_DIR, '..')

function parseArgs(argv) {
  const parsed = {
    action: null,
    root: null,
    deps: null,
    input: null,
    wait: false,
    pretty: false,
    help: false,
    json: null,
    flags: {},
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      parsed.help = true
    } else if (arg === '--wait' || arg === '--wait-terminal') {
      parsed.wait = true
    } else if (arg === '--pretty') {
      parsed.pretty = true
    } else if (arg === '--root' || arg === '--deps' || arg === '--input') {
      const value = argv[++index]
      if (value === undefined) throw Error(`${arg} 缺少参数值`)
      parsed[arg.slice(2)] = value
    } else if (arg.startsWith('--root=')) {
      parsed.root = arg.slice(7)
    } else if (arg.startsWith('--deps=')) {
      parsed.deps = arg.slice(7)
    } else if (arg.startsWith('--input=')) {
      parsed.input = arg.slice(8)
    } else if (arg.startsWith('--')) {
      const [key, raw] = arg.slice(2).split('=', 2)
      const value = raw ?? argv[++index]
      if (value === undefined) throw Error(`--${key} 缺少参数值`)
      parsed.flags[key] = value
    } else if (!parsed.action && ACTIONS.has(arg)) {
      parsed.action = arg
    } else if (arg.trim().startsWith('{')) {
      parsed.json = arg
    } else {
      throw Error(`未知参数: ${arg}`)
    }
  }
  return parsed
}

function readStdin(stream = process.stdin) {
  return new Promise((resolve, reject) => {
    let data = ''
    stream.setEncoding('utf8')
    stream.on('data', chunk => { data += chunk })
    stream.on('end', () => resolve(data))
    stream.on('error', reject)
  })
}

function flagValue(flags, keys) {
  for (const key of keys) {
    if (Object.hasOwn(flags, key)) return flags[key]
  }
  return undefined
}

function buildPayload(parsed, inputText) {
  const raw = parsed.json ?? parsed.input
  if (raw && raw !== '-') return JSON.parse(raw)
  if (inputText && inputText.trim()) return JSON.parse(inputText)
  const payload = {}
  const sessionId = flagValue(parsed.flags, ['session', 'sessionId'])
  const taskId = flagValue(parsed.flags, ['task', 'taskId'])
  const planId = flagValue(parsed.flags, ['plan', 'planId'])
  const projectId = flagValue(parsed.flags, ['project', 'projectId'])
  const workflowId = flagValue(parsed.flags, ['workflow', 'workflowId'])
  const topic = flagValue(parsed.flags, ['topic'])
  const rubric = flagValue(parsed.flags, ['rubric'])
  const maxImages = flagValue(parsed.flags, ['max-images', 'maxImages'])
  const autoOptimize = flagValue(parsed.flags, ['auto-optimize', 'autoOptimize'])
  const ignoreMemory = flagValue(parsed.flags, ['ignore-memory', 'ignoreMemory'])
  for (const [key, value] of Object.entries({
    sessionId, taskId, planId, projectId, workflowId, topic, rubric,
  })) {
    if (value !== undefined) payload[key] = value
  }
  if (maxImages !== undefined) payload.maxImages = Number(maxImages)
  if (autoOptimize !== undefined) payload.autoOptimize = autoOptimize === true || autoOptimize === 'true'
  if (ignoreMemory !== undefined) payload.ignoreMemory = ignoreMemory === true || ignoreMemory === 'true'
  return payload
}

async function importDependencies(depsPath) {
  if (!depsPath) return null
  const absolute = path.resolve(depsPath)
  const loaded = await import(`${pathToFileURL(absolute).href}?v=${Date.now()}`)
  const value = loaded.default && typeof loaded.default === 'object'
    ? { ...loaded.default, ...loaded }
    : loaded
  const config = value.config ?? value.options ?? {}
  let reviewer = value.reviewer ?? null
  if (!reviewer) {
    for (const factoryName of ['createStudioDailyReviewer', 'createDailyReviewer', 'createReviewer']) {
      if (typeof value[factoryName] === 'function') {
        reviewer = value[factoryName]({ root: value.root, config })
        break
      }
    }
  }
  return {
    root: value.root,
    studioApi: value.studioApi ?? value.api,
    reviewer,
    config,
    experienceStore: value.experienceStore,
    cleanup: typeof value.cleanup === 'function' ? value.cleanup
      : typeof value.close === 'function' ? value.close : null,
  }
}

async function loadDefaultReviewer(root, config) {
  const reviewModule = path.join(STUDIO_ROOT, 'lib', 'studio-daily-review.mjs')
  if (!fs.existsSync(reviewModule)) return null
  const loaded = await import(`${pathToFileURL(reviewModule).href}?v=${Date.now()}`)
  for (const name of ['createStudioDailyReviewer', 'createDailyReviewer', 'createReviewer']) {
    if (typeof loaded[name] === 'function') return loaded[name]({ root, config })
  }
  if (loaded.reviewer && typeof loaded.reviewer.inspect === 'function') return loaded.reviewer
  if (loaded.default && typeof loaded.default.inspect === 'function') return loaded.default
  return null
}

export async function loadStudioDaily({ root, depsPath, config: extraConfig } = {}) {
  const injected = await importDependencies(depsPath)
 const dataRoot = path.resolve(
    root
    ?? injected?.root
    // 与其他入口统一：优先 ARTSENSE_DATA_DIR，未配置时才是 app/local-data。
    ?? ensureDataDir(),
  )
  const config = { ...(injected?.config ?? {}), ...(extraConfig ?? {}) }
  let studioApi = injected?.studioApi
  let cleanup = injected?.cleanup ?? null
  if (!studioApi) {
    const { studio } = await import('../studio.js')
    const { openMemory } = await import('../lib/memory.mjs')
    const app = studio({ root: dataRoot })
    const memory = openMemory(dataRoot)
    studioApi = {
      ...app,
      resolvePlan: typeof app.resolvePlan === 'function'
        ? ({ planId, session }) => app.resolvePlan({ planId, session })
        : ({ planId, session }) => memory.resolve(planId, session),
    }
    cleanup ??= () => app.close?.()
  }
  const reviewer = injected?.reviewer ?? await loadDefaultReviewer(dataRoot, config)
  const controller = createStudioDaily({
    root: dataRoot,
    studioApi,
    reviewer,
    config,
    ...(injected?.experienceStore ? { experienceStore: injected.experienceStore } : {}),
  })
  return {
    root: dataRoot,
    controller,
    studioApi,
    reviewer,
    config,
    cleanup,
  }
}

function formatJson(value, pretty) {
  return JSON.stringify(value, (_key, item) => {
    if (Buffer.isBuffer(item)) return { type: 'Buffer', base64: item.toString('base64') }
    if (item && item.type === 'Buffer' && Array.isArray(item.data)) {
      return { type: 'Buffer', base64: Buffer.from(item.data).toString('base64') }
    }
    return item
  }, pretty ? 2 : 0)
}

async function waitForTerminal(controller, payload, timeoutMs, pollMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const current = controller.state(payload)
    if (['completed', 'failed', 'stopped'].includes(current.status)) return current
    if (Date.now() >= deadline) return current
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
}

function usage() {
  return [
    'Usage: node scripts/studio-daily.mjs <start|state|image|stop|resume> [options] [json]',
    'Options:',
    '  --root <dir>      Studio data directory',
    '  --deps <module>   Synthetic/host dependency module exporting studioApi/reviewer/config',
    '  --input <json>    Request payload JSON, or - for stdin',
    '  --wait            Wait for start/resume terminal state',
    '  --pretty          Pretty-print JSON',
  ].join('\n')
}

export async function runStudioDailyCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const stdin = io.stdin ?? process.stdin
  const parsed = parseArgs(argv)
  if (parsed.help) {
    stdout.write(`${usage()}\n`)
    return { code: 0, action: 'help' }
  }
  if (!parsed.action) throw Error('请指定 start、state、image、stop 或 resume')
  let inputText = ''
  if (parsed.input === '-'
    || (!parsed.json && parsed.input === undefined && !Object.keys(parsed.flags).length
      && stdin && !stdin.isTTY)) {
    inputText = await readStdin(stdin)
  }
  const payload = buildPayload(parsed, inputText)
  const loaded = await loadStudioDaily({
    root: parsed.root ?? undefined,
    depsPath: parsed.deps ?? process.env.STUDIO_DAILY_DEPS,
  })
  const deferCleanup = !parsed.wait && (parsed.action === 'start' || parsed.action === 'resume')
  try {
    let result
    if (parsed.action === 'start' || parsed.action === 'resume') {
      result = loaded.controller[parsed.action](payload)
      if (parsed.wait) {
        const timeoutMs = Number.isFinite(loaded.config.waitTimeoutMs) ? loaded.config.waitTimeoutMs : 30000
        const pollMs = Number.isFinite(loaded.config.waitPollMs) ? loaded.config.waitPollMs : 25
        result = await waitForTerminal(loaded.controller, {
          sessionId: payload.sessionId,
          taskId: result.taskId,
        }, timeoutMs, pollMs)
      }
    } else {
      result = loaded.controller[parsed.action](payload)
    }
    stdout.write(`${formatJson(result, parsed.pretty)}\n`)
    return { code: 0, action: parsed.action, result }
  } finally {
    if (!deferCleanup) {
      if (typeof loaded.cleanup === 'function') {
        try { await Promise.resolve(loaded.cleanup()) } catch {}
      }
      if (typeof loaded.studioApi?.close === 'function' && loaded.cleanup !== loaded.studioApi.close) {
        try { await Promise.resolve(loaded.studioApi.close()) } catch {}
      }
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  runStudioDailyCli().then(({ code }) => {
    process.exitCode = code
  }).catch(error => {
    process.stderr.write(`${JSON.stringify({ ok: false, error: error?.message ?? 'studio-daily 执行失败' })}\n`)
    process.exitCode = 1
  })
}
