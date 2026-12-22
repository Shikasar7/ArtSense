#!/usr/bin/env node
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { installFamilyGraphs } from '../lib/family-graphs.mjs'

function parseArguments(argv) {
  let workflows = ''
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--workflows') {
      if (workflows || index + 1 >= argv.length) throw Error('--workflows 需要且只能指定一次目录')
      workflows = argv[index + 1]
      index += 1
      continue
    }
    if (arg.startsWith('--workflows=')) {
      if (workflows || arg.length === '--workflows='.length) throw Error('--workflows 需要目录')
      workflows = arg.slice('--workflows='.length)
      continue
    }
    throw Error(`不支持的参数：${arg}`)
  }
  if (!workflows) throw Error('必须通过 --workflows <目录> 指定工作流目录')
  return { workflows }
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : ''
const current = fileURLToPath(import.meta.url)

if (path.resolve(current) === invoked) {
  try {
    const result = installFamilyGraphs(parseArguments(process.argv.slice(2)))
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
