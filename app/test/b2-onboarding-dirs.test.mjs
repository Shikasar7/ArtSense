import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {
  DEFAULT_DATA_DIR,
  resolveDataDir,
  ensureDataDir,
  parseStartCommand,
  resolveStartCommand,
  createService,
  createOnboardingTools,
  normalizeDirectoryInput,
} from '../service.js'
import {studio} from '../studio.js'
import {artsenseDataDir, SERVER_INFO} from '../../server/mcp-server.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(APP_ROOT, '..')
const readText = file => fs.readFileSync(file, 'utf8')
const repoFile = (...parts) => path.join(REPO_ROOT, ...parts)
const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'artsense-b2-'))
const makeDirs = (...names) => {
  const base = tempRoot()
  const output = {}
  for (const name of names) {
    const dir = path.join(base, name)
    fs.mkdirSync(dir, {recursive: true})
    output[name === 'base' ? 'base' : name] = dir
  }
  return {base, ...output}
}

test('ARTSENSE_DATA_DIR 非空时优先，空值与非法值回退默认数据目录', () => {
  const custom = path.join(tempRoot(), 'custom-data')
  assert.equal(resolveDataDir(`  ${custom}  `), path.resolve(custom))
  assert.equal(resolveDataDir(''), path.resolve(DEFAULT_DATA_DIR))
  assert.equal(resolveDataDir('   '), path.resolve(DEFAULT_DATA_DIR))
  assert.equal(resolveDataDir(undefined), path.resolve(DEFAULT_DATA_DIR))
  assert.equal(resolveDataDir('bad\u0000dir'), path.resolve(DEFAULT_DATA_DIR))
  assert.equal(resolveDataDir('bad\u0007dir'), path.resolve(DEFAULT_DATA_DIR))
})

test('ensureDataDir 会创建并返回数据目录', () => {
  const target = path.join(tempRoot(), 'nested', 'data')
  assert.equal(ensureDataDir(target), path.resolve(target))
  assert.equal(fs.statSync(target).isDirectory(), true)
})

test('MCP 侧与 app 侧对数据目录的理解一致', () => {
  const custom = path.join(tempRoot(), 'shared-data')
  assert.equal(artsenseDataDir({ARTSENSE_DATA_DIR: ` ${custom} `}), path.resolve(custom))
  const fallback = artsenseDataDir({})
  assert.equal(path.basename(fallback), 'local-data')
  assert.equal(artsenseDataDir({ARTSENSE_DATA_DIR: '  '}), fallback)
  assert.equal(artsenseDataDir({ARTSENSE_DATA_DIR: 'bad\u0000dir'}), fallback)
})

test('COMFYUI_START_CMD 支持引号路径，非法输入返回 null', () => {
  assert.deepEqual(
    parseStartCommand('"D:\\ComfyUI\\python\\python.exe" -s "main.py" --port 8188'),
    ['D:\\ComfyUI\\python\\python.exe', '-s', 'main.py', '--port', '8188'],
  )
  assert.deepEqual(parseStartCommand("'C:\\Program Files\\ComfyUI\\run.cmd'"), ['C:\\Program Files\\ComfyUI\\run.cmd'])
  assert.deepEqual(parseStartCommand('comfy launch'), ['comfy', 'launch'])
  assert.equal(parseStartCommand(''), null)
  assert.equal(parseStartCommand('   '), null)
  assert.equal(parseStartCommand('"unclosed path'), null)
  assert.equal(parseStartCommand('bad\u0000cmd'), null)
})

test('未配置 COMFYUI_START_CMD 且非秋叶整合包时给出温和中文提示', async () => {
  const service = createService({
    env: {...process.env, COMFYUI_START_CMD: '', COMFYUI_ROOT: ''},
    online: async () => false,
  })
  const status = await service.status()
  assert.equal(status.online, false)
  assert.equal(status.canStart, false)
  assert.equal(status.state, 'missing')
  assert.match(status.message, /COMFYUI_START_CMD/)
  assert.match(status.message, /手动启动/)
  // 不再抛出刺眼的「缺本机 Python / main.py」式报错。
  assert.doesNotMatch(status.message, /Python|main\.py|python\.exe/)
  assert.ok(typeof status.hint === 'string' && status.hint.includes('COMFYUI_START_CMD'))
})

