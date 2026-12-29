import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { APP_BUNDLE_NAME } from '../lib/app-identity'
import { readManifest } from './ship-manifest'
import { shipTransport } from './ship-transport'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ship-transport-')) })
afterEach(() => {
  spawnSync('chmod', ['-R', 'u+w', dir])
  rmSync(dir, { recursive: true, force: true })
})

function brain() {
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'ssh'), '#!/bin/bash\nwhile [ "$1" != brain ]; do shift; done; shift\nexec /bin/sh -c "$*"\n')
  chmodSync(join(bin, 'ssh'), 0o755)
  const sent: string[] = []
  const spawn = (cmd: string, args: string[]) => {
    const rsync = cmd.endsWith('rsync')
    const r = spawnSync(cmd, rsync ? ['--stats', ...args] : args, { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
    if (rsync) sent.push(r.stdout)
    return { status: r.status, stdout: r.stdout, stderr: r.stderr }
  }
  return { spawn, sent }
}

// 用真的 rsync 走一遍；只有 ssh 换成「把命令交给本机 sh」，和真的 sshd 一样会再拆一次词。
// 换包命令本来就只在 macOS 上有意义。
it.skipIf(process.platform !== 'darwin')('只送和那台装着的包不一样的，送完两边一字不差', () => {
  const { spawn, sent } = brain()
  const make = (app: string, engine: Buffer, extra: string) => {
    mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
    writeFileSync(join(app, 'Contents/MacOS/engine'), engine, { mode: 0o755 })
    writeFileSync(join(app, 'Contents', extra), extra)
    symlinkSync('MacOS/engine', join(app, 'Contents/link'))
    mkdirSync(join(app, 'Contents/Locked'))
    writeFileSync(join(app, 'Contents/Locked', extra), extra)
    chmodSync(join(app, 'Contents/Locked'), 0o555)
  }
  const engine = randomBytes(4_000_000)
  const next = Buffer.from(engine)
  next.write('新的一版', 2_000_000)
  const installed = join(dir, "Apps it's here/Tendhearth CC.app")
  make(installed, engine, 'old-only')
  make(join(dir, 'local', APP_BUNDLE_NAME), next, 'new-only')
  expect(spawnSync('xattr', ['-w', 'com.apple.quarantine', '0081;0;x;', join(installed, 'Contents/MacOS/engine')]).status).toBe(0)

  const remote = shipTransport(spawn as never, 'brain', installed)
  const stage = remote.staging('1.8.20 (e7cd8aba9)', 'a'.repeat(64))
  remote.send(join(dir, 'local'), stage)

  // 和远端验包用的是同一份清单：路径、权限、内容、链接都要对
  expect(readManifest(stage.staged)).toBe(readManifest(join(dir, 'local', APP_BUNDLE_NAME)))
  expect(existsSync(join(stage.staged, 'Contents/old-only'))).toBe(false)
  expect(spawnSync('xattr', ['-r', stage.staged], { encoding: 'utf8' }).stdout).not.toContain('quarantine')
  // 装着的那包一个字不动
  expect(readFileSync(join(installed, 'Contents/MacOS/engine')).equals(engine)).toBe(true)
  expect(existsSync(join(installed, 'Contents/old-only'))).toBe(true)
  const bytes = Number(/Total sent: (\d+)/.exec(sent[0]!)?.[1])
  expect(bytes).toBeGreaterThan(0)
  expect(bytes).toBeLessThan(400_000)
})

it.skipIf(process.platform !== 'darwin')('装着的是个链接就停手：不能顺着它改到真的那包', () => {
  const { spawn, sent } = brain()
  const real = join(dir, 'real.app')
  mkdirSync(real)
  writeFileSync(join(real, 'keep'), '在用')
  const installed = join(dir, 'Tendhearth CC.app')
  symlinkSync(real, installed)
  mkdirSync(join(dir, 'local', APP_BUNDLE_NAME), { recursive: true })
  const remote = shipTransport(spawn as never, 'brain', installed)
  expect(() => remote.send(join(dir, 'local'), remote.staging('1', 'a'.repeat(64)))).toThrow('备底包失败')
  expect(sent).toEqual([])
  expect(readFileSync(join(real, 'keep'), 'utf8')).toBe('在用')
})
