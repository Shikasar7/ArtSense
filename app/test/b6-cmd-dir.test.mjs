import test, {after} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {
  createOnboardingTools,
  parseStartCommand,
  resolveStartCommand,
  startCommandNeedsVerbatimArgs,
  withPortArg,
} from '../service.js'
import {galleryDirectoryStatus, gallerySources} from '../lib/gallery-sources.mjs'
import {applyRatioDefaults} from '../../server/mcp-server.mjs'

const WINDOWS = process.platform === 'win32'
const COMSPEC = process.env.ComSpec || process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe'
const created = []

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  created.push({dir, recursive: true})
  return dir
}

after(() => {
  // 清掉测试自建的临时目录（.bat / junction 都在里面）。
  for (const entry of created.reverse()) {
    try {
      // junction 先删链接本身再删目标，避免 rmSync 顺着链接删到别处。
      for (const link of entry.links ?? []) {
        try { fs.unlinkSync(link) } catch {}
      }
      fs.rmSync(entry.dir, {recursive: entry.recursive === true, force: true})
    } catch {}
  }
})

/**
 * 观测用的 .bat：用带引号的 SET 赋值（不做二次解析）、再用 `set /p` 打印。
 * `%~1`/`%~2` 因此被「原样」报告，不会像 `echo %~1` 那样把元字符再解释一遍
 * —— 那正是旧测试没抓到参数损坏的原因。
 */
function writeProbeBat(dir) {
  const out = path.join(dir, 'received.txt')
  const bat = path.join(dir, 'probe.bat')
  fs.writeFileSync(bat, [
    '@echo off',
    'set "A=%~1"',
    'set "B=%~2"',
    `> "${out}" <nul set /p "=A[%A%]"`,
    `>> "${out}" <nul set /p "=|B[%B%]"`,
    'exit /b 0',
    '',
  ].join('\r\n'))
  return {bat, out}
}

function runSpawn(argv) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // 包装后的命令行自带引号，必须原样交给 cmd.exe，不能再被 Node 转义。
      windowsVerbatimArguments: startCommandNeedsVerbatimArgs(argv),
    })
    const stderr = []
    child.stderr?.on('data', chunk => stderr.push(chunk))
    child.once('error', reject)
    child.once('exit', code => resolve({code, stderr: Buffer.concat(stderr).toString('utf8')}))
  })
}

const BASE_URL = 'http://127.0.0.1:8199'

// ---------------------------------------------------------------- cmd 引号

test('resolveStartCommand：参数经真实 .bat 原样送达 %~1（含 & 空格 内嵌引号）', async t => {
  if (!WINDOWS) return t.skip('仅 Windows 需要 cmd.exe 包装')
  const dir = tempDir('artsense-b6-cmd-')
  const {bat, out} = writeProbeBat(dir)

  // 共同难点：& 会被 cmd 当命令分隔符；空格会被当参数分隔；内部引号必须成对。
  const values = [
    ['plain', 'plain'],
    ['ampersand', 'a&b'],
    ['spaces', 'C:\\Program Files\\ComfyUI\\run.bat'],
    ['amp-and-spaces', 'a b&c d'],
    ['pipe', 'a|b'],
    ['parens', 'a(b)'],
    ['redirect', 'a<b>c'],
    ['caret', 'a^b'],
    ['single-percent', '100%'],
    ['embedded-quotes', 'q"x"y'],
    ['quotes-and-amp', 'a&b"c"d'],
  ]

  for (const [label, value] of values) {
    // 按用户写法构造 COMFYUI_START_CMD：值用双引号包住，内部 " 写成 \"。
    const spec = `"${bat}" "${String(value).replace(/"/g, '\\"')}"`
    const argv = resolveStartCommand({
      COMFYUI_START_CMD: spec,
      COMFYUI_URL: BASE_URL,
      ComSpec: COMSPEC,
      COMFYUI_ROOT: '',
    }, BASE_URL)
    assert.equal(startCommandNeedsVerbatimArgs(argv), true, `${label}: 必须走 ComSpec 原样传参`)

    fs.rmSync(out, {force: true})
    const {code, stderr} = await runSpawn(argv)
    assert.equal(code, 0, `${label}: 退出码必须为 0（stderr=${stderr.slice(0, 200)}）`)
    const received = fs.readFileSync(out, 'utf8')
    // %~1 必须逐字符等于原值；--port 由解析器自动补在后面。
    assert.equal(received, `A[${value}]|B[--port]`, `${label}: %~1 必须精确回环（实际 ${JSON.stringify(received)}）`)
  }
})

