import fs from 'node:fs'
import path from 'node:path'

// Windows 上部分 Node 版本（实测 v24.11.1）的 fs.rmSync 遇到中文等非 ASCII 路径，
// 会静默不删，甚至让整个进程直接退出且没有任何报错。unlinkSync / rmdirSync /
// readdirSync 不受影响，所以同步删除统一走这里，不要直接调用 fs.rmSync。

/** 删除单个文件（或链接本身）。force=true 时文件不存在不算错误。 */
export function removeFileSync(file, {force = false} = {}) {
  try {
    fs.unlinkSync(file)
  } catch (error) {
    if (force && error?.code === 'ENOENT') return
    throw error
  }
}

/**
 * 递归删除目录，语义对应 fs.rmSync 的 recursive 模式。
 * 符号链接与 junction 只删除链接本身，绝不进入它指向的目录。
 */
export function removeTreeSync(target, {force = false} = {}) {
  let stat
  try {
    stat = fs.lstatSync(target)
  } catch (error) {
    if (force && error?.code === 'ENOENT') return
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    removeFileSync(target, {force})
    return
  }
  for (const name of fs.readdirSync(target)) removeTreeSync(path.join(target, name), {force})
  try {
    fs.rmdirSync(target)
  } catch (error) {
    if (force && error?.code === 'ENOENT') return
    throw error
  }
}
