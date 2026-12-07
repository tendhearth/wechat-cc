import { afterEach, describe, it, expect, vi } from 'vitest'
import { Window } from 'happy-dom'
import { pageHtml } from './settings-panel-html'

// 梳理第 6 步(2026-09-29):「已配对设备」从一个数字变成逐台列表,能忘掉单台。
describe('pageHtml 的设备列表', () => {
  const html = pageHtml('token')
  it('逐台渲染并能按台撤销(revoke_device)', () => {
    expect(html).toContain('id="devices-list"')
    expect(html).toContain('op: "revoke_device"')
  })
  it('不再把 devices 当数字拼字符串', () => {
    expect(html).not.toContain('s.remote.devices + " 台')
    expect(html).not.toContain('s.remote.devices > 0')
  })
  it('标签是用户输入,只走 textContent,不进 innerHTML', () => {
    const js = html.slice(html.indexOf('function renderDevices'), html.indexOf('function renderDevices') + 1500)
    expect(js.length).toBeGreaterThan(100)
    expect(js).not.toMatch(/innerHTML/)
    expect(js).toContain('textContent')
  })
})

describe('网页设置的入口说明', () => {
  it('只承诺当前网页能看的状态,保留中继、下载和局域网限制说明', () => {
    const html = pageHtml('token')
    expect(html).toContain('出门也能查看 CC 和事情的状态')
    expect(html).toContain('首次需下载约 5GB')
    expect(html).toContain('经加密中继回家')
    expect(html).toContain('和电脑同一网络')
    expect(html).not.toContain('出门也能看待办和 CC 画的你')
  })
})

describe('「多机协同与容灾」一节(静态)', () => {
  const html = pageHtml('token')
  it('四个动作都走设置页已有的 apply 那一条(不加新路径)', () => {
    for (const op of ['confirm_wechat_takeover', 'sync_continuity_now', 'mint_hand_invite', 'revoke_relay_hand', 'sync_skills_vault']) expect(html).toContain(`"${op}"`)
    expect(html).not.toMatch(/\/set\/api\/(pai|hands|takeover|continuity)/)
  })
  it('有接管横幅、备份按钮、配对表单、命令提示、单机小卡', () => {
    for (const text of ['多机协同与容灾', '立即接管微信收发', '立即备份一次', '生成零 VPN 配对口令', 'wechat-cc hand relay-join "', '--quiet', '添加算力电脑（零 VPN）', '移除']) expect(html).toContain(text)
  })
  it('技能库与远程手进度有自己的容器,同步按钮的字样在页面里', () => {
    for (const text of ['id="pai-skills"', 'id="pai-progress"', '同步技能到本机 Claude / Codex', '主权技能库', '远程电脑最近在做']) expect(html).toContain(text)
    expect(html).toContain('{ op: "sync_skills_vault" }')
  })
})