test('resolveStartCommand：旧的 "" 引号改写方式会损坏参数（回归锚点）', () => {
  // 这是被修掉的算法：内部 " 写成 ""，然后整串再加引号。
  // 记录它为什么错，避免有人改回旧写法。
  const legacy = value => `"${String(value).replace(/"/g, '""')}"`
  const value = 'q"x"y'
  assert.equal(legacy(value), '"q""x""y"')
  // 现在的实现直接加引号并把内部引号原样保留成对结构，逐字符可回环。
  assert.equal(`"${value}"`, '"q"x"y"')
})

test('resolveStartCommand：无法安全传字面量的值报中文错误，而不是静默改写', () => {
  const env = {COMFYUI_URL: BASE_URL, ComSpec: COMSPEC, COMFYUI_ROOT: '', COMFYUI_START_CMD: ''}

  // %VAR% 会在 cmd 解析命令行时先行展开，无法既传字面量又不引用变量。
  assert.throws(
    () => resolveStartCommand({...env, COMFYUI_START_CMD: '"C:\\x\\run.bat" "100%TEMP%"'}, BASE_URL),
    /无法安全传递参数.*%\u53d8\u91cf%|无法安全传递参数.*%/,
  )
  // 奇数个双引号根本无法配对。字符串形式会在解析阶段就被判为无效（返回 null，
  // 于是回退内置命令）；数组形式绕开解析，必须在编码阶段报错而不是静默改写。
  assert.equal(parseStartCommand(`"C:\\x\\run.bat" a"`), null)
  assert.throws(
    () => resolveStartCommand({
      ...env,
      COMFYUI_START_CMD: ['C:\\x\\run.bat', 'a"'],
    }, BASE_URL),
    /无法安全传递参数|奇数/,
  )
  // 双引号内还带空白，cmd 会重新切分这一段。
  assert.throws(
    () => resolveStartCommand({
      ...env,
      COMFYUI_START_CMD: ['C:\\x\\run.bat', '"a b"'],
    }, BASE_URL),
    /无法安全传递参数/,
  )
})

test('parseStartCommand：值里的控制字符与空值在解析阶段就被拒绝', () => {
  assert.equal(parseStartCommand('a\u0001b'), null)
  assert.equal(parseStartCommand(''), null)
  assert.equal(parseStartCommand(null), null)
  assert.deepEqual(parseStartCommand('"D:\\a b\\run.bat" --port 9000'), ['D:\\a b\\run.bat', '--port', '9000'])
})

test('withPortArg：末尾裸 --port 补值，已有值不重复追加', () => {
  assert.deepEqual(withPortArg(['run.bat', '--port'], '8188'), ['run.bat', '--port', '8188'])
  assert.deepEqual(withPortArg(['run.bat', '--port', '--fast'], '8188'), ['run.bat', '--port', '8188', '--fast'])
  assert.deepEqual(withPortArg(['run.bat', '--port', '9000'], '8188'), ['run.bat', '--port', '9000'])
  assert.deepEqual(withPortArg(['run.bat', '--port='], '8188'), ['run.bat', '--port=8188'])
  assert.deepEqual(withPortArg(['run.bat', '--port=9000'], '8188'), ['run.bat', '--port=9000'])
  assert.deepEqual(withPortArg(['run.bat'], '8188'), ['run.bat', '--port', '8188'])
})

test('resolveStartCommand：末尾裸 --port 会补上 COMFYUI_URL 的端口', () => {
  const env = {
    COMFYUI_START_CMD: '"C:\\ComfyUI\\run.bat" --port',
    COMFYUI_URL: BASE_URL,
    ComSpec: COMSPEC,
    COMFYUI_ROOT: '',
  }
  // 非 .bat 走裸 argv，最容易断言。
  const argv = resolveStartCommand({...env, COMFYUI_START_CMD: 'python main.py --port'}, BASE_URL)
  assert.deepEqual(argv, ['python', 'main.py', '--port', '8199'])
})

