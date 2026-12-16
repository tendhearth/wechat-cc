import { isTaskCachePath } from '../../../../scripts/task-cache-paths'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { readdirSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { icon } from './icons.js'

const iconSources = (root: string) => readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(file => !isTaskCachePath(file) && /\.(?:html|js)$/.test(file))

describe('desktop icon references', () => {
  it.each(['cc-home', 'cc-hand'])('%s 只减淡一段，拼回去仍是冻结的 CC 标志', name => {
    const mark = readFileSync(new URL('../../art/cc-brand/cc-mark.svg', import.meta.url), 'utf8')
    expect(mark.match(/<path\b/g)).toHaveLength(1)
    expect(mark).toContain('viewBox="100 96 312 380"')
    const svg = icon(name, { size: 16 })
    expect(svg).toContain('viewBox="0 0 24 24"')
    expect(svg).toContain('fill="currentColor"')
    expect(svg).not.toContain('stroke=')
    const paths = [...svg.matchAll(/<path [^>]*?\bd="([^"]+)"[^>]*>/g)]
    expect(paths).toHaveLength(2)
    const [tail, body] = paths
    expect(paths.map(path => path[0].includes('opacity=".28"'))).toEqual([name === 'cc-home', name === 'cc-hand'])
    expect(body![0]).toContain('fill-rule="evenodd"')
    expect(tail![1]).toMatch(/238 236Z$/)
    expect(body![1]).toMatch(/^M238 236C/)
    const joined = tail![1]!.slice(0, -1) + body![1]!.slice('M238 236'.length)
    expect(joined).toBe(mark.match(/<path [^>]*\bd="([^"]+)"/)?.[1])
  })

  it('resolves every static data-hg-icon reference to an SVG', () => {
    const root = fileURLToPath(new URL('../', import.meta.url))
    const missing: string[] = []
    let references = 0
    for (const file of iconSources(root)) {
      if (!/\.(?:html|js)$/.test(file)) continue
      const source = readFileSync(`${root}/${file}`, 'utf8')
      for (const [, name] of source.matchAll(/data-hg-icon=["']([a-z0-9-]+)["']/g)) {
        references += 1
        if (!icon(name).startsWith('<svg ')) missing.push(`${file}: ${name}`)
      }
    }
    expect(references).toBeGreaterThan(0)
    expect(missing).toEqual([])
  })

  it('hides decorative icons and gives labeled icons an accessible name', () => {
    expect(icon('star')).toContain('aria-hidden="true"')
    const labeled = icon('star', { label: '里程碑 "达成"' })
    expect(labeled).toContain('role="img"')
    expect(labeled).toContain('aria-label="里程碑 &quot;达成&quot;"')
    expect(labeled).not.toContain('aria-hidden')
  })
})

it('icon source discovery excludes cached HTML and JavaScript', () => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-icon-source-'))
  try {
    for (const file of ['ordinary.html', '.cc-tasks/task/cache/copy.js', 'node_modules/.cache/cc-tasks/task/copy.html']) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), '')
    }
    expect(iconSources(root)).toEqual(['ordinary.html'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
