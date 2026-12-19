import { describe, expect, it } from 'vitest'
import { connectionsPage, connectionsView, shortDate } from './connections'
import { t } from '../i18n'
const NOW = new Date(2026, 9, 1, 12).getTime()
const src = (id: string, state: 'ready' | 'behind' | 'not_loaded' | 'unknown', latestAt: number | null = null, kind: 'wechat_history' | 'knowledge' | 'plugin' = 'plugin') => ({ id, kind, name: id, state, latestAt, syncedAt: null })
const snap = (sources: ReturnType<typeof src>[]) => ({ generatedAt: NOW, sources, computers: [{ id: 'home', label: 'Mac', online: true, since: NOW - 3_600_000, version: '1.7.1' }], recent: [], outputs: [] })
describe('connectionsView', () => {
  it('颜色与文字:绿 / 琥珀 / 红 / 灰都有字', () => {
    const v = connectionsView(snap([src('wechat_history', 'behind', new Date(2026, 8, 8, 12).getTime(), 'wechat_history'), src('wxsearch', 'ready'), src('wxmedia', 'not_loaded'), src('x', 'unknown')]), NOW, 'zh-Hans')
    expect(v.sources.map(s => [s.dot, s.label])).toEqual([['warn', '有一阵没同步 · 最新消息 9月8日'], ['ok', '已连上'], ['bad', '没加载'], ['unknown', '不知道']])
    expect(v.sources[0]!.name).toBe('微信聊天记录')
    expect(v.headline).toEqual({ dot: 'bad', key: 'links.headlineBad', n: 1 })
  })
  it('全绿 ⇒ headline ok;英文日期', () => {
    expect(connectionsView(snap([src('a', 'ready')]), NOW, 'en').headline).toEqual({ dot: 'ok', key: 'links.headlineOk', n: 1 })
    expect(shortDate(new Date(2026, 8, 8, 12).getTime(), 'en')).toBe('Sep 8')
  })
  it('没琥珀没红但有不知道 ⇒ headline unknown,绝不默认绿;没有任何来源也是 unknown', () => {
    expect(connectionsView(snap([src('a', 'ready'), src('b', 'unknown')]), NOW, 'en').headline).toEqual({ dot: 'unknown', key: 'links.headlineUnknown', n: 1 })
    expect(connectionsView(snap([]), NOW, 'en').headline).toEqual({ dot: 'unknown', key: 'links.headlineUnknown', n: 0 })
    expect(connectionsView(snap([src('a', 'behind'), src('b', 'behind'), src('c', 'unknown')]), NOW, 'en').headline).toEqual({ dot: 'warn', key: 'links.headlineWarn', n: 2 })
  })
  it('插件给人看的名字(清单里是中文)只在中文界面用;英文界面和没有名字时用目录名', () => {
    const labelled = { ...src('plugin:wxsearch', 'ready'), name: 'wxsearch', label: '微信语义搜索' }
    const s = snap([labelled, { ...src('plugin:plain', 'ready'), name: 'plain' }])
    expect(connectionsView(s, NOW, 'zh-Hans').sources.map(x => x.name)).toEqual(['微信语义搜索', 'plain'])
    expect(connectionsView(s, NOW, 'en').sources.map(x => x.name)).toEqual(['wxsearch', 'plain'])
  })

  it('名称、带日期的 ready、电脑、最近、成果', () => {
    const s = { ...snap([src('kb', 'ready', new Date(2026, 8, 30, 9).getTime(), 'knowledge'), src('wxsearch', 'behind')]),
      computers: [{ id: 'home', label: 'Mac', online: true, since: new Date(2026, 8, 30, 9).getTime(), version: null }, { id: 'w', label: 'Win', online: false, since: null, version: null }],
      recent: [{ matterId: 'm1', title: '作品集', phase: 'working', at: new Date(2026, 8, 29, 9).getTime() }],
      outputs: [{ matterId: 'm1', name: 'a.png', mime: 'image/png', at: new Date(2026, 8, 28, 9).getTime() }] }
    const v = connectionsView(s, NOW, 'zh-Hans')
    expect(v.sources).toEqual([{ id: 'kb', name: '知识库', dot: 'ok', label: '最新消息 9月30日' }, { id: 'wxsearch', name: 'wxsearch', dot: 'warn', label: '有一阵没更新了' }])
    expect(v.computers).toEqual([{ id: 'home', label: 'Mac', dot: 'ok', detail: '在线 · 自 9月30日' }, { id: 'w', label: 'Win', dot: 'bad', detail: '不在线' }])
    expect(v.recent).toEqual([{ matterId: 'm1', title: '作品集', when: '9月29日' }])
    expect(v.outputs).toEqual([{ matterId: 'm1', name: 'a.png', when: '9月28日' }])
  })
  it('电脑不在线 ⇒ headline 不能说「都连上了」:并进最坏的严重度', () => {
    const s = { ...snap([src('a', 'ready')]), computers: [{ id: 'home', label: 'Mac', online: false, since: null, version: null }] }
    expect(connectionsView(s, NOW, 'en').headline).toEqual({ dot: 'bad', key: 'links.headlineOffline', n: 1 })
    // 来源本身就有红的 ⇒ 仍按来源的红说
    const s2 = { ...snap([src('a', 'not_loaded')]), computers: [{ id: 'home', label: 'Mac', online: false, since: null, version: null }] }
    expect(connectionsView(s2, NOW, 'en').headline).toEqual({ dot: 'bad', key: 'links.headlineBad', n: 1 })
    // 没有任何来源、电脑也不在线 ⇒ 红,不是「还在启动」
    const s3 = { ...snap([]), computers: [{ id: 'home', label: 'Mac', online: false, since: null, version: null }] }
    expect(connectionsView(s3, NOW, 'zh-Hans').headline).toEqual({ dot: 'bad', key: 'links.headlineOffline', n: 1 })
  })
  it('「电脑还在启动」只在 daemon 说 starting 时(终审 M3);别的不知道用中性措辞', () => {
    const unk = snap([src('wechat_history', 'unknown', null, 'wechat_history')])
    expect(connectionsView({ ...unk, starting: true }, NOW, 'zh-Hans').headline.key).toBe('links.headlineStarting')
    expect(connectionsView({ ...unk, starting: false }, NOW, 'zh-Hans').headline.key).toBe('links.headlineUnknown')
    expect(connectionsView(unk, NOW, 'zh-Hans').headline.key).toBe('links.headlineUnknown')
    expect(t('zh-Hans', 'links.headlineUnknown')).not.toContain('启动')
    expect(t('en', 'links.headlineUnknown')).not.toMatch(/start/i)
  })
  it('微信历史行的日期标成「最新消息」,不是同步时间(终审 M4)', () => {
    const v = connectionsView(snap([src('wechat_history', 'ready', new Date(2026, 8, 8, 12).getTime(), 'wechat_history')]), NOW, 'en')
    expect(v.sources[0]!.label).toBe('Latest message Sep 8')
  })
  it('页面是旧的(连不上电脑)⇒ 电脑那行不能还说「在线」(终审 M2)', () => {
    const v = connectionsView(snap([src('a', 'ready')]), NOW, 'zh-Hans', { stale: true })
    expect(v.computers[0]!.detail).not.toContain('在线 ·')
    expect(v.computers[0]!.detail).toBe('上次连上时在线')
    expect(connectionsView(snap([src('a', 'ready')]), NOW, 'en', { stale: true }).computers[0]!.detail).toBe('Online when last reached')
    expect(connectionsView(snap([src('a', 'ready')]), NOW, 'zh-Hans').computers[0]!.detail).toContain('在线 · 自')
  })
})

