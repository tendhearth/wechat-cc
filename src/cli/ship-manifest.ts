import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'

type Entry = { path: string; mode: number } & ({ sha256: string } | { target: string })
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

// 两台机器的区域设置可能不同。按路径的码元排序，元组编码也不怕文件名里有换行。
export function manifestHash(entries: readonly Entry[]) {
  return digest(JSON.stringify([...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    .map(e => [e.path, e.mode, ...('target' in e ? ['link', e.target] : ['file', e.sha256])])))
}

interface Directory {
  list(path: string): string[]
  stat(path: string): { mode: number; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }
  read(path: string): Buffer
  link(path: string): string
}

export function readManifest(root: string, fs: Directory = {
  list: readdirSync, stat: lstatSync, read: readFileSync, link: readlinkSync,
}) {
  const entries: Entry[] = []
  function walk(dir: string) {
    for (const name of fs.list(posix.join(root, dir))) {
      const path = posix.join(dir, name)
      const full = posix.join(root, path)
      const stat = fs.stat(full)
      const mode = stat.mode & 0o7777
      if (stat.isDirectory()) walk(path)
      else if (stat.isSymbolicLink()) entries.push({ path, mode, target: fs.link(full) })
      else if (stat.isFile()) entries.push({ path, mode, sha256: digest(fs.read(full)) })
      else throw new Error('包里有不支持的文件类型：' + path)
    }
  }
  walk('')
  return manifestHash(entries)
}
