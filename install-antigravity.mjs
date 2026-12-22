#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.dirname(fileURLToPath(import.meta.url))
const TARGET_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'art-sense')

function copyRecursive(src, dst) {
  const stat = fs.statSync(src)
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true })
    for (const entry of fs.readdirSync(src)) {
      if (entry === '.git' || entry === 'local-data' || entry === 'node_modules') continue
      copyRecursive(path.join(src, entry), path.join(dst, entry))
    }
    return
  }
  fs.copyFileSync(src, dst)
}

console.log('正在安装 知画 · ArtSense 插件到 Antigravity...')
fs.mkdirSync(TARGET_DIR, { recursive: true })

for (const item of ['plugin.json', 'assets', 'skills', 'server', 'app', 'presets']) {
  const src = path.join(REPO_ROOT, item)
  if (fs.existsSync(src)) {
    copyRecursive(src, path.join(TARGET_DIR, item))
  }
}

const mcpServerPath = path.join(TARGET_DIR, 'server', 'mcp-server.mjs').replaceAll('\\', '/')
const appRootPath = path.join(TARGET_DIR, 'app').replaceAll('\\', '/')
const mcpConfig = {
  mcpServers: {
    'art-sense': {
      command: 'node',
      args: [mcpServerPath],
      env: {
        STUDIO_ROOT: appRootPath,
        STUDIO_ADDR: '127.0.0.1:18944',
      },
    },
  },
}

fs.writeFileSync(
  path.join(TARGET_DIR, 'mcp_config.json'),
  JSON.stringify(mcpConfig, null, 2) + '\n',
  'utf8',
)

console.log('✅ 安装完成！插件路径：', TARGET_DIR)
console.log('👉 请重启或刷新 Antigravity，在插件页启用「知画 · ArtSense」，或直接对 AI 说「用知画打开画台」。')