describe('capabilities in the connections view (2026-10-06)', () => {
  const snap = (caps: unknown[]) => ({ generatedAt: 1, sources: [], computers: [{ id: 'home', label: 'Mac', online: true, since: null, version: null }], recent: [], outputs: [], capabilities: caps }) as never
  it('needs_you leads the headline, rows are localized by code with params, actions become an on-computer hint', async () => {
    const { connectionsView } = await import('./connections')
    const v = connectionsView(snap([
      { id: 'disk', name: '完全磁盘访问', state: 'needs_you', code: 'disk.denied', reason: 'x', action: { label: 'Open System Settings', where: 'settings' } },
      { id: 'brain', name: '大脑', state: 'ok', code: 'brain.ok', params: { name: 'Claude' }, reason: 'y' },
      { id: 'phone', name: '手机', state: 'off', code: 'phone.relay_off', reason: 'z' },
    ]), 1, 'en')
    expect(v.headline).toMatchObject({ dot: 'bad', key: 'links.headlineNeedsYou', n: 1 })
    expect(v.capabilities.map(c => [c.name, c.dot])).toEqual([['Full Disk Access', 'bad'], ['Brain', 'ok'], ['Phone', 'unknown']])
    expect(v.capabilities[1]!.label).toBe('Using Claude.')
    expect(v.capabilities[0]!.action).toBe('On your computer: Open System Settings')
    expect(v.capabilities[1]!.action).toBeNull()
  })
  it.each([
    { code: 'brain.probe_fresh', state: 'ok', zh: '在用 Claude。刚探测过。', en: 'Using Claude. Connection just checked.' },
    { code: 'brain.probe_turn', state: 'ok', zh: '在用 Claude。已通过对话确认连接。', en: 'Using Claude. A reply confirmed the connection.' },
    { code: 'brain.probe_history', state: 'ok', zh: '在用 Claude。沿用上次的结果（{date}）。', en: 'Using Claude. Reusing the last check from {date}.' },
    { code: 'brain.probe_auth', state: 'needs_you', zh: 'Claude 拒绝了凭证，请检查账号或密钥。', en: 'Claude rejected the credentials. Check your account or key.' },
    { code: 'brain.probe_incompatible', state: 'needs_you', zh: 'Claude 的模型或客户端协议不兼容，请检查 CLI 版本或换一个模型。', en: 'Claude could not use this model or CLI protocol. Check the CLI version or switch models.' },
    { code: 'brain.probe_transient', state: 'fallback', zh: 'Claude 暂时忙不过来，稍后使用时会自动重试。', en: 'Claude is temporarily busy. CC will retry the next time you use it.' },
  ])('localizes $code on the connections page', ({ code, state, zh, en }) => {
    const at = new Date(2026, 9, 1, 12, 34).getTime()
    const params = { name: 'Claude', at, cause: 'server_error' }
    const data = snap([{ id: 'brain', name: '大脑', state, code, params, reason: 'daemon fallback' }])
    for (const [lang, expected] of [['zh-Hans', zh], ['en', en]] as const) {
      const formatted = new Date(at).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' })
      expect(connectionsPage({ data }, 'online', NOW, lang).view?.capabilities[0]).toMatchObject({
        dot: state === 'ok' ? 'ok' : state === 'needs_you' ? 'bad' : 'warn', label: expected.replace('{date}', formatted),
      })
    }
  })

  it('localizes a startup failure with its cause', () => {
    const data = snap([{ id: 'brain', name: '大脑', state: 'needs_you', code: 'brain.probe_incompatible', params: { name: 'Codex', startup: 'true' }, reason: 'daemon fallback' }])
    expect(connectionsPage({ data }, 'online', NOW, 'en').view?.capabilities[0]?.label)
      .toBe('Startup failed. Codex could not use this model or CLI protocol. Check the CLI version or switch models.')
    expect(connectionsPage({ data }, 'online', NOW, 'zh-Hans').view?.capabilities[0]?.label)
      .toBe('启动失败。Codex 的模型或客户端协议不兼容，请检查 CLI 版本或换一个模型。')
  })

  it('explains that the first Codex conversation will confirm the connection', () => {
    const data = snap([{ id: 'brain', name: '大脑', state: 'ok', code: 'brain.probe_awaiting_turn', params: { name: 'Codex' }, reason: 'daemon fallback' }])
    expect(connectionsPage({ data }, 'online', NOW, 'zh-Hans').view?.capabilities[0]?.label)
      .toBe('还没用过，第一次对话时确认。')
    expect(connectionsPage({ data }, 'online', NOW, 'en').view?.capabilities[0]?.label)
      .toBe('The first conversation will confirm the connection to Codex.')
  })

  it('shows quota exhaustion as needing owner attention in both languages', () => {
    const data = snap([{ id: 'brain', name: '大脑', state: 'needs_you', code: 'brain.probe_quota', params: { name: 'Claude' }, reason: 'daemon fallback' }])
    expect(connectionsPage({ data }, 'online', NOW, 'zh-Hans').view?.capabilities[0]).toMatchObject({
      dot: 'bad', label: 'Claude 额度用完了，等额度恢复或换一个脑子。',
    })
    expect(connectionsPage({ data }, 'online', NOW, 'en').view?.capabilities[0]).toMatchObject({
      dot: 'bad', label: 'Claude has run out of quota. Wait for it to reset or switch providers.',
    })
  })
  it('an unknown code from a newer daemon falls back to its own text; fallback-only shows the fallback headline', async () => {
    const { connectionsView } = await import('./connections')
    const v = connectionsView(snap([{ id: 'subsystem:new', name: '新东西', state: 'fallback', code: 'brand.new', reason: '原文', }]), 1, 'zh-Hans')
    expect(v.capabilities[0]).toMatchObject({ name: '新东西', label: '原文', dot: 'warn' })
    expect(v.headline).toMatchObject({ key: 'links.headlineFallback', n: 1 })
  })
  it('terminal agents row (2026-10-14): localized name / reason / action, the fix is a hint for the computer — even on a partly-connected ok row', async () => {
    const { connectionsView } = await import('./connections')
    const run = { label: '接上', where: 'desktop', run: 'cli_hooks_install' }
    const v = connectionsView(snap([
      { id: 'terminal', name: '终端里的 Claude Code / Codex', state: 'off', code: 'terminal.not_connected', params: { names: 'Claude Code / Codex' }, reason: 'x', action: run },
    ]), 1, 'en')
    expect(v.capabilities[0]).toMatchObject({ name: 'Terminal sessions', dot: 'unknown', action: 'On your computer: Connect' })
    expect(v.capabilities[0]!.label).toContain('Claude Code / Codex is installed but not connected')
    const zh = connectionsView(snap([
      { id: 'terminal', name: 'x', state: 'needs_you', code: 'terminal.stale', params: { names: 'Codex' }, reason: 'x', action: { ...run, label: '修复' } },
    ]), 1, 'zh-Hans')
    expect(zh.capabilities[0]).toMatchObject({ name: '终端里的会话', dot: 'bad', action: '在电脑上：修复' })
    const partial = connectionsView(snap([
      { id: 'terminal', name: 'x', state: 'ok', code: 'terminal.partial', params: { n: 3, names: 'Codex' }, reason: 'x', action: run },
      { id: 'terminal2', name: 'y', state: 'ok', code: 'terminal.ok', params: { n: 3 }, reason: 'y' },
    ]), 1, 'zh-Hans')
    expect(partial.capabilities[0]).toMatchObject({ label: '已接上，最近 7 天 3 个终端会话；Codex 还没接上。', action: '在电脑上：接上' })
    expect(partial.capabilities[1]!.action).toBeNull()
    // 中英文同一个意思:部分接上时按钮也只是「接上」/ Connect
    const partialEn = connectionsView(snap([{ id: 'terminal', name: 'x', state: 'ok', code: 'terminal.partial', params: { n: 3, names: 'Codex' }, reason: 'x', action: run }]), 1, 'en')
    expect(partialEn.capabilities[0]).toMatchObject({ action: 'On your computer: Connect' })
  })

  it('远端电脑带 own 时透传 own/online，演示模式与未带时保持原字段集合', () => {
    const withOwn = {
      generatedAt: NOW,
      sources: [],
      recent: [],
      outputs: [],
      computers: [
        { id: 'home', label: 'Mac', online: true, since: null, version: '1.8.18' },
        { id: 'hand:h1', label: 'Book', online: false, since: null, version: '1.8.18', own: true },
      ],
    }
    const v = connectionsView(withOwn, NOW, 'zh-Hans')
    expect(v.computers[0]).not.toHaveProperty('own')
    expect(v.computers[1]).toMatchObject({ id: 'hand:h1', own: true, online: false })
    const demo = connectionsView(withOwn, NOW, 'zh-Hans', { demo: true })
    expect(demo.computers[1]).not.toHaveProperty('own')
  })
})
