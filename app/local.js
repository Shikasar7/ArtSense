import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import {createServer} from 'node:http'
import path from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {studio} from './studio.js'
import {handler, base} from './index.js'
import {createOpenAiVision} from './lib/openai-vision.mjs'
import {ensureDataDir} from './service.js'
import {writeJsonAtomic} from './lib/util.mjs'

const DEFAULT_PORT = 18944
const DEFAULT_ADDR = '127.0.0.1:' + DEFAULT_PORT
const legacy = 'http://127.0.0.1:18943' + base
const cli = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const PRESET_ROOT_FILES = ['model-families.json', 'author-library.json', 'p7-profiles.json']
const PRESET_MANIFEST = 'presets-manifest.json'
const openPage = () => {
  const u = 'http://' + DEFAULT_ADDR + base + 'index.html'
  return process.platform === 'win32' ? execFile('explorer.exe', [u])
    : process.platform === 'darwin' ? execFile('open', [u]) : execFile('xdg-open', [u])
}
// --open：已有服务在跑时只打开页面，不再重复启动一份实例。
if (cli && process.argv.includes('--open')) {
  const active = await fetch('http://' + DEFAULT_ADDR + base + 'catalog', {
    signal: AbortSignal.timeout(3000),
    redirect: 'error',
  }).then(r => r.json()).catch(() => null)
  if (active?.memory && active?.cards && Array.isArray(active.entries)) {
    openPage().unref()
    process.exit(0)
  }
}

function fileHash(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function readPresetManifest(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch {}
  return {}
}

/**
 * 预置文件同步策略：
 * - 新数据目录：复制缺失文件，并把每个文件的 sha256 记进 presets-manifest.json；
 * - 已有标记：只有「当前内容仍等于上次记录哈希」的预置文件才会被新版覆盖；
 *   用户改过的文件原样保留并上报 kept；
 * - 老数据目录还没有标记：先把旧文件备份到 preset-backup/<时间戳>/，再替换成新版，
 *   避免升级后仍使用 hash 已失效的旧模板。
 */
export function bootstrapPresets(dataRoot, presetsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'presets')) {
  const report = {added: [], upgraded: [], kept: [], migrated: [], backupDir: null, manifest: path.join(dataRoot, PRESET_MANIFEST)}
  try {
    if (!fs.existsSync(presetsDir) || !fs.statSync(presetsDir).isDirectory()) return report
    fs.mkdirSync(dataRoot, {recursive: true})
    const manifestPath = path.join(dataRoot, PRESET_MANIFEST)
    const previous = readPresetManifest(manifestPath)
    const recorded = previous.files && typeof previous.files === 'object' && !Array.isArray(previous.files) ? previous.files : {}
    const sources = []
    for (const name of PRESET_ROOT_FILES) {
      const src = path.join(presetsDir, name)
      if (fs.existsSync(src) && fs.statSync(src).isFile()) sources.push({rel: name, src})
    }
    const wfSrc = path.join(presetsDir, 'workflows')
    if (fs.existsSync(wfSrc) && fs.statSync(wfSrc).isDirectory()) {
      for (const name of fs.readdirSync(wfSrc).sort()) {
        const src = path.join(wfSrc, name)
        if (fs.statSync(src).isFile()) sources.push({rel: 'workflows/' + name, src})
      }
    }
    const nextFiles = {}
    for (const {rel, src} of sources) {
      const dst = path.join(dataRoot, rel)
      const sourceHash = fileHash(src)
      let currentHash = null
      try {
        if (fs.lstatSync(dst).isFile()) currentHash = fileHash(dst)
      } catch { currentHash = null }
      if (currentHash === null) {
        fs.mkdirSync(path.dirname(dst), {recursive: true})
        fs.copyFileSync(src, dst)
        nextFiles[rel] = sourceHash
        report.added.push(rel)
        continue
      }
      const last = typeof recorded[rel] === 'string' ? recorded[rel] : ''
      if (last) {
        if (currentHash === last) {
          if (sourceHash !== currentHash) {
            fs.copyFileSync(src, dst)
            report.upgraded.push(rel)
          }
          nextFiles[rel] = sourceHash
        } else {
          // 用户改过：保留用户内容，并继续记录「用户改动前的预置基准」last。
          // 绝不能把基准更新成用户当前内容的哈希：否则下一次启动会认为文件
          // 未改动（currentHash === last）而用新版直接覆盖，造成用户修改丢失。
          nextFiles[rel] = last
          report.kept.push(rel)
        }
        continue
      }
      if (currentHash === sourceHash) {
        nextFiles[rel] = sourceHash
        continue
      }
      // 旧数据目录（无标记）：先备份，再升级模板。
      if (!report.backupDir) {
        report.backupDir = path.join(dataRoot, 'preset-backup', new Date().toISOString().replace(/[:.]/g, '-'))
        fs.mkdirSync(report.backupDir, {recursive: true})
      }
      const backup = path.join(report.backupDir, rel)
      fs.mkdirSync(path.dirname(backup), {recursive: true})
      fs.copyFileSync(dst, backup)
      fs.copyFileSync(src, dst)
      nextFiles[rel] = sourceHash
      report.migrated.push(rel)
    }
    // 源里已不再提供的旧预置：只有未被改动过才继续记录，且不删除磁盘文件。
    // 与上面的 kept 分支同一规则：基准只保留「预置源发布过的哈希」，
    // 绝不写入用户改动后的哈希，否则源日后重新提供该文件时会把用户修改覆盖掉。
    for (const [rel, lastHash] of Object.entries(recorded)) {
      if (nextFiles[rel]) continue
      const dst = path.join(dataRoot, rel)
      let currentHash = null
      try {
        if (fs.lstatSync(dst).isFile()) currentHash = fileHash(dst)
      } catch {}
      if (currentHash === null) continue
      nextFiles[rel] = lastHash
    }
    writeJsonAtomic(manifestPath, {version: 1, updatedAt: new Date().toISOString(), files: nextFiles})
  } catch {}
  return report
}