test('配置 COMFYUI_START_CMD 后即使没有整合包也允许启动', async () => {
  const env = {
    ...process.env,
    COMFYUI_START_CMD: '"D:\\ComfyUI\\run.bat" --port 8188',
    COMFYUI_ROOT: '',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
  }
  const service = createService({
    env,
    online: async () => false,
  })
  const status = await service.status()
  assert.equal(status.canStart, true)
  assert.equal(status.state, 'stopped')
  assert.equal(status.message, '')

  // 真实 spawn argv：Windows 上的 .bat 必须交给 ComSpec（/d /s /c）执行，
  // 而不是直接 spawn 导致 EINVAL。
  if (process.platform === 'win32') {
    const argv = resolveStartCommand(env, 'http://127.0.0.1:8188')
    assert.equal(argv[0], 'C:\\Windows\\System32\\cmd.exe')
    assert.deepEqual(argv.slice(1, 4), ['/d', '/s', '/c'])
    assert.match(argv[4], /run\.bat/)
    assert.match(argv[4], /--port 8188/)
  }
})

test('模型目录与作品目录可增删，并写入真实配置文件', () => {
  const dirs = makeDirs('base', 'lora', 'gallery')
  const root = path.join(dirs.base, '..', 'data')
  const changes = []
  const tools = createOnboardingTools({
    root,
    workflowClasses: () => ({count: 3, classes: ['KSampler']}),
    onModelDirsChanged: () => changes.push('model'),
    onGalleryDirsChanged: () => changes.push('gallery'),
  })

  const addedBase = tools.add({kind: 'model-base', dir: dirs.base})
  const addedLora = tools.add({kind: 'model-lora', dir: dirs.lora})
  const addedGallery = tools.add({kind: 'gallery', dir: dirs.gallery, source: 'studio', section: 'experiment'})
  assert.equal(addedBase.model.base.length, 1)
  assert.equal(addedLora.model.lora.length, 1)
  assert.equal(addedGallery.gallery.length, 1)
  assert.deepEqual(changes, ['model', 'model', 'gallery'])

  const modelConfig = JSON.parse(readText(path.join(root, 'model-roots.json')))
  assert.deepEqual(modelConfig, {base: [path.resolve(dirs.base)], lora: [path.resolve(dirs.lora)]})
  const galleryConfig = JSON.parse(readText(path.join(root, 'gallery-roots.json')))
  assert.equal(galleryConfig.version, 1)
  assert.deepEqual(galleryConfig.roots, [{dir: path.resolve(dirs.gallery), source: 'studio', section: 'experiment'}])

  const listed = tools.directories()
  assert.equal(listed.dataDir.ok, true)
  assert.equal(listed.model.base[0].ok, true)
  assert.equal(listed.gallery[0].section, 'experiment')

  const removed = tools.remove({kind: 'model-lora', index: 0})
  assert.equal(removed.model.lora.length, 0)
  const removedGallery = tools.remove({kind: 'gallery', dir: dirs.gallery})
  assert.equal(removedGallery.gallery.length, 0)
})

test('目录增删拒绝相对路径、失效目录、控制字符与重复项', () => {
  const dirs = makeDirs('base')
  const root = path.join(dirs.base, '..', 'data')
  const tools = createOnboardingTools({root, workflowClasses: () => ({count: 1, classes: []})})
  assert.throws(() => normalizeDirectoryInput('relative/dir'), /绝对路径/)
  assert.throws(() => normalizeDirectoryInput(path.join(dirs.base, 'missing')), /不存在|无法访问/)
  assert.throws(() => normalizeDirectoryInput(dirs.base + '\u0000'), /非法字符/)
  assert.throws(() => normalizeDirectoryInput('https://example.com/models'), /网址/)
  const filePath = path.join(dirs.base, 'model.safetensors')
  fs.writeFileSync(filePath, 'x')
  assert.throws(() => normalizeDirectoryInput(filePath), /文件夹/)
  tools.add({kind: 'model-base', dir: dirs.base})
  assert.throws(() => tools.add({kind: 'model-base', dir: dirs.base}), /已存在/)
  assert.throws(() => tools.add({kind: 'gallery', dir: dirs.base, source: 'nope'}), /来源/)
  assert.throws(() => tools.add({kind: 'gallery', dir: dirs.base, section: 'nope'}), /分区/)
  assert.throws(() => tools.add({kind: 'nope', dir: dirs.base}), /类型/)
  assert.throws(() => tools.remove({kind: 'model-lora', index: 5}), /不存在/)
  assert.throws(() => tools.remove({kind: 'model-base', index: -1}), /序号/)
  assert.throws(() => tools.remove({kind: 'model-base', index: 'x'}), /序号/)
})

