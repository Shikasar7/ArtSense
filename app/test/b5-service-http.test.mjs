import test, {after, before} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {bootstrapPresets, startServer} from '../local.js'
import {base, handler} from '../index.js'
import {createOnboardingTools, resolveStartCommand, startCommandNeedsVerbatimArgs} from '../service.js'
import {
  TOOLS,
  applyRatioDefaults,
  handleToolCall,
  normalizeRatioKey,
  ratioToSize,
  summarizePlan,
} from '../../server/mcp-server.mjs'
import {studio} from '../studio.js'
import {applyVariables} from '../engine/workflow.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(APP_ROOT, '..')
const readText = file => fs.readFileSync(file, 'utf8')
const repoFile = (...parts) => path.join(REPO_ROOT, ...parts)
const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b5-'))
const hash = value => createHash('sha256').update(String(value)).digest('hex')

function request({port, method = 'GET', target = '/', headers = {}, body = null}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path: target, headers}, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

let server = null
let port = 0
let dataRoot = ''
let previousDataDir = ''

before(async () => {
  previousDataDir = process.env.ARTSENSE_DATA_DIR ?? ''
  dataRoot = tempRoot()
  process.env.ARTSENSE_DATA_DIR = dataRoot
  // 绝不复用被其他安装占用的 18944：测试固定用临时端口。
  server = await startServer({port: 0, quiet: true})
  port = server.address().port
})

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve))
  if (previousDataDir) process.env.ARTSENSE_DATA_DIR = previousDataDir
  else delete process.env.ARTSENSE_DATA_DIR
  if (dataRoot) fs.rmSync(dataRoot, {recursive: true, force: true})
})

test('本地 HTTP：localhost 与根路径跳转都用 307，GET 页面可正常打开', async () => {
  const toLoopback = await request({port, target: '/', headers: {host: `localhost:${port}`}})
  assert.equal(toLoopback.status, 307)
  assert.equal(toLoopback.headers.location, `http://127.0.0.1:${port}/`)

  const rootRedirect = await request({port, target: '/', headers: {host: `127.0.0.1:${port}`}})
  assert.equal(rootRedirect.status, 307)
  assert.equal(rootRedirect.headers.location, base + 'index.html')

  const page = await request({port, target: base + 'index.html', headers: {host: `127.0.0.1:${port}`}})
  assert.equal(page.status, 200)
  assert.match(page.headers['content-type'], /text\/html/)

  // 真实服务启动路径也把参考图目录挂在 ARTSENSE_DATA_DIR 下（空索引 = []）。
  const references = await request({port, target: base + 'references', headers: {host: `127.0.0.1:${port}`}})
  assert.equal(references.status, 200)
  assert.deepEqual(JSON.parse(references.body), [])
})

test('本地 HTTP：307 跟随 POST 保留方法与请求体，localhost Origin 不被 403', async () => {
  const postBody = JSON.stringify({action: 'remove', id: 'not-a-card'})
  const headers = {
    host: `localhost:${port}`,
    origin: `http://localhost:${port}`,
    'content-type': 'application/json',
    'x-studio': '1',
  }
  const redirect = await request({port, method: 'POST', target: base + 'cards', headers, body: postBody})
  assert.equal(redirect.status, 307)
  assert.equal(redirect.headers.location, `http://127.0.0.1:${port}${base}cards`)

  // 跟随跳转：Host 变成 127.0.0.1，浏览器仍带 localhost 的 Origin。
  const followed = await request({
    port,
    method: 'POST',
    target: base + 'cards',
    headers: {...headers, host: `127.0.0.1:${port}`},
    body: postBody,
  })
  assert.equal(followed.status, 400, followed.body)
  assert.deepEqual(JSON.parse(followed.body), {error: '找不到角色卡'})

  // 反向：Host localhost 直接访问时 Origin 为 127.0.0.1 也放行。
  const reverse = await request({
    port,
    method: 'POST',
    target: base + 'cards',
    headers: {...headers, origin: `http://127.0.0.1:${port}`},
    body: postBody,
  })
  // Host localhost 先 307；跟随后的 127.0.0.1 请求由同一规则放行。
  assert.equal(reverse.status, 307)
})