const loopbackHost = value => {
  const host = String(value || '').replace(/^\[|\]$/g, '').toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

/**
 * 同站校验：Host 必须是 127.0.0.1:<port> 或 localhost:<port>（两者等价），
 * Origin 缺省（同源 GET）或为同端口的 http://127.0.0.1 / http://localhost。
 * 这样 307 跳到 127.0.0.1 后，浏览器仍带的 localhost Origin 不会被 403。
 */
export function isAllowedRequest(req, port = DEFAULT_PORT) {
  const host = String(req?.headers?.host || '').trim().toLowerCase()
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : ''
  if (!origin) return true
  try {
    const url = new URL(origin)
    if (url.protocol !== 'http:') return false
    const originPort = url.port ? Number(url.port) : 80
    return loopbackHost(url.hostname) && originPort === Number(port)
  } catch {
    return false
  }
}

// Host 守卫：只有 127.0.0.1:18944 直接放行；localhost（含 :18944）统一 307 到
// 127.0.0.1，避免用户手输 localhost 时落到 403 空白页；其余 Host 一律拒绝，
// 防止 DNS Rebinding 把恶意域名解析到本机端口。307 保留 POST 的方法与请求体。
export function hostGuard(req, port = DEFAULT_PORT) {
  const raw = req && req.headers && typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : ''
  if (!raw) return {action: 'deny'}
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(raw)
  if (!match) return {action: 'deny'}
  const hostname = match[1], rawPort = match[2]
  if (rawPort !== undefined && Number(rawPort) !== port) return {action: 'deny'}
  if (hostname === '127.0.0.1') return rawPort === undefined ? {action: 'redirect', location: 'http://127.0.0.1:' + port + pathOf(req, port)} : {action: 'allow'}
  if (hostname === 'localhost') return {action: 'redirect', location: 'http://127.0.0.1:' + port + pathOf(req, port)}
  return {action: 'deny'}
}
function pathOf(req, port) {
  const url = typeof req?.url === 'string' ? req.url : ''
  if (!url) return base
  if (url.startsWith('/')) return url
  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url)
      return parsed.pathname + parsed.search
    } catch { return base }
  }
  return base
}
async function oldCatalog() {
  const r = await fetch(legacy + 'catalog', {signal: AbortSignal.timeout(4000), redirect: 'error'})
  const c = await r.json()
  if (!Array.isArray(c.entries) || !Array.isArray(c.sources)) throw Error('原服务响应异常')
  return c
}
export async function startServer({dshVision, port = DEFAULT_PORT, quiet = false} = {}) {
  const requested = Number(port)
  const listenPort = Number.isInteger(requested) && requested >= 0 && requested <= 65535 ? requested : DEFAULT_PORT
  // 旧 18943 服务互斥检查只针对默认安装端口；测试用的临时端口不参与。
  if (listenPort === DEFAULT_PORT) {
    try {
      await oldCatalog()
      throw Error('检测到旧版 18943 服务，请保存工作并退出旧服务后再启动 Studio 1.1，防止分开记账')
    } catch (e) { if (e.cause?.code !== 'ECONNREFUSED') throw e }
  }
  let serve
  const server = createServer(async (req, res) => {
    const activePort = server.address()?.port ?? listenPort
    const guard = hostGuard(req, activePort)
    if (guard.action === 'redirect') { res.writeHead(307, {location: guard.location}); res.end(); return }
    if (guard.action !== 'allow' || !isAllowedRequest(req, activePort)) { res.writeHead(403); res.end(); return }
    if (req.url === '/') { res.writeHead(307, {location: base + 'index.html'}); res.end(); return }
    if (typeof serve !== 'function') { res.writeHead(503); res.end(); return }
    return serve(req, res)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(listenPort, '127.0.0.1', resolve)
  })
  const actualPort = server.address().port
  const allowed = req => isAllowedRequest(req, actualPort)
  try {
    // ARTSENSE_DATA_DIR 优先，独立版与 MCP 共用同一份数据目录；未配置时保持 app/local-data。
    const dataRoot = ensureDataDir()
    const presetReport = bootstrapPresets(dataRoot)
    if (!quiet) {
      if (presetReport.migrated.length) console.log(`已升级 ${presetReport.migrated.length} 个旧预置文件（原文件备份在 ${presetReport.backupDir}）`)
      if (presetReport.kept.length) console.log(`保留了 ${presetReport.kept.length} 个用户改过的预置文件：${presetReport.kept.join('、')}`)
    }
    const effectiveVision = dshVision || createOpenAiVision({root: dataRoot})
    const app = studio({root: dataRoot, dshVision: effectiveVision})
    // 参考图等按工作室数据根目录读写，不再写死 app/local-data。
    app.root = dataRoot
    server.once('close', () => app.close())
    serve = handler(app, allowed)
  } catch (e) { server.close(); throw e }
  if (!quiet) console.log('ArtSense (知画) http://127.0.0.1:' + actualPort, 'standalone')
  return server
}
if (cli) {
  await startServer()
  if (process.argv.includes('--open')) openPage()
}
