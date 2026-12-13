import { expect, it } from 'vitest'
import { manifestHash, readManifest } from './ship-manifest'

const entries = [
  { path: '目录/a', mode: 0o755, sha256: 'abc' },
  { path: 'b', mode: 0o777, target: '目录/a' },
]
it('清单不依赖遍历顺序', () => {
  expect(manifestHash(entries)).toBe(manifestHash([...entries].reverse()))
})
it('重复读目录一致，内容、权限、链接各自影响清单，不跟随链接', () => {
  let byte = 1, mode = 0o755, target = '目录/a'
  const hash = () => readManifest('/包', {
    list: p => p === '/包' ? ['目录', 'b'] : ['a'],
    stat: p => ({ mode, isDirectory: () => p.endsWith('目录'), isFile: () => p.endsWith('/a'), isSymbolicLink: () => p.endsWith('/b') }),
    read: p => { expect(p).toBe('/包/目录/a'); return Buffer.from([byte]) },
    link: () => target,
  })
  const initial = hash()
  expect(hash()).toBe(initial)
  byte++
  expect(hash()).not.toBe(initial)
  byte--
  mode ^= 1
  expect(hash()).not.toBe(initial)
  mode ^= 1
  target = '目录/c'
  expect(hash()).not.toBe(initial)
})