test('resolveStartCommand：COMFYUI_START_CMD 传数组按 argv 处理，不被逗号拼接', () => {
  const argv = resolveStartCommand({
    COMFYUI_START_CMD: ['python', '-s', 'main.py', '--extra', 'a,b'],
    COMFYUI_URL: BASE_URL,
    ComSpec: COMSPEC,
    COMFYUI_ROOT: '',
  }, BASE_URL)
  // 数组元素必须各自独立；旧实现 String(raw) 会得到 "python,-s,main.py,..."。
  assert.deepEqual(argv, ['python', '-s', 'main.py', '--extra', 'a,b', '--port', '8199'])
  assert.equal(argv.join(',').includes('python,-s'), true)
  assert.equal(argv.includes('python,-s'), false)
})

test('resolveStartCommand：数组形式的 .bat 命令同样走 ComSpec 包装', t => {
  if (!WINDOWS) return t.skip('仅 Windows 需要 cmd.exe 包装')
  const dir = tempDir('artsense-b6-cmd-array-')
  const {bat, out} = writeProbeBat(dir)
  const argv = resolveStartCommand({
    COMFYUI_START_CMD: [bat, 'a&b', 'plain'],
    COMFYUI_URL: BASE_URL,
    ComSpec: COMSPEC,
    COMFYUI_ROOT: '',
  }, BASE_URL)
  assert.equal(argv[0], COMSPEC)
  assert.deepEqual(argv.slice(1, 4), ['/d', '/s', '/c'])
  assert.equal(argv.join(' ').includes('a,b'), false, '数组不能被逗号拼接')
  return runSpawn(argv).then(({code}) => {
    assert.equal(code, 0)
    assert.equal(fs.readFileSync(out, 'utf8'), 'A[a&b]|B[plain]')
    fs.rmSync(out, {force: true})
  })
})

// ------------------------------------------------ junction / symlink 一致

function makeLinkOrSkip(t, target, link) {
  try {
    fs.symlinkSync(target, link, WINDOWS ? 'junction' : 'dir')
    const record = created.at(-1)
    if (record) (record.links ??= []).push(link)
    return true
  } catch {
    t.diagnostic('当前环境不允许创建链接，跳过链接相关断言')
    return false
  }
}

test('junction 作品目录：自检与 gallerySources 给出同一个裁决', t => {
  const outside = tempDir('artsense-b6-link-outside-')
  const dataRoot = tempDir('artsense-b6-link-data-')
  const link = path.join(dataRoot, 'linked-gallery')
  if (!makeLinkOrSkip(t, outside, link)) return

  const tools = createOnboardingTools({root: dataRoot})

  // 旧行为：statSync 跟随链接 -> 自检 ok:true，而扫描 roots 为 []。
  // 新规则：两边都拒绝，并给出同一条明确原因。
  const verdict = galleryDirectoryStatus(link)
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /符号链接|junction/)

  assert.throws(() => tools.add({kind: 'gallery', dir: link}), /符号链接|junction/)

  // 直接写进配置也要在自检与扫描两侧同时被判失败（不依赖 add 的拦截）。
  fs.writeFileSync(path.join(dataRoot, 'gallery-roots.json'), JSON.stringify({
    version: 1,
    roots: [{dir: link, source: 'comfy', section: 'daily'}],
  }))
  const listed = tools.directories()
  assert.equal(listed.gallery.length, 1)
  assert.equal(listed.gallery[0].ok, false, '自检不能把链接目录报成 ok')
  assert.match(listed.gallery[0].reason, /符号链接|junction/)

  const sources = gallerySources(dataRoot)
  assert.deepEqual(sources.roots, [], '扫描侧同样不能接受链接目录')
  assert.equal(sources.files.length, 0)
})