describe('「多机协同与容灾」一节(页面行为)', () => {
  let window: Window
  afterEach(() => { window?.close(); vi.unstubAllGlobals() })
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0)) }
  const URI = 'wcc-hand://v1?h=win&k=tok"<b>'

  async function boot(pai: unknown, reply: (body: Record<string, unknown>) => unknown = () => ({ ok: true })) {
    const html = pageHtml('tok'), start = html.indexOf('<script>'), end = html.lastIndexOf('</script>')
    const posts: Array<Record<string, unknown>> = []
    window = new Window({ url: 'http://127.0.0.1/set' })
    window.document.write(html.slice(0, start) + '</body></html>')
    vi.stubGlobal('document', window.document)
    vi.stubGlobal('window', window)
    vi.stubGlobal('localStorage', window.localStorage)
    vi.stubGlobal('confirm', () => true)
    vi.stubGlobal('fetch', async (url: string, opts?: { body?: string }) => {
      if (opts?.body) { const b = JSON.parse(opts.body); posts.push(b); return new Response(JSON.stringify(reply(b))) }
      if (String(url).startsWith('/set/api/state')) return new Response(JSON.stringify({
        ok: true, name: 'Nate', persona: '', prefs: {}, config: {}, remote: { available: false, enabled: false, devices: [] },
        models: { providers: [{ id: 'claude', name: 'Claude', registered: true }], default_provider: 'claude', openai: { base_url: '', model: '', has_key: false, aliases: {} } },
        ...(pai === undefined ? {} : { pai }),
      }))
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    })
    new Function(html.slice(start + '<script>'.length, end))()
    await flush()
    const $ = (id: string) => window.document.getElementById(id) as unknown as HTMLElement
    const shown = (id: string) => { for (let el: any = $(id); el; el = el.parentElement) if (el.hasAttribute?.('hidden')) return false; return true }
    return { $, shown, posts }
  }

  const FULL = {
    hubHa: { configured: true, role: 'standby', epoch: 7, primaryOnline: false, appPromoted: true, wechatPromoted: false, canConfirmWechatTakeover: true },
    continuity: { configured: true, clusterId: 'c', targetSummary: 's3://bucket <r2>', publishingEnabled: true, lastSync: { at: '2026-12-06T08:00:00.000Z', ok: true, epoch: 7 } },
    hands: [{ id: 'win', name: '<img src=x onerror=alert(1)>书房', online: true, capabilities: ['exec'], seats: [{ seatId: 's1', provider: 'claude', egressTag: 'jp' }] }],
  }

  it('没有 pai(老 daemon / 没接)⇒ 整节和横幅都不出现', async () => {
    const { shown } = await boot(undefined)
    expect(shown('f-name')).toBe(true)
    expect(shown('sec-pai')).toBe(false)
    expect(shown('pai-takeover')).toBe(false)
  })

  it('单机什么都没配 ⇒ 只有「添加算力电脑」小卡;点开才出表单', async () => {
    const { $, shown } = await boot({ hubHa: null, continuity: null, hands: [] })
    expect(shown('sec-pai')).toBe(true)
    expect(shown('pai-compact')).toBe(true)
    expect(shown('pai-full')).toBe(false)
    expect(shown('pai-form')).toBe(false)
    expect(shown('pai-takeover')).toBe(false)
    $('pai-add-open').click()
    expect(shown('pai-form')).toBe(true)
  })

  it('备机能接管 ⇒ 横幅 + 一键接管;角色 / 任期 / 备份时间 / 目标;手的名字转义', async () => {
    const { $, shown, posts } = await boot(FULL)
    expect(shown('pai-takeover')).toBe(true)
    expect($('pai-status').textContent).toContain('这台电脑是备机')
    expect($('pai-status').textContent).toContain('第 7 任')
    expect($('pai-status').textContent).toContain('s3://bucket <r2>')
    expect($('pai-status').textContent).toContain('上次备份')
    expect($('pai-hands').textContent).toContain('<img src=x onerror=alert(1)>书房')
    expect($('pai-hands').querySelector('img')).toBeNull()
    expect($('pai-hands').textContent).toContain('claude@jp')
    expect(shown('pai-compact')).toBe(false)
    expect(shown('pai-form')).toBe(true)
    $('pai-takeover-btn').click(); await flush()
    expect(posts).toContainEqual({ op: 'confirm_wechat_takeover' })
    ;($('pai-status').querySelector('#pai-sync') as HTMLElement).click(); await flush()
    expect(posts).toContainEqual({ op: 'sync_continuity_now' })
    ;($('pai-hands').querySelector('button[data-revoke-hand]') as HTMLElement).click(); await flush()
    expect(posts).toContainEqual({ op: 'revoke_relay_hand', id: 'win' })
  })

  it('生成口令:显示 wcc-hand:// 口令与 relay-join 命令(只进 value / textContent);坏编号不发请求', async () => {
    const { $, shown, posts } = await boot(FULL, b => b.op === 'mint_hand_invite' ? { ok: true, uri: URI, handId: 'win' } : { ok: true })
    ;($('pai-hand-id') as HTMLInputElement).value = 'Bad_ID'
    $('pai-mint').click(); await flush()
    expect(posts.filter(p => p.op === 'mint_hand_invite')).toEqual([])
    ;($('pai-hand-id') as HTMLInputElement).value = 'win'
    ;($('pai-hand-name') as HTMLInputElement).value = '书房'
    $('pai-mint').click(); await flush()
    expect(posts).toContainEqual({ op: 'mint_hand_invite', id: 'win', name: '书房' })
    expect(shown('pai-invite')).toBe(true)
    expect(($('pai-invite-uri') as HTMLTextAreaElement).value).toBe(URI)
    expect($('pai-invite-cmd').textContent).toBe(`wechat-cc hand relay-join "${URI}" --quiet`)
    expect($('pai-invite').querySelector('b')).toBeNull()
  })

  const VAULT = {
    ...FULL,
    skills: [{ slug: 'pdf-tools', name: 'PDF', filesCount: 3 }, { slug: '<script>x</script>', name: 'evil', filesCount: 2 }],
    recentProgress: [
      { handId: 'win', taskId: 't-1', kind: 'step', summary: '跑完 <b>单元测试</b>', at: Date.now() },
      { handId: 'ghost', taskId: 't"2', kind: 'done', summary: '交付了', at: Date.now() },
    ],
  }

  it('老 daemon / 没给 skills、recentProgress ⇒ 技能库和进度两块都不出', async () => {
    const { shown } = await boot(FULL)
    expect(shown('sec-pai')).toBe(true)
    expect(shown('pai-skills')).toBe(false)
    expect(shown('pai-progress')).toBe(false)
  })

  it('技能库:数量 + 文件数 + slug(转义);进度:手的名字、摘要(转义);进度为空 ⇒ 不出', async () => {
    const { $, shown } = await boot(VAULT)
    expect(shown('pai-skills')).toBe(true)
    const sk = $('pai-skills')
    expect(sk.textContent).toContain('主权技能库')
    expect(sk.textContent).toContain('2 个技能 · 5 个文件')
    expect(sk.textContent).toContain('pdf-tools')
    expect(sk.textContent).toContain('<script>x</script>')
    expect(sk.querySelector('script')).toBeNull()
    expect(sk.querySelector('#pai-sync-skills')!.textContent).toBe('同步技能到本机 Claude / Codex')
    expect(shown('pai-progress')).toBe(true)
    const pr = $('pai-progress')
    expect(pr.textContent).toContain('远程电脑最近在做')
    expect(pr.querySelectorAll('.pai-step')).toHaveLength(2)
    expect(pr.textContent).toContain('跑完 <b>单元测试</b>')
    expect(pr.querySelector('.pai-step b')).toBeNull()
    // 配对过的手用名字(FULL 里 win 的名字本身带 <img>,也得只是文字),不认识的手照写编号
    expect(pr.textContent).toContain('<img src=x onerror=alert(1)>书房 · step')
    expect(pr.querySelector('img')).toBeNull()
    expect(pr.textContent).toContain('ghost · done')
    expect(pr.querySelectorAll('.pai-step')[1]!.getAttribute('data-task-id')).toBe('t"2')

    window.close(); vi.unstubAllGlobals()
    const empty = await boot({ ...FULL, skills: [], recentProgress: [] })
    expect(empty.shown('pai-skills')).toBe(true)
    expect(empty.$('pai-skills').textContent).toContain('技能库还是空的')
    expect(empty.shown('pai-progress')).toBe(false)
  })

  it('点「同步技能到本机 Claude / Codex」⇒ 发 sync_skills_vault;成功报数量,经隧道报要回家', async () => {
    let reply: Record<string, unknown> = { ok: true, synced: ['pdf-tools', 'git'], skippedUnmanaged: ['mine'] }
    const { $, posts } = await boot(VAULT, b => b.op === 'sync_skills_vault' ? reply : { ok: true })
    ;($('pai-skills').querySelector('#pai-sync-skills') as HTMLElement).click(); await flush()
    expect(posts).toContainEqual({ op: 'sync_skills_vault' })
    expect($('toast').textContent).toContain('已同步 2 个技能')
    expect($('toast').textContent).toContain('1 个是本机自己装的')
    reply = { ok: false, error: 'lan_only' }
    ;($('pai-skills').querySelector('#pai-sync-skills') as HTMLElement).click(); await flush()
    expect($('toast').textContent).toContain('同步技能要在家里')
    expect(($('pai-skills').querySelector('#pai-sync-skills') as HTMLButtonElement).disabled).toBe(false)
  })
})