test('本地 HTTP：外部 Host / Origin 与错误端口一律拒绝', async () => {
  const foreignHost = await request({port, target: base + 'health', headers: {host: 'evil.example.com'}})
  assert.equal(foreignHost.status, 403)
  const wrongPort = await request({port, target: base + 'health', headers: {host: `127.0.0.1:${port + 1}`}})
  assert.equal(wrongPort.status, 403)
  const foreignOrigin = await request({
    port,
    target: base + 'health',
    headers: {host: `127.0.0.1:${port}`, origin: 'http://evil.example.com'},
  })
  assert.equal(foreignOrigin.status, 403)
  const wrongOriginPort = await request({
    port,
    target: base + 'health',
    headers: {host: `127.0.0.1:${port}`, origin: `http://localhost:${port + 1}`},
  })
  assert.equal(wrongOriginPort.status, 403)
  const sameSite = await request({
    port,
    target: base + 'health',
    headers: {host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`},
  })
  assert.equal(sameSite.status, 200)
})

test('dataDirInfo 只认可真实可写目录，文件占位与缺失目录都是 false', () => {
  const writable = tempRoot()
  const writableTools = createOnboardingTools({root: writable})
  assert.equal(writableTools.dataDir().ok, true)

  const fileRoot = path.join(tempRoot(), 'not-a-dir')
  fs.writeFileSync(fileRoot, 'x')
  const fileTools = createOnboardingTools({root: fileRoot})
  assert.equal(fileTools.dataDir().ok, false)

  const missingTools = createOnboardingTools({root: path.join(tempRoot(), 'missing')})
  assert.equal(missingTools.dataDir().ok, false)

  if (process.platform !== 'win32') {
    const readOnly = tempRoot()
    fs.chmodSync(readOnly, 0o555)
    try {
      assert.equal(createOnboardingTools({root: readOnly}).dataDir().ok, false)
    } finally {
      fs.chmodSync(readOnly, 0o755)
    }
  }
})

test('目录移除按 dir 身份执行：index 与配置不一致时拒绝，且不删磁盘文件', () => {
  const root = tempRoot()
  const dirA = path.join(root, 'models-a')
  const dirB = path.join(root, 'models-b')
  fs.mkdirSync(dirA, {recursive: true})
  fs.mkdirSync(dirB, {recursive: true})
  fs.writeFileSync(path.join(dirA, 'keep-a.txt'), 'a')
  fs.writeFileSync(path.join(dirB, 'keep-b.txt'), 'b')
  const tools = createOnboardingTools({root})
  tools.add({kind: 'model-base', dir: dirA})
  tools.add({kind: 'model-base', dir: dirB})

  // 旧下标指向 A，但 dir 是 B：说明配置已变化，必须拒绝而不是误删 A。
  assert.throws(() => tools.remove({kind: 'model-base', index: 0, dir: dirB}), /配置已变化，请刷新/)
  assert.throws(() => tools.remove({kind: 'model-base', index: 1, dir: dirA}), /配置已变化，请刷新/)
  assert.deepEqual(JSON.parse(readText(path.join(root, 'model-roots.json'))).base, [dirA, dirB])

  const removed = tools.remove({kind: 'model-base', dir: dirB})
  assert.equal(removed.model.base.length, 1)
  assert.equal(removed.model.base[0].name, path.basename(dirA))
  // 目录行必须带稳定身份 dir，前端 dir-remove 才能按身份而不是旧下标删除。
  assert.equal(removed.model.base[0].dir, path.resolve(dirA))
  assert.deepEqual(JSON.parse(readText(path.join(root, 'model-roots.json'))).base, [dirA])
  assert.equal(fs.existsSync(path.join(dirA, 'keep-a.txt')), true)
  assert.equal(fs.existsSync(path.join(dirB, 'keep-b.txt')), true)

  // 没有 dir 时仍兼容 index。
  const byIndex = tools.remove({kind: 'model-base', index: 0})
  assert.equal(byIndex.model.base.length, 0)
  assert.deepEqual(JSON.parse(readText(path.join(root, 'model-roots.json'))).base, [])
})

test('自检：预设工作流没有可核对节点类时 nodes 项不能判 ok', async () => {
  const tools = createOnboardingTools({
    root: tempRoot(),
    service: {status: async () => ({online: true, baseUrl: 'http://127.0.0.1:8188'})},
    workflowClasses: () => ({count: 0, classes: []}),
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({KSampler: {}}), {
    status: 200,
    headers: {'content-type': 'application/json'},
  })
  try {
    const result = await tools.check()
    const nodes = result.items.find(item => item.key === 'nodes')
    assert.equal(nodes.ok, false)
    assert.equal(nodes.status, 'warn')
    assert.match(nodes.summary, /未检测到节点类型/)
    assert.ok(nodes.fix && typeof nodes.fix.hint === 'string')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('model-roots 里的相对路径按数据目录解析，而不是进程 cwd', () => {
  const root = tempRoot()
  fs.mkdirSync(path.join(root, 'models', 'base'), {recursive: true})
  fs.mkdirSync(path.join(root, 'models', 'lora'), {recursive: true})
  fs.writeFileSync(path.join(root, 'model-roots.json'), JSON.stringify({
    base: ['models/base'],
    lora: ['./models/lora'],
  }))
  const tools = createOnboardingTools({root})
  const listed = tools.directories()
  assert.equal(listed.model.base[0].name, 'base')
  assert.equal(listed.model.base[0].ok, true)
  assert.equal(listed.model.lora[0].ok, true)

  // 用解析后的绝对路径做身份匹配：若相对路径没按 root 解析，这里会找不到。
  const removed = tools.remove({kind: 'model-base', dir: path.join(root, 'models', 'base')})
  assert.equal(removed.model.base.length, 0)
  assert.deepEqual(JSON.parse(readText(path.join(root, 'model-roots.json'))).lora, [path.join(root, 'models', 'lora')])
})

test('ratio 整串解析：-16:9 与 1e3:2 不再被截断成合法比例', () => {
  assert.equal(normalizeRatioKey('-16:9'), null)
  assert.equal(normalizeRatioKey('1e3:2'), null)
  assert.equal(normalizeRatioKey('16:9 extra'), null)
  assert.equal(normalizeRatioKey('0:9'), null)
  assert.equal(normalizeRatioKey(' auto '), null)
  assert.equal(normalizeRatioKey(' 16:9 '), '16:9')
  assert.equal(normalizeRatioKey('16：9'), '16:9')
  assert.equal(normalizeRatioKey('3/4'), '3:4')
  assert.deepEqual(ratioToSize('-16:9'), null)
  assert.deepEqual(ratioToSize('1e3:2'), null)
  assert.deepEqual(ratioToSize('16:9'), {ratio: '16:9', width: 1344, height: 768})
})

test('applyRatioDefaults 只在宽高都不是有效正数时补全，0 不阻止补全', () => {
  const filled = {prompt: 'x', ratio: '2:3', width: 832, height: 1248}
  assert.deepEqual(applyRatioDefaults({prompt: 'x', ratio: '2:3'}), filled)
  assert.deepEqual(applyRatioDefaults({prompt: 'x', ratio: '2:3', width: 0}), filled)
  assert.deepEqual(applyRatioDefaults({prompt: 'x', ratio: '2:3', height: 0}), filled)
  assert.deepEqual(applyRatioDefaults({prompt: 'x', ratio: '2:3', width: 0, height: 0}), filled)
  // 任一显式有效尺寸都会阻止 ratio 覆盖。
  assert.deepEqual(
    applyRatioDefaults({prompt: 'x', ratio: '2:3', width: 1024}),
    {prompt: 'x', ratio: '2:3', width: 1024},
  )
  // 无法识别的 ratio 不改写任何东西。
  assert.deepEqual(applyRatioDefaults({prompt: 'x', ratio: 'nope'}), {prompt: 'x', ratio: 'nope'})
})

test('applyRatioDefaults 保留有效的单边尺寸，只把 0 当缺失补另一边', () => {
  // 复核报告实测的边角：{width:1024,height:0} 以前两边都不补。
  // 规则：height:0 不是有效高度，按比例补出高度；width:1024 必须原样保留。
  const keepWidth = applyRatioDefaults({prompt: 'x', ratio: '16:9', width: 1024, height: 0})
  assert.equal(keepWidth.width, 1024)
  assert.equal(keepWidth.height, 576)

  // 反方向对称。
  const keepHeight = applyRatioDefaults({prompt: 'x', ratio: '16:9', width: 0, height: 768})
  assert.equal(keepHeight.height, 768)
  assert.equal(keepHeight.width, 1368)

  // 两边都有效：完全不覆盖。
  assert.deepEqual(
    applyRatioDefaults({prompt: 'x', ratio: '16:9', width: 1024, height: 1024}),
    {prompt: 'x', ratio: '16:9', width: 1024, height: 1024},
  )
})

test('resolveStartCommand：.bat/.cmd 用 ComSpec 包装，缺 --port 时补 COMFYUI_URL 端口', async () => {
  const baseUrl = 'http://127.0.0.1:8199'
  const env = {
    COMFYUI_START_CMD: '"D:\\ComfyUI\\run.bat"',
    COMFYUI_URL: baseUrl,
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    COMFYUI_ROOT: '',
  }
  const argv = resolveStartCommand(env, baseUrl)
  const joined = argv.join(' ')
  assert.match(joined, /--port 8199/)
  if (process.platform === 'win32') {
    assert.equal(argv[0], 'C:\\Windows\\System32\\cmd.exe')
    assert.deepEqual(argv.slice(1, 4), ['/d', '/s', '/c'])
    assert.match(argv[4], /run\.bat/)
    assert.match(argv[4], /--port 8199/)
  }

  // 已有 --port：原样保留，不追加第二个。
  const kept = resolveStartCommand({
    ...env,
    COMFYUI_START_CMD: '"C:\\Program Files\\ComfyUI\\run.cmd" --port 9000',
  }, baseUrl)
  const keptJoined = kept.join(' ')
  assert.equal((keptJoined.match(/--port/g) || []).length, 1)
  assert.match(keptJoined, /--port 9000/)
  assert.doesNotMatch(keptJoined, /--port 8199/)
  if (process.platform === 'win32') {
    assert.equal(kept[0], 'C:\\Windows\\System32\\cmd.exe')
    assert.deepEqual(kept.slice(1, 4), ['/d', '/s', '/c'])
    assert.ok(kept[4].includes('"C:\\Program Files\\ComfyUI\\run.cmd" --port 9000'), kept[4])
  }

  // 非 .bat/.cmd 不包 ComSpec，但仍会补端口。
  const python = resolveStartCommand({...env, COMFYUI_START_CMD: 'python -s main.py'}, baseUrl)
  assert.deepEqual(python, ['python', '-s', 'main.py', '--port', '8199'])

  // 内置默认命令使用 COMFYUI_ROOT 下的 python/main.py。
  const bundled = resolveStartCommand({COMFYUI_ROOT: 'D:\\ComfyUI', COMFYUI_START_CMD: ''}, baseUrl)
  assert.deepEqual(bundled, [
    path.join('D:\\ComfyUI', 'python', 'python.exe'),
    '-s',
    path.join('D:\\ComfyUI', 'ComfyUI', 'main.py'),
    '--windows-standalone-build',
    '--disable-auto-launch',
    '--port',
    '8199',
  ])

  // 真实 spawn 一次 .bat：直接 spawn .bat 在 Windows 会 EINVAL，包装后应正常退出 0。
  // 关键：bat 必须把收到的 %~1 回写出来，否则「参数被静默改写」测不出来
  //（旧测试只写 exit /b 0，所以 quoteCmdArg 把 a&b 变成 a 也照样通过）。
  if (process.platform === 'win32') {
    const dir = tempRoot()
    const bat = path.join(dir, 'comfy ui', 'comfy-start.bat')
    const received = path.join(dir, 'received.txt')
    fs.mkdirSync(path.dirname(bat), {recursive: true})
    // 用带引号的 SET + `set /p` 打印：避免 echo %~1 对元字符做二次解析。
    fs.writeFileSync(bat, [
      '@echo off',
      'set "A=%~1"',
      `> "${received}" <nul set /p "=A[%A%]"`,
      'exit /b 0',
      '',
    ].join('\r\n'))
    try {
      // 值本身含 & 与空格：这正是旧实现会截断成 "a" 的输入。
      const tricky = 'a&b c'
      const spawnArgv = resolveStartCommand({
        COMFYUI_START_CMD: `"${bat}" "${tricky}"`,
        COMFYUI_URL: baseUrl,
        ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
        COMFYUI_ROOT: '',
      }, baseUrl)
      assert.equal(startCommandNeedsVerbatimArgs(spawnArgv), true)
      const code = await new Promise((resolve, reject) => {
        const child = spawn(spawnArgv[0], spawnArgv.slice(1), {
          windowsHide: true,
          stdio: 'ignore',
          windowsVerbatimArguments: startCommandNeedsVerbatimArgs(spawnArgv),
        })
        child.once('error', reject)
        child.once('exit', resolve)
      })
      assert.equal(code, 0)
      // %~1 必须逐字符回环，且 --port 必须被自动补在第二个参数。
      assert.equal(fs.readFileSync(received, 'utf8'), `A[${tricky}]`)
    } finally {
      fs.rmSync(dir, {recursive: true, force: true})
    }
  }
})

function presetModels() {
  const models = []
  for (const [file, family] of [
    ['studio23-krea2', 'krea2'],
    ['studio23-moss', 'moss'],
    ['studio23-qwen', 'qwen'],
    ['studio23-fibo2', 'fibo2'],
  ]) {
    const parsed = JSON.parse(readText(repoFile('presets', 'workflows', `${file}.json`)))
    const graph = parsed.workflow ?? parsed
    const seen = new Set()
    for (const node of Object.values(graph)) {
      if (!node?.inputs) continue
      for (const key of ['unet_name', 'clip_name', 'vae_name', 'lora_name']) {
        const name = node.inputs[key]
        if (typeof name !== 'string' || !name || seen.has(name)) continue
        seen.add(name)
        models.push({id: hash(name), name, kind: key === 'lora_name' ? 'lora' : 'base', family, available: true})
      }
    }
  }
  return models
}

function presetStudio() {
  const root = tempRoot()
  fs.mkdirSync(path.join(root, 'workflows'), {recursive: true})
  for (const file of fs.readdirSync(repoFile('presets', 'workflows'))) {
    const source = repoFile('presets', 'workflows', file)
    if (fs.statSync(source).isFile()) fs.copyFileSync(source, path.join(root, 'workflows', file))
  }
  const models = presetModels()
  const service = {
    list: () => models,
    scan: async () => ({models, warnings: []}),
    choose({graph, selection}) {
      return {graph, selection, changes: [], reasons: []}
    },
    close() {},
  }
  const app = studio({root, models: service, client: null, gallery: false, service: null})
  return {app, root}
}

test('summarizePlan 使用真实 prepare 的 workflow 键并保留规划字段', () => {
  const {app, root} = presetStudio()
  try {
    const plan = app.prepare({prompt: '一只猫在窗台上，电影感', project: 'studio', count: 1})
    assert.equal(typeof plan.workflow, 'string')
    assert.ok(plan.workflow)
    const summary = summarizePlan(plan)
    assert.equal(summary.workflow, plan.workflow)
    assert.equal(summary.planId, plan.planId)
    assert.equal(summary.family, plan.family)
    assert.equal(summary.steps, plan.steps)
    assert.equal(summary.accelerated, plan.accelerated)
    assert.equal(summary.planSignature, plan.planSignature)
    assert.equal(summary.id, undefined)
    assert.equal(summary.args, undefined)
    assert.equal(summary.slots, undefined)
    assert.equal(summary.decisionTrace, undefined)
    assert.equal(summary.planTrimmed, true)

    // 负面提示词必须用真实 prepare 的结果来验：旧断言手造了 prepare 根本不会
    // 返回的 args.negative，恰好掩盖了负面词在规划→提交链整体丢失的 bug。
    const negative = 'lowres, blurry, NEG-CHECK'
    const withNegative = app.prepare({
      prompt: '一只猫在窗台上，电影感', negative, project: 'studio', count: 1,
    })
    assert.equal(withNegative.negative, negative, 'prepare 必须在顶层返回规范化后的负面提示词')
    const negativeSummary = summarizePlan(withNegative)
    assert.equal(negativeSummary.negative, negative, '摘要的 negative 必须来自计划顶层真实字段')
    assert.equal(negativeSummary.workflow, withNegative.workflow)
    // 同一 planId 复核出的实际提交图（模板 + applyVariables 写入的 args）必须
    // 真的把负面词写进负面 CLIPTextEncode —— 提交入口用的就是这两个对象。
    const reviewed = app.preflight({planId: withNegative.planId, project: 'studio'})
    const submitted = applyVariables(reviewed.workflow, reviewed.slots, reviewed.args).workflow
    const encoded = Object.values(submitted)
      .filter(node => /CLIPTextEncode/.test(node?.class_type ?? ''))
      .map(node => node.inputs.text)
    assert.ok(encoded.includes(negative), `提交图的负面编码器必须包含 ${negative}：${JSON.stringify(encoded)}`)
    // 空负面词也要有稳定计划，不能崩。
    const emptyNegative = app.prepare({prompt: '一只猫在窗台上，电影感', project: 'studio', count: 1})
    assert.equal(emptyNegative.negative, '')
    assert.equal(summarizePlan(emptyNegative).negative, '')
  } finally {
    app.close()
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('参考图接口从 studio 数据根目录读取（与 ARTSENSE_DATA_DIR 同根）', async () => {
  const root = tempRoot()
  const references = path.join(root, 'references')
  fs.mkdirSync(references, {recursive: true})
  const id = 'a'.repeat(64) + '.png'
  const bytes = Buffer.from('fake-png-bytes')
  fs.writeFileSync(path.join(references, 'index.json'), JSON.stringify([{id, name: '样例'}]))
  fs.writeFileSync(path.join(references, id), bytes)
  const serve = handler({root}, () => true)
  const local = http.createServer((req, res) => serve(req, res))
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve))
  const localPort = local.address().port
  try {
    const list = await request({port: localPort, target: base + 'references', headers: {host: `127.0.0.1:${localPort}`}})
    assert.equal(list.status, 200)
    assert.deepEqual(JSON.parse(list.body), [{id, name: '样例'}])

    const image = await request({
      port: localPort,
      target: base + 'reference?id=' + id,
      headers: {host: `127.0.0.1:${localPort}`},
    })
    assert.equal(image.status, 200)
    assert.equal(image.headers['content-type'], 'image/png')
    assert.equal(image.body, bytes.toString('utf8'))
  } finally {
    await new Promise(resolve => local.close(resolve))
    fs.rmSync(root, {recursive: true, force: true})
  }
})

test('预置工作流升级：记录哈希、只替换未改动文件、旧数据目录先备份', () => {
  const work = tempRoot()
  const presets = path.join(work, 'presets')
  const presetWorkflows = path.join(presets, 'workflows')
  fs.mkdirSync(presetWorkflows, {recursive: true})
  fs.writeFileSync(path.join(presets, 'model-families.json'), 'families-v1')
  fs.writeFileSync(path.join(presetWorkflows, 'studio23-krea2.json'), 'workflow-v1')
  const data = path.join(work, 'data')

  const first = bootstrapPresets(data, presets)
  assert.deepEqual(first.added.sort(), ['model-families.json', 'workflows/studio23-krea2.json'])
  const manifest = JSON.parse(readText(path.join(data, 'presets-manifest.json')))
  assert.equal(manifest.files['workflows/studio23-krea2.json'], hash('workflow-v1'))
  assert.equal(readText(path.join(data, 'model-families.json')), 'families-v1')

  // 内容没改过 → 升级覆盖。
  fs.writeFileSync(path.join(presetWorkflows, 'studio23-krea2.json'), 'workflow-v2')
  const second = bootstrapPresets(data, presets)
  assert.deepEqual(second.upgraded, ['workflows/studio23-krea2.json'])
  assert.equal(readText(path.join(data, 'workflows', 'studio23-krea2.json')), 'workflow-v2')

  // 用户改过 → 保留并上报 kept，不再覆盖。
  fs.writeFileSync(path.join(data, 'workflows', 'studio23-krea2.json'), 'user-edit')
  fs.writeFileSync(path.join(presetWorkflows, 'studio23-krea2.json'), 'workflow-v3')
  const third = bootstrapPresets(data, presets)
  assert.deepEqual(third.kept, ['workflows/studio23-krea2.json'])
  assert.equal(readText(path.join(data, 'workflows', 'studio23-krea2.json')), 'user-edit')

  // 旧数据目录（无标记）：先备份旧文件，再替换为当前预置。
  const legacy = path.join(work, 'legacy')
  fs.mkdirSync(path.join(legacy, 'workflows'), {recursive: true})
  fs.writeFileSync(path.join(legacy, 'workflows', 'studio23-krea2.json'), 'legacy-old')
  fs.writeFileSync(path.join(presetWorkflows, 'studio23-krea2.json'), 'workflow-v4')
  const fourth = bootstrapPresets(legacy, presets)
  assert.deepEqual(fourth.migrated, ['workflows/studio23-krea2.json'])
  assert.equal(readText(path.join(legacy, 'workflows', 'studio23-krea2.json')), 'workflow-v4')
  assert.ok(fourth.backupDir)
  assert.equal(readText(path.join(fourth.backupDir, 'workflows', 'studio23-krea2.json')), 'legacy-old')

  fs.rmSync(work, {recursive: true, force: true})
})

test('MCP studio_upscale schema 暴露 engine/model，start 调用真实转发', async () => {
  const tool = TOOLS.find(item => item.name === 'studio_upscale')
  assert.ok(tool)
  const props = tool.inputSchema.properties
  assert.deepEqual(props.engine.enum, ['upscale-model', 'seedvr2-7b'])
  assert.equal(props.model.maxLength, 512)
  assert.match(props.scale.description, /1\.5/)
  assert.match(props.model.description, /upscaleModels/)
  assert.match(props.engine.description, /info/)

  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const text = String(url)
    if (text.endsWith('/health')) {
      return new Response(JSON.stringify({ok: true}), {status: 200, headers: {'content-type': 'application/json'}})
    }
    calls.push({url: text, body: init.body ? JSON.parse(init.body) : null})
    return new Response(JSON.stringify({jobId: 'job-1', action: 'start'}), {
      status: 200,
      headers: {'content-type': 'application/json'},
    })
  }
  try {
    const started = await handleToolCall('studio_upscale', {
      action: 'start',
      imageId: 'studio-image-1',
      scale: 4,
      engine: ' upscale-model ',
      model: ' 4x-UltraSharp.pth ',
    })
    assert.equal(started.jobId, 'job-1')
    const startCall = calls.find(call => call.url.includes('/upscale'))
    assert.ok(startCall, '没有发出 /upscale 请求')
    assert.deepEqual(startCall.body, {
      action: 'start',
      imageId: 'studio-image-1',
      scale: 4,
      engine: 'upscale-model',
      model: '4x-UltraSharp.pth',
    })

    calls.length = 0
    await handleToolCall('studio_upscale', {
      action: 'start',
      imageId: 'studio-image-1',
      engine: '   ',
      model: '',
    })
    const defaults = calls.find(call => call.url.includes('/upscale'))
    assert.deepEqual(defaults.body, {action: 'start', imageId: 'studio-image-1', scale: 2})
  } finally {
    globalThis.fetch = originalFetch
  }
})