test('自检接口返回固定 4 项，并如实反映通过/待处理状态', async () => {
  const dirs = makeDirs('base', 'lora')
  const root = path.join(dirs.base, '..', 'data')
  fs.mkdirSync(root, {recursive: true})
  const tools = createOnboardingTools({
    root,
    service: {status: async () => ({online: false, canStart: false, message: '还没有找到本机 ComfyUI'})},
    modelList: () => [{id: 'a'}, {id: 'b'}],
    workflowClasses: () => ({count: 2, classes: ['KSampler', 'VAELoader']}),
  })
  tools.add({kind: 'model-base', dir: dirs.base})
  tools.add({kind: 'model-lora', dir: dirs.lora})

  const result = await tools.check()
  assert.equal(Array.isArray(result.items), true)
  assert.equal(result.items.length, 4)
  assert.deepEqual(result.items.map(item => item.key), ['comfy', 'nodes', 'models', 'dirs'])
  for (const item of result.items) {
    assert.equal(typeof item.status, 'string')
    assert.equal(typeof item.ok, 'boolean')
    assert.equal(typeof item.summary, 'string')
  }
  assert.equal(result.items[0].status, 'error')
  assert.equal(result.items[1].status, 'unknown')
  assert.equal(result.items[2].status, 'ok')
  assert.equal(result.items[3].status, 'ok')
  assert.equal(result.ok, false)
  assert.equal(result.dismissed, false)
  assert.equal(result.dataDir.source, process.env.ARTSENSE_DATA_DIR?.trim() ? 'env' : 'default')

  tools.dismiss(true)
  assert.equal(tools.isDismissed(), true)
  assert.equal((await tools.check()).dismissed, true)
})

test('studio 通过 v2-settings 暴露目录增删与自检，原生设置请求不受影响', async () => {
  const dirs = makeDirs('base', 'lora', 'gallery')
  const root = path.join(dirs.base, '..', 'data')
  const app = studio({
    root,
    client: null,
    gallery: false,
    service: {status: async () => ({online: false, canStart: false, message: '还没有找到本机 ComfyUI'})},
  })
  try {
    assert.equal(typeof app.onboarding?.check, 'function')
    const added = await app.studioFeature('settings', {action: 'dir-add', kind: 'model-base', dir: dirs.base})
    assert.equal(added.ok, true)
    assert.equal(added.model.base.length, 1)
    await app.studioFeature('settings', {action: 'dir-add', kind: 'model-lora', dir: dirs.lora})
    const gallery = await app.studioFeature('settings', {action: 'dir-add', kind: 'gallery', dir: dirs.gallery})
    assert.equal(gallery.gallery.length, 1)

    const dirsReply = await app.studioFeature('settings', {action: 'onboarding-dirs'})
    assert.equal(dirsReply.model.base.length, 1)
    assert.equal(dirsReply.model.lora.length, 1)

    const checked = await app.studioFeature('settings', {action: 'onboarding'})
    assert.equal(checked.items.length, 4)
    assert.equal(checked.items[0].key, 'comfy')

    const dismissed = await app.studioFeature('settings', {action: 'onboarding-dismiss', dismissed: true})
    assert.equal(dismissed.dismissed, true)
    await assert.rejects(async () => app.studioFeature('settings', {action: 'onboarding-dismiss', dismissed: 'yes'}), /内容无效/)
    await assert.rejects(async () => app.studioFeature('settings', {action: 'onboarding', extra: 1}), /不支持的字段/)
    await assert.rejects(async () => app.studioFeature('settings', {action: 'dir-add', kind: 'model-base', dir: dirs.base, mode: 'x'}), /不支持的字段/)
    await assert.rejects(async () => app.studioFeature('settings', {action: 'dir-remove', kind: 'model-base', index: -1}), /序号/)

    // 原有设置通道仍然可用（AI 角色读取）。
    const legacy = await app.studioFeature('settings', {action: 'get'})
    assert.equal(typeof legacy.routes, 'object')
  } finally {
    app.close()
  }
})

test('plugin.json、app/package.json 与 MCP serverInfo 版本一致', () => {
  const plugin = JSON.parse(readText(repoFile('plugin.json')))
  assert.equal(SERVER_INFO.version, plugin.version)
  const pkg = JSON.parse(readText(path.join(APP_ROOT, 'package.json')))
  assert.equal(pkg.version, plugin.version)

  const serverSource = readText(repoFile('server', 'mcp-server.mjs'))
  assert.match(serverSource, /ARTSENSE_DATA_DIR/)
})

test('前端已接入资源目录增删与首次启动四项自检', () => {
  const manage = readText(path.join(APP_ROOT, 'ui', 'c2-manage.js'))
  assert.match(manage, /添加模型目录/)
  assert.match(manage, /添加作品目录/)
  assert.match(manage, /onboarding-dirs/)
  assert.match(manage, /onboarding-dismiss/)
  assert.match(manage, /首次启动自检/)
  assert.match(manage, /以后不再自动弹出/)

  const bridge = readText(path.join(APP_ROOT, 'ui', 'c2-bridge.js'))
  assert.match(bridge, /artsense\.onboarding\.dismissed/)
  assert.match(bridge, /action: 'onboarding'/)

  const css = readText(path.join(APP_ROOT, 'ui', 'c2-manage.css'))
  assert.match(css, /\.c2m-check-grid/)
  assert.match(css, /\.c2m-dir-row/)
})