test('链接指向允许根之外时两边都拒绝（无路径逃逸）', t => {
  const dataRoot = tempDir('artsense-b6-escape-root-')
  const outside = tempDir('artsense-b6-escape-outside-')
  fs.writeFileSync(path.join(outside, 'secret.png'), 'outside-bytes')

  const link = path.join(dataRoot, 'escape')
  if (!makeLinkOrSkip(t, outside, link)) return

  // 自检：拒绝。
  const tools = createOnboardingTools({root: dataRoot})
  assert.throws(() => tools.add({kind: 'gallery', dir: link}), /符号链接|junction/)

  // 扫描：配置了链接也不会把根外的图片扫进来。
  fs.writeFileSync(path.join(dataRoot, 'gallery-roots.json'), JSON.stringify({
    version: 1,
    roots: [{dir: link, source: 'comfy', section: 'daily'}],
  }))
  const sources = gallerySources(dataRoot)
  assert.deepEqual(sources.roots, [])
  assert.equal(sources.files.length, 0)
  // 关键安全属性：根外文件绝不出现在结果里。
  assert.equal(sources.files.some(file => file.path.includes('secret.png')), false)
})

test('真实目录仍然通过，策略没有误伤正常配置', t => {
  const dataRoot = tempDir('artsense-b6-real-')
  const gallery = path.join(dataRoot, 'gallery-real')
  fs.mkdirSync(gallery, {recursive: true})

  assert.equal(galleryDirectoryStatus(gallery).ok, true)

  const tools = createOnboardingTools({root: dataRoot})
  const result = tools.add({kind: 'gallery', dir: gallery})
  assert.equal(result.gallery.length, 1)
  assert.equal(result.gallery[0].ok, true)

  const sources = gallerySources(dataRoot)
  assert.equal(sources.roots.length, 1)
  assert.equal(sources.roots[0].dir, path.resolve(gallery))
})

// -------------------------------------------------------- ratio 边界

test('applyRatioDefaults({ratio,width:1024,height:0}) 保留宽度并补出合法高度', () => {
  const filled = applyRatioDefaults({prompt: 'x', ratio: '16:9', width: 1024, height: 0})
  assert.equal(filled.width, 1024, '显式有效宽度绝不能被覆盖')
  assert.equal(filled.height, 576, '16:9 下 1024 宽对应 576 高')
  assert.ok(filled.height > 0)

  // 反方向对称：高度有效、宽度为 0。
  const mirrored = applyRatioDefaults({prompt: 'x', ratio: '16:9', width: 0, height: 768})
  assert.equal(mirrored.height, 768, '显式有效高度绝不能被覆盖')
  assert.equal(mirrored.width, 1368)
})

test('applyRatioDefaults 只在缺失/无效的一边补齐，有效显式尺寸永不覆盖', () => {
  // 两边都有效：ratio 完全不参与。
  assert.deepEqual(
    applyRatioDefaults({prompt: 'x', ratio: '2:3', width: 1024, height: 768}),
    {prompt: 'x', ratio: '2:3', width: 1024, height: 768},
  )
  // 只给一边有效值、另一边没给：保持原样（不擅自添加另一维）。
  assert.deepEqual(
    applyRatioDefaults({prompt: 'x', ratio: '2:3', width: 1024}),
    {prompt: 'x', ratio: '2:3', width: 1024},
  )
  assert.deepEqual(
    applyRatioDefaults({prompt: 'x', ratio: '2:3', height: 768}),
    {prompt: 'x', ratio: '2:3', height: 768},
  )
  // 两边都没给有效值：按 ratio 表整对补齐。
  const filled = {prompt: 'x', ratio: '2:3', width: 832, height: 1248}
  assert.deepEqual(applyRatioDefaults({prompt: 'x', ratio: '2:3'}), filled)
  assert.deepEqual(applyRatioDefaults({prompt: 'x', ratio: '2:3', width: 0}), filled)
  assert.deepEqual(applyRatioDefaults({prompt: 'x', ratio: '2:3', height: 0}), filled)
  assert.deepEqual(applyRatioDefaults({prompt: 'x', ratio: '2:3', width: 0, height: 0}), filled)
  // 无法识别的 ratio 不改写任何东西。
  assert.deepEqual(applyRatioDefaults({prompt: 'x', ratio: 'nope'}), {prompt: 'x', ratio: 'nope'})
  assert.deepEqual(applyRatioDefaults({prompt: 'x'}), {prompt: 'x'})
})
