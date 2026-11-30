import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import setup, { removeStaleRoots, TEST_TMP_PREFIX } from './test-tmp-root'

describe('测试临时根目录', () => {
  it('worker 里的 tmpdir() 落在本次运行专用的根目录下(globalSetup 生效)', () => {
    expect(basename(tmpdir())).toMatch(new RegExp(`^${TEST_TMP_PREFIX}\\d+-`))
    expect(process.env.CODEX_HOME?.startsWith(tmpdir())).toBe(true)
  })

  it('只清掉 pid 已不在的旧根目录,活着的和别的目录不动', () => {
    const base = mkdtempSync(join(tmpdir(), 'stale-'))
    try {
      for (const name of [`${TEST_TMP_PREFIX}111-a`, `${TEST_TMP_PREFIX}222-b`, 'wcc-other', `${TEST_TMP_PREFIX}x-c`]) mkdirSync(join(base, name))
      writeFileSync(join(base, `${TEST_TMP_PREFIX}111-a`, 'leftover'), 'x')
      expect(removeStaleRoots(base, pid => pid === 222)).toBe(1)
      expect(existsSync(join(base, `${TEST_TMP_PREFIX}111-a`))).toBe(false)
      expect(existsSync(join(base, `${TEST_TMP_PREFIX}222-b`))).toBe(true)
      expect(existsSync(join(base, 'wcc-other'))).toBe(true)
      expect(existsSync(join(base, `${TEST_TMP_PREFIX}x-c`))).toBe(true)
    } finally { rmSync(base, { recursive: true, force: true }) }
  })

  it('setup 把 TMPDIR / TEMP / TMP 指到新根目录,teardown 还原环境并整棵删掉', () => {
    const before = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP }
    const teardown = setup()
    const root = process.env.TMPDIR!
    try {
      expect(dirname(root)).toBe(before.TMPDIR ? before.TMPDIR.replace(/\/$/, '') : dirname(root))
      expect(process.env.TEMP).toBe(root)
      expect(process.env.TMP).toBe(root)
      const leaked = mkdtempSync(join(tmpdir(), 'leak-'))
      writeFileSync(join(leaked, 'f'), 'x')
      expect(readFileSync(join(leaked, 'f'), 'utf8')).toBe('x')
    } finally { teardown() }
    expect(existsSync(root)).toBe(false)
    expect({ TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP }).toEqual(before)
  })

  it('仓库里跑在本机 Node / Bun 上的 vitest 配置都挂了这个 globalSetup(Cloudflare workerd 的除外)', () => {
    const configs = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n')
      .filter(f => /(^|\/)vitest[^/]*\.config\.(ts|mts|mjs|js)$/.test(f) && !f.includes('fixture'))
    const missing = configs.filter(f => {
      const text = readFileSync(f, 'utf8')
      if (text.includes('@cloudflare/vitest-plugin')) return false
      if (/mergeConfig\(\s*base/.test(text) && text.includes("from './vitest.config'")) return false
      return !text.includes('test-tmp-root')
    })
    expect(missing).toEqual([])
  })
})
