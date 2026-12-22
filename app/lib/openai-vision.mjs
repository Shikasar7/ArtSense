import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const CONFIG_FILE = 'studio-openai-api.json'
const ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/webp'])

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeBaseUrl(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('API 地址格式无效，请以 http:// 或 https:// 开头')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('API 地址仅支持 http:// 或 https://')
  }
  return trimmed
}

function normalizeModelName(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed.length > 160 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error('默认模型标识无效')
  }
  return trimmed
}

function keyHint(key) {
  if (typeof key !== 'string' || !key) return ''
  if (key.length <= 4) return '****'
  return `...${key.slice(-4)}`
}

export function readOpenAiConfig(root) {
  const file = path.join(root, CONFIG_FILE)
  let stored = {}
  try {
    if (fs.existsSync(file) && fs.lstatSync(file).isFile()) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (isRecord(parsed)) stored = parsed
    }
  } catch {}
  const baseUrl = typeof stored.baseUrl === 'string' && stored.baseUrl.trim()
    ? stored.baseUrl.trim().replace(/\/+$/, '')
    : (process.env.STUDIO_LLM_BASE_URL || '').trim().replace(/\/+$/, '')
  const apiKey = typeof stored.apiKey === 'string' && stored.apiKey.trim()
    ? stored.apiKey.trim()
    : (process.env.STUDIO_LLM_API_KEY || '').trim()
  const defaultModel = typeof stored.defaultModel === 'string' && stored.defaultModel.trim()
    ? stored.defaultModel.trim()
    : (process.env.STUDIO_LLM_MODEL || '').trim()
  return { baseUrl, apiKey, defaultModel }
}

export function publicOpenAiConfig(root) {
  const cfg = readOpenAiConfig(root)
  return {
    baseUrl: cfg.baseUrl,
    hasKey: Boolean(cfg.apiKey),
    keyHint: keyHint(cfg.apiKey),
    defaultModel: cfg.defaultModel,
  }
}

export function saveOpenAiConfig(root, input) {
  if (!isRecord(input)) throw new Error('独立 API 配置无效')
  const prev = readOpenAiConfig(root)
  const baseUrl = input.baseUrl === undefined ? prev.baseUrl : normalizeBaseUrl(input.baseUrl)
  const defaultModel = input.defaultModel === undefined ? prev.defaultModel : normalizeModelName(input.defaultModel)
  let apiKey = prev.apiKey
  if (typeof input.apiKey === 'string') {
    const cleaned = input.apiKey.trim()
    if (cleaned) apiKey = cleaned
    else if (input.clearKey === true) apiKey = ''
  }
  fs.mkdirSync(root, { recursive: true })
  const file = path.join(root, CONFIG_FILE)
  const tmp = `${file}.${randomUUID()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ baseUrl, apiKey, defaultModel }, null, 2), { flag: 'wx', mode: 0o600 })
  fs.renameSync(tmp, file)
  return publicOpenAiConfig(root)
}

function buildEndpoint(baseUrl) {
  if (/\/chat\/completions$/i.test(baseUrl)) return baseUrl
  return `${baseUrl}/chat/completions`
}

function extractTextFromResponse(data) {
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null
  const content = choice?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}

export function createOpenAiVision({ root, route = null } = {}) {
  const resolvedRoot = path.resolve(root || path.join(process.cwd(), 'local-data'))
  const boundRoute = isRecord(route) ? { ...route } : null

  function inspect() {
    const cfg = readOpenAiConfig(resolvedRoot)
    const provider = boundRoute?.provider || 'openai-compatible'
    const model = cfg.defaultModel || boundRoute?.model || ''
    if (!cfg.baseUrl) {
      return {
        ready: false,
        standalone: true,
        provider,
        model,
        reasoningEffort: boundRoute?.reasoningEffort || 'low',
        reason: '未配置独立 API 地址，请在「设置 → AI 角色与服务」中填写 Base URL 与 API Key',
      }
    }
    return {
      ready: true,
      standalone: true,
      provider,
      model,
      reasoningEffort: boundRoute?.reasoningEffort || 'low',
    }
  }

  async function callChat({ model, prompt, images = [], signal }) {
    const cfg = readOpenAiConfig(resolvedRoot)
    if (!cfg.baseUrl) {
      throw new Error('未配置独立 API 地址，请先在设置页保存 Base URL 与 API Key')
    }
    const targetModel = (cfg.defaultModel || model || '').trim()
    if (!targetModel) {
      throw new Error('未指定模型名称，请在设置页填写模型标识')
    }
    const endpoint = buildEndpoint(cfg.baseUrl)
    const content = [{ type: 'text', text: prompt }]
    for (const img of images) {
      const bytes = img?.bytes instanceof Uint8Array ? Buffer.from(img.bytes) : null
      const mime = img?.mime || 'image/png'
      if (!bytes || !bytes.length || bytes.length > 20 * 1024 * 1024 || !ALLOWED_MIME.has(mime)) {
        throw new Error('传入的图片数据无效')
      }
      content.push({
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${bytes.toString('base64')}` },
      })
    }
    const headers = { 'content-type': 'application/json' }
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`
    const effectiveSignal = signal || AbortSignal.timeout(120_000)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: effectiveSignal,
      body: JSON.stringify({
        model: targetModel,
        messages: [{ role: 'user', content: images.length ? content : prompt }],
      }),
    })
    const rawText = await res.text()
    let data
    try {
      data = JSON.parse(rawText)
    } catch {
      data = null
    }
    if (!res.ok) {
      const errMsg = data?.error?.message || data?.message || rawText.slice(0, 200) || `HTTP ${res.status}`
      throw new Error(`独立 API 请求失败 (${res.status})：${errMsg}`)
    }
    const text = extractTextFromResponse(data)
    if (!text.trim() || text.length > 96_000) {
      throw new Error('独立 API 未返回有效文本响应')
    }
    return text
  }

  async function evaluate(input) {
    if (!isRecord(input)) throw new TypeError('evaluate 参数必须是对象')
    const { png, prompt, signal } = input
    if (!(png instanceof Uint8Array) || png.byteLength === 0) {
      throw new TypeError('png 必须是非空 PNG 字节')
    }
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new TypeError('prompt 必须是非空字符串')
    }
    signal?.throwIfAborted?.()
    return await callChat({
      model: boundRoute?.model || '',
      prompt,
      images: [{ bytes: png, mime: 'image/png' }],
      signal,
    })
  }

  async function assist({ route: reqRoute, prompt, images = [] } = {}) {
    const model = (isRecord(reqRoute) && typeof reqRoute.model === 'string' && reqRoute.model.trim())
      ? reqRoute.model.trim()
      : (boundRoute?.model || '')
    return await callChat({ model, prompt, images })
  }

  return {
    isStandalone: true,
    inspect,
    evaluate,
    assist,
    withRoute: nextRoute => createOpenAiVision({ root: resolvedRoot, route: nextRoute }),
    readConfig: () => publicOpenAiConfig(resolvedRoot),
    saveConfig: input => saveOpenAiConfig(resolvedRoot, input),
  }
}
