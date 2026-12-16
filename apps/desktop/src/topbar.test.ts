// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { mountHugeicons } from './modules/icons.js'
import { renderHandBanner } from './modules/now-home.js'
const html = readFileSync('apps/desktop/src/index.html', 'utf8')
const start = html.indexOf('id="dash-global-rail"')
const topbar = html.slice(start, html.indexOf('</header>', start))
describe('desktop topbar', () => {
  it('CC 与搜索直接挂在桌面左栏', () => {
    expect(html).toMatch(/<html[^>]*\bdata-desk-wide\s/)
    expect(html).toContain('<header id="dash-global-rail" class="dash-topbar">')
    expect(topbar).toContain('id="topbar-cc"')
    expect(topbar).toContain('topbar-cc-light')
    expect(topbar).toContain('topbar-cc-dark')
    expect(topbar).toContain('id="topbar-search"')
    expect(topbar).toMatch(/id="topbar-cc"[^>]*class="[^"]*\bactive\b/)
    expect(topbar).toContain('id="desk-cc-presence"')
    expect(topbar).toContain('id="now-connections"')
  })
  it('手的横幅默认隐藏，整组有名称，两端的图标只作装饰', () => {
    const template = document.createElement('template')
    template.innerHTML = html
    const banner = template.content.querySelector<HTMLElement>('.cc-now-pane > #hand-banner')!
    document.body.replaceChildren(banner)
    mountHugeicons()
    expect(banner.hidden).toBe(true)
    expect(banner.getAttribute('aria-label')).toBe('这台是 CC 的手，家里的电脑')
    const [hand, link, home] = [...banner.children]
    expect(hand?.getAttribute('data-hg-icon')).toBe('cc-hand')
    expect(hand?.nextSibling?.textContent?.trim()).toBe('这台是手')
    expect(link?.matches('.hand-link[aria-hidden="true"]')).toBe(true)
    expect(home?.getAttribute('data-hg-icon')).toBe('cc-home')
    expect(home?.nextSibling?.textContent?.trim()).toBe('家里的电脑')
    for (const [connection, text] of [
      ['connected', '连着家里的电脑'], ['disconnected', '现在连不上家里的电脑'],
      ['unknown', '家里的电脑'], [undefined, '家里的电脑'],
    ] as const) {
      renderHandBanner(banner, true, connection)
      expect(banner.hidden).toBe(false)
      expect(home?.nextSibling?.textContent).toBe(text)
      expect(banner.getAttribute('aria-label')).toBe(`这台是 CC 的手，${text}`)
    }
    renderHandBanner(banner, false, undefined)
    expect(banner.hidden).toBe(true)
    expect(banner.querySelectorAll('svg[aria-hidden="true"][width="16"][height="16"]')).toHaveLength(2)
  })
  it('七个目的页与设置后厨都可达', () => {
    for (const pane of ['overview','memory','recollections','atelier','todos','a2a-agents','sessions']) expect(topbar).toContain(`data-pane="${pane}"`)
    expect(topbar).toContain('id="settings-open"')
    expect(topbar).toContain('data-backstage-entry')
  })
  it('保持一段对话和唯一事项层', () => {
    expect(topbar).not.toContain('data-pane="workbench"')
    expect(html.match(/id="converse-root"/g)).toHaveLength(1)
    expect(html).toContain('id="conversation-matter-layer"')
    expect(html).toMatch(/id="workbench-home"[^>]*data-life-pane="overview"/)
  })
  it('撤掉旧导航与大形象', () => {
    expect(html).not.toContain('cc-life-nav-more')
    expect(html).not.toContain('class="now-hero"')
    expect(topbar).not.toContain('data-pane="converse"')
    expect(html).not.toContain('id="now-all"')
  })
  it('所有 id 唯一', () => {
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m=>m[1])
    expect(ids.filter((id,i)=>ids.indexOf(id)!==i)).toEqual([])
  })
})
it('晚加载的样式仍把主内容留在页头下方左列',()=>{
 const life=readFileSync('apps/desktop/src/cc-life.css','utf8')
 const rule=life.match(/\.dashboard \.dash-main\s*\{([^}]+)\}/)?.[1]
 expect(rule).toMatch(/grid-column:\s*1(?:;|\s)/)
 expect(rule).toMatch(/grid-row:\s*2(?:;|\s)/)
})
