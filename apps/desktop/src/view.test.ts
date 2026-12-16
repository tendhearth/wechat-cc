import { describe, expect, it } from 'vitest'
import {
  doctorRows, pollAdvance, daemonStatusLine, escapeHtml,
  initialMode, isInstalledHand, afterScanTarget, dashboardHero, accountRows, formatRelativeTime,
  hasUsableProvider, providerReady,
  updateProbeLine, updateApplyLine, restartButtonState, deleteAccountConfirmCopy,
  UPDATE_REASON_COPY, modeBadge, conversationRows, diagnose, guardLine, guardRowVisible,
} from './view.js'

// Single source of truth for UpdateReason union — must stay in sync with
// the type alias in update.ts. Tested below to ensure UPDATE_REASON_COPY
// covers every reason the backend can emit.
const ALL_UPDATE_REASONS: string[] = [
  'dirty_tree', 'diverged', 'detached_head', 'fetch_failed',
  'pull_conflict', 'install_failed', 'bun_missing',
  'daemon_running_not_service', 'service_stop_failed', 'not_a_git_repo',
]

function fakeReport(overrides: Record<string, any> = {}): any {
  const base = {
    ready: false,
    stateDir: '~/.claude/channels/wechat',
    checks: {
      bun: { ok: true, path: '/usr/bin/bun' },
      git: { ok: true, path: '/usr/bin/git' },
      claude: { ok: true, path: '/usr/local/bin/claude' },
      codex: { ok: false, path: null },
      accounts: { ok: false, count: 0, items: [] },
      access: { ok: false, dmPolicy: 'allowlist', allowFromCount: 0 },
      provider: { ok: true, provider: 'claude', binaryPath: '/usr/local/bin/claude' },
      daemon: { alive: false, pid: null },
      service: { installed: true, kind: 'systemd-user' },
    },
  }
  return { ...base, ...overrides, checks: { ...base.checks, ...(overrides.checks ?? {}) } }
}

describe('afterScanTarget', () => {
  it('service installed + provider ok → dashboard (skip the install step)', () => {
    const r = fakeReport({ checks: { service: { installed: true, kind: 'systemd-user' }, provider: { ok: true, provider: 'claude', binaryPath: '/c' } } })
    expect(afterScanTarget(r)).toBe('dashboard')
  })
  it('service NOT installed → service step', () => {
    const r = fakeReport({ checks: { service: { installed: false, kind: 'systemd-user' }, provider: { ok: true, provider: 'claude', binaryPath: '/c' } } })
    expect(afterScanTarget(r)).toBe('service')
  })
  it('provider not ok → service step (even if service installed)', () => {
    const r = fakeReport({ checks: { service: { installed: true, kind: 'systemd-user' }, provider: { ok: false, provider: 'claude', binaryPath: null } } })
    expect(afterScanTarget(r)).toBe('service')
  })
  it('null/undefined report → service step (safe default)', () => {
    expect(afterScanTarget(null)).toBe('service')
    expect(afterScanTarget(undefined)).toBe('service')
  })
})

describe('doctorRows', () => {
  it('flattens checks into [name, {ok, path}] tuples in display order', () => {
    const rows = doctorRows({
      checks: {
        bun: { ok: true, path: '/opt/homebrew/bin/bun' },
        git: { ok: true, path: '/usr/bin/git' },
        claude: { ok: true, path: '/c' },
        codex: { ok: false, path: null },
        accounts: { ok: true, count: 1, items: [] },
        access: { ok: true, allowFromCount: 1 },
        provider: { ok: true, provider: 'claude' },
        daemon: { alive: false, pid: null },
      },
    })
    // @ts-expect-error untyped .js return value; will be fixed when view.js gets // @ts-check
    expect(rows.map((r: [string, unknown]) => r[0])).toEqual([
      'Bun', 'Git', 'Claude', 'Codex', '微信账号', 'Allowlist', 'AI 服务', 'CC',
    ])
    // toMatchObject — doctorRows now spreads the full check shape so
    // wizard.renderFixHint can see severity / fix metadata. Test only
    // cares about user-visible bits.
    expect(rows[4]![1]).toMatchObject({ ok: true, path: '1 个账号' })
    expect(rows[7]![1]).toEqual({ ok: false, path: '没在运行' })
  })

  it('appends Cursor row with composed path when checks.cursor is present', () => {
    const rows = doctorRows({
      checks: {
        bun: { ok: true, path: '' }, git: { ok: true, path: '' },
        claude: { ok: true, path: '/c' }, codex: { ok: true, path: '/x' },
        cursor: { ok: false, apiKeySet: false, sdkInstalled: true },
        accounts: { ok: true, count: 0, items: [] }, access: { ok: true, allowFromCount: 0 },
        provider: { ok: true, provider: 'claude' },
        daemon: { alive: false, pid: null },
      },
    })
    // @ts-expect-error untyped .js return value; will be fixed when view.js gets // @ts-check
    const cursorRow = rows.find((r: [string, unknown]) => r[0] === 'Cursor')
    expect(cursorRow).toBeDefined()
    expect(cursorRow![1]).toEqual({ ok: false, path: '缺少 CURSOR_API_KEY' })
  })

  it('Cursor row reports ready state when both legs satisfied', () => {
    const rows = doctorRows({
      checks: {
        bun: { ok: true, path: '' }, git: { ok: true, path: '' },
        claude: { ok: false, path: null }, codex: { ok: false, path: null },
        cursor: { ok: true, apiKeySet: true, sdkInstalled: true },
        accounts: { ok: true, count: 0, items: [] }, access: { ok: true, allowFromCount: 0 },
        provider: { ok: true, provider: 'cursor' },
        daemon: { alive: false, pid: null },
      },
    })
    // @ts-expect-error untyped .js return value; will be fixed when view.js gets // @ts-check
    const cursorRow = rows.find((r: [string, unknown]) => r[0] === 'Cursor')
    expect(cursorRow![1]).toEqual({ ok: true, path: 'SDK + API key 就绪' })
  })

  it('omits Cursor row entirely when checks.cursor is absent (backwards compat)', () => {
    const rows = doctorRows({
      checks: {
        bun: { ok: true, path: '' }, git: { ok: true, path: '' },
        claude: { ok: true, path: '/c' }, codex: { ok: true, path: '/x' },
        accounts: { ok: true, count: 0, items: [] }, access: { ok: true, allowFromCount: 0 },
        provider: { ok: true, provider: 'claude' },
        daemon: { alive: false, pid: null },
      },
    })
    // @ts-expect-error untyped .js return value; will be fixed when view.js gets // @ts-check
    expect(rows.find((r: [string, unknown]) => r[0] === 'Cursor')).toBeUndefined()
  })

  it('shows live pid in CC row when alive', () => {
    const rows = doctorRows({
      checks: {
        bun: { ok: true, path: '' }, git: { ok: true, path: '' }, claude: { ok: true, path: '' }, codex: { ok: true, path: '' },
        accounts: { ok: true, count: 0, items: [] }, access: { ok: true, allowFromCount: 0 },
        provider: { ok: true, provider: 'claude' },
        daemon: { alive: true, pid: 4321 },
      },
    })
    expect(rows[7]![1]).toEqual({ ok: true, path: 'pid 4321' })
  })

  // Compiled-bundle mode: the .msi/.dmg sidecar carries its own bun runtime
  // and doesn't shell out to git, so showing those rows leaks a dev-mode
  // concern (and gives Win 小白 a Unix-only `curl | bash` install command).
  // Filter them out — wizard's first screen should only surface what the
  // end-user can actually act on.
  it('compiled-bundle: drops Bun + Git rows entirely', () => {
    const rows = doctorRows({
      runtime: 'compiled-bundle',
      checks: {
        bun: { ok: true, path: null },  // synthesized true in bundle mode
        git: { ok: true, path: null },
        claude: { ok: false, path: null },
        codex: { ok: false, path: null },
        accounts: { ok: false, count: 0, items: [] },
        access: { ok: false, allowFromCount: 0 },
        provider: { ok: false, provider: 'claude' },
        daemon: { alive: false, pid: null },
      },
    })
    // @ts-expect-error untyped .js return value; will be fixed when view.js gets // @ts-check
    expect(rows.map((r: [string, unknown]) => r[0])).toEqual([
      'Claude', 'Codex', '微信账号', 'Allowlist', 'AI 服务', 'CC',
    ])
  })
})

describe('pollAdvance', () => {
  it('wait → no UI change', () => {
    expect(pollAdvance({}, { status: 'wait' })).toEqual({ stopTimer: false })
  })
  it('scaned → updates copy, keeps polling', () => {
    expect(pollAdvance({}, { status: 'scaned' })).toMatchObject({
      stopTimer: false, qrTitle: '手机确认', continueEnabled: false,
    })
  })
  it('scaned_but_redirect → carries baseUrl forward', () => {
    expect(pollAdvance({}, { status: 'scaned_but_redirect', baseUrl: 'https://x' })).toEqual({
      stopTimer: false, currentBaseUrl: 'https://x',
    })
  })
  it('confirmed first → "连接成功" / "可以开始用了。"', () => {
    expect(pollAdvance({}, { status: 'confirmed', accountId: 'bot-1', userId: 'u-1', scenario: 'first' })).toMatchObject({
      stopTimer: true, qrTitle: '连接成功', qrMessage: '可以开始用了。', continueEnabled: true,
    })
  })
  it('confirmed reconnect → "重新连接成功"', () => {
    expect(pollAdvance({}, { status: 'confirmed', accountId: 'bot-1', userId: 'u-1', scenario: 'reconnect' })).toMatchObject({
      stopTimer: true, qrTitle: '重新连接成功', continueEnabled: true,
    })
    expect(pollAdvance({}, { status: 'confirmed', accountId: 'bot-1', userId: 'u-1', scenario: 'reconnect' }).qrMessage)
      .toContain('记忆和对话')
  })
  it('confirmed redundant → "已是连接状态" + reassurance', () => {
    expect(pollAdvance({}, { status: 'confirmed', accountId: 'bot-1', userId: 'u-1', scenario: 'redundant' })).toMatchObject({
      stopTimer: true, qrTitle: '已是连接状态', continueEnabled: true,
    })
    expect(pollAdvance({}, { status: 'confirmed', accountId: 'bot-1', userId: 'u-1', scenario: 'redundant' }).qrMessage)
      .toContain('原对话不受影响')
  })
  it('confirmed new_account → "切换到新账号"', () => {
    expect(pollAdvance({}, { status: 'confirmed', accountId: 'bot-2', userId: 'u-2', scenario: 'new_account' })).toMatchObject({
      stopTimer: true, qrTitle: '切换到新账号', continueEnabled: true,
    })
    expect(pollAdvance({}, { status: 'confirmed', accountId: 'bot-2', userId: 'u-2', scenario: 'new_account' }).qrMessage)
      .toContain('原账号的记忆保留在本地')
  })
  it('confirmed missing scenario → defensive fallback to first-scan copy', () => {
    // Old daemon + new desktop pairing — scenario field absent. Wizard
    // should still render usable copy rather than crash on undefined.
    expect(pollAdvance({}, { status: 'confirmed', accountId: 'bot-1', userId: 'u-1' })).toMatchObject({
      stopTimer: true, qrTitle: '连接成功', continueEnabled: true,
    })
  })
  it('expired → stops timer + tells user to refresh', () => {
    expect(pollAdvance({}, { status: 'expired' })).toMatchObject({
      stopTimer: true, qrTitle: '二维码过期', continueEnabled: false,
    })
  })
})

describe('daemonStatusLine', () => {
  it('bad class + CC 没在运行 when daemon dead (没跑 = 没连上 = 红,不默认绿)', () => {
    expect(daemonStatusLine({ alive: false, pid: null })).toEqual({ cls: 'bad', text: 'CC 没在运行' })
  })
  it('ok class + CC 在家 · 运行中 when daemon alive', () => {
    expect(daemonStatusLine({ alive: true, pid: 99 })).toEqual({ cls: 'ok', text: 'CC 在家 · 运行中' })
  })
})

describe('escapeHtml', () => {
  it('escapes the standard XSS vector chars', () => {
    expect(escapeHtml(`<script>alert("x")</script>`)).toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;')
  })
})

describe('restartButtonState', () => {
  it('service installed → restart action with default label', () => {
    const choice = restartButtonState(
      { alive: false, pid: null },
      { installed: true, kind: 'systemd-user' },
    )
    expect(choice.action).toBe('restart')
    expect(choice.label).toBe('重启 CC')
    expect(choice.helper).toBeNull()
  })

  it('service missing + daemon alive (foreground source-mode) → install action with PID hint', () => {
    const choice = restartButtonState(
      { alive: true, pid: 691574 },
      { installed: false, kind: 'systemd-user' },
    )
    expect(choice.action).toBe('install')
    expect(choice.label).toBe('去安装服务')
    expect(choice.helper).toContain('691574')
  })

  it('service missing + daemon dead → install action pointing at wizard', () => {
    const choice = restartButtonState(
      { alive: false, pid: null },
      { installed: false, kind: 'launchagent' },
    )
    expect(choice.action).toBe('install')
    expect(choice.label).toBe('去设置向导')
    expect(choice.helper).toContain('设置向导')
  })

  it('service field undefined → treated as missing (defensive default)', () => {
    expect(restartButtonState({ alive: false, pid: null }, undefined).action).toBe('install')
    expect(restartButtonState({ alive: false, pid: null }, null).action).toBe('install')
  })
})

describe('deleteAccountConfirmCopy', () => {
  it('service installed → restart-daemon hint', () => {
    expect(deleteAccountConfirmCopy('丸子', { installed: true, kind: 'systemd-user' }))
      .toBe('已删除 丸子 · 重启 CC 生效')
  })

  it('service missing → wizard-service hint', () => {
    expect(deleteAccountConfirmCopy('丸子', { installed: false, kind: 'systemd-user' }))
      .toContain('设置向导')
  })

  it('service undefined → safe default (treated as missing)', () => {
    expect(deleteAccountConfirmCopy('丸子', undefined)).toContain('设置向导')
  })
})

describe('initialMode', () => {
  it('已装服务的手不用绑微信，也不用先选执行者', () => {
    const r = fakeReport({ hand: {}, checks: { provider: { ok: false } } })
    expect(initialMode(r)).toEqual({ mode: 'dashboard' })
    expect(isInstalledHand(r)).toBe(true)
  })
  it('没装服务的手仍走向导，普通电脑也不显示手的提示', () => {
    const r = fakeReport({ hand: { brain: 'id' }, checks: { service: { installed: false } } })
    expect(initialMode(r).mode).toBe('wizard')
    expect(isInstalledHand(r)).toBe(false)
    expect(isInstalledHand(fakeReport())).toBe(false)
  })

  it('recognizes Cursor and Gemini as available providers without installed Claude or Codex',()=>{
    for(const provider of ['cursor','gemini']){
      const r=fakeReport({runtime:'compiled-bundle',checks:{claude:{ok:false},codex:{ok:false},[provider]:{ok:true},provider:{ok:true,provider},accounts:{count:0}}})
      expect(initialMode(r)).toEqual({mode:'wizard',step:'provider'})
    }
  })
  it('keeps a configured API service usable when CLI agents are absent',()=>{
    const r=fakeReport({runtime:'compiled-bundle',checks:{claude:{ok:false},codex:{ok:false},provider:{ok:true,provider:'openai'},accounts:{count:0}}})
    expect(hasUsableProvider(r)).toBe(true)
    expect(providerReady(r,'openai')).toBe(true)
    expect(initialMode(r)).toEqual({mode:'wizard',step:'wechat'})
  })
  it('routes to dashboard when an account is bound and provider is ok', () => {
    expect(initialMode(fakeReport({ checks: { accounts: { ok: true, count: 1, items: [] } } })))
      .toEqual({ mode: 'dashboard' })
  })
  it('parks at doctor step if bun missing', () => {
    expect(initialMode(fakeReport({ checks: { bun: { ok: false, path: null } } })))
      .toEqual({ mode: 'wizard', step: 'doctor' })
  })
  it('offers AI choice if selected provider is missing but another provider is available', () => {
    expect(initialMode(fakeReport({ checks: { provider: { ok: false, provider: 'claude', binaryPath: null } } })))
      .toEqual({ mode: 'wizard', step: 'provider' })
  })
  it('parks at doctor step if no agent provider is installed', () => {
    expect(initialMode(fakeReport({
      checks: {
        claude: { ok: false, path: null },
        codex: { ok: false, path: null },
        provider: { ok: false, provider: 'claude', binaryPath: null },
      },
    }))).toEqual({ mode: 'wizard', step: 'doctor' })
  })
  it('offers AI choice if no accounts yet', () => {
    expect(initialMode(fakeReport()))
      .toEqual({ mode: 'wizard', step: 'provider' })
  })

  it('parks at service step when account is bound but service install never ran', () => {
    // The "happy half-finish" state: user completed `bind WeChat` and the
    // account is recorded, but `install service` failed (Windows
    // schtasks access-denied, etc.) and no service unit / scheduled
    // task is registered. Without this branch the dashboard appears
    // with a stopped daemon and no obvious next step.
    expect(initialMode(fakeReport({
      checks: {
        accounts: { ok: true, count: 1, items: [] },
        service: { installed: false, kind: 'scheduled-task' },
      },
    }))).toEqual({ mode: 'wizard', step: 'service' })
  })

  // Bundle mode: bun/git missing must NOT route to doctor — the sidecar
  // doesn't need them. The user should land where the actual missing
  // piece is (provider/wechat/service). This was a real bug — Win 小白
  // got stuck on the env-check screen forever even though their .msi
  // would have worked.
  it('compiled-bundle: bun missing does NOT park at doctor', () => {
    expect(initialMode(fakeReport({
      runtime: 'compiled-bundle',
      checks: { bun: { ok: false, path: null } },
    }))).toEqual({ mode: 'wizard', step: 'provider' })
  })

  it('compiled-bundle: git missing does NOT park at doctor', () => {
    expect(initialMode(fakeReport({
      runtime: 'compiled-bundle',
      checks: { git: { ok: false, path: null } },
    }))).toEqual({ mode: 'wizard', step: 'provider' })
  })
})

describe('dashboardHero 3-state', () => {
  it('daemon alive + accounts, no expiry → connected', () => {
    const h = dashboardHero({ daemonAlive: true, accountCount: 1, expiredCount: 0 })
    expect(h.state).toBe('connected')
    expect(h.tone).toBe('ok')
    expect(h).toMatchObject({ headline: '微信已连接', meta: '这台电脑在替 CC 收发微信' })
  })
  it('bound account but daemon NOT alive → recovering (was falsely "connected")', () => {
    const h = dashboardHero({ daemonAlive: false, accountCount: 1, expiredCount: 0 })
    expect(h.state).toBe('recovering')
    expect(h.tone).not.toBe('ok')
  })
  it('expired account → taken_over regardless of daemon', () => {
    const h = dashboardHero({ daemonAlive: true, accountCount: 1, expiredCount: 1 })
    expect(h.state).toBe('taken_over')
  })
  it('probe verdict taken_over wins even with no expiry recorded yet', () => {
    const h = dashboardHero({ daemonAlive: true, accountCount: 1, expiredCount: 0, lastProbe: { state: 'taken_over' } })
    expect(h.state).toBe('taken_over')
  })
  it('probe verdict connected promotes a daemon-down machine', () => {
    const h = dashboardHero({ daemonAlive: false, accountCount: 1, expiredCount: 0, lastProbe: { state: 'connected' } })
    expect(h.state).toBe('connected')
  })
})

describe('accountRows', () => {
  it('uses friendly name from user_names.json when present', () => {
    const rows = accountRows(
      [{ id: 'abc-im-bot', botId: 'abc@im.bot', userId: 'u@x', baseUrl: '' }],
      { 'u@x': '旺仔' }
    )
    expect(rows[0].name).toBe('旺仔')
  })
  it('falls back to short bot id (dir name minus -im-bot) when no friendly name', () => {
    const rows = accountRows([{ id: 'abc-im-bot', botId: 'abc@im.bot', userId: 'u@x', baseUrl: '' }])
    expect(rows[0].name).toBe('abc')
  })
  it('returns empty array when no accounts bound', () => {
    expect(accountRows([])).toEqual([])
  })
  it('marks rows whose botId appears in expiredBots as warn + 已过期', () => {
    const rows = accountRows(
      [
        { id: 'live-im-bot', botId: 'live@im.bot', userId: 'u1', baseUrl: '' },
        { id: 'dead-im-bot', botId: 'dead@im.bot', userId: 'u2', baseUrl: '' },
      ],
      {},
      [{ botId: 'dead-im-bot', firstSeenExpiredAt: '2026-04-26T00:00:00Z' }],
      [],
      Date.parse('2026-04-26T03:30:00Z'),
    )
    expect(rows[0]!.badge).toEqual({ tone: 'ok', label: 'active' })
    expect(rows[1]!.expired).toBe(true)
    expect(rows[1]!.badge.tone).toBe('warn')
    expect(rows[1]!.badge.label).toMatch(/已过期/)
    expect(rows[1]!.badge.label).toMatch(/3 小时前/)
  })

  it('without admins param all rows have isAdmin=false and preserve original order', () => {
    const items = [
      { id: 'a-im-bot', botId: 'a@im.bot', userId: 'uA', baseUrl: '' },
      { id: 'b-im-bot', botId: 'b@im.bot', userId: 'uB', baseUrl: '' },
      { id: 'c-im-bot', botId: 'c@im.bot', userId: 'uC', baseUrl: '' },
    ]
    const rows = accountRows(items)
    expect(rows.every((r: any) => r.isAdmin === false)).toBe(true)
    expect(rows.map((r: any) => r.id)).toEqual(['a-im-bot', 'b-im-bot', 'c-im-bot'])
  })

  it('admin userId floats to top; isAdmin is set correctly', () => {
    const items = [
      { id: 'b-im-bot', botId: 'b@im.bot', userId: 'uB', baseUrl: '' },
      { id: 'a-im-bot', botId: 'a@im.bot', userId: 'uA', baseUrl: '' },
      { id: 'c-im-bot', botId: 'c@im.bot', userId: 'uC', baseUrl: '' },
    ]
    const rows = accountRows(items, {}, [], ['uA'])
    expect(rows[0]!.id).toBe('a-im-bot')
    expect(rows[0]!.isAdmin).toBe(true)
    expect(rows[1]!.isAdmin).toBe(false)
    expect(rows[2]!.isAdmin).toBe(false)
    // non-admin rows preserve relative original order: B before C
    expect(rows[1]!.id).toBe('b-im-bot')
    expect(rows[2]!.id).toBe('c-im-bot')
  })

  it('multiple admins all float to top (stable within group)', () => {
    const items = [
      { id: 'c-im-bot', botId: 'c@im.bot', userId: 'uC', baseUrl: '' },
      { id: 'a-im-bot', botId: 'a@im.bot', userId: 'uA', baseUrl: '' },
      { id: 'b-im-bot', botId: 'b@im.bot', userId: 'uB', baseUrl: '' },
      { id: 'd-im-bot', botId: 'd@im.bot', userId: 'uD', baseUrl: '' },
    ]
    const rows = accountRows(items, {}, [], ['uA', 'uC'])
    expect(rows[0]!.isAdmin).toBe(true)
    expect(rows[1]!.isAdmin).toBe(true)
    // non-admins follow
    expect(rows[2]!.isAdmin).toBe(false)
    expect(rows[3]!.isAdmin).toBe(false)
    // admin group stable: C was before A in original → C first
    expect(rows[0]!.id).toBe('c-im-bot')
    expect(rows[1]!.id).toBe('a-im-bot')
    // non-admin group stable: B was before D → B first
    expect(rows[2]!.id).toBe('b-im-bot')
    expect(rows[3]!.id).toBe('d-im-bot')
  })

  it('admin userId not in items — no row marked admin, original order preserved', () => {
    const items = [
      { id: 'x-im-bot', botId: 'x@im.bot', userId: 'uX', baseUrl: '' },
      { id: 'y-im-bot', botId: 'y@im.bot', userId: 'uY', baseUrl: '' },
    ]
    const rows = accountRows(items, {}, [], ['uZ'])
    expect(rows.every((r: any) => r.isAdmin === false)).toBe(true)
    expect(rows.map((r: any) => r.id)).toEqual(['x-im-bot', 'y-im-bot'])
  })

  it('exposes userId on each row', () => {
    const rows = accountRows([{ id: 'a-im-bot', botId: 'a@im.bot', userId: 'theUserId', baseUrl: '' }])
    expect(rows[0]!.userId).toBe('theUserId')
  })
})

describe('formatRelativeTime', () => {
  const NOW = Date.parse('2026-04-26T12:00:00Z')
  it('< 60s → 刚刚', () => {
    expect(formatRelativeTime('2026-04-26T11:59:30Z', NOW)).toBe('刚刚')
  })
  it('< 60m → minutes', () => {
    expect(formatRelativeTime('2026-04-26T11:45:00Z', NOW)).toBe('15 分钟前')
  })
  it('< 24h → hours', () => {
    expect(formatRelativeTime('2026-04-26T08:00:00Z', NOW)).toBe('4 小时前')
  })
  it('>= 24h → days', () => {
    expect(formatRelativeTime('2026-04-23T12:00:00Z', NOW)).toBe('3 天前')
  })
})

describe('modeBadge', () => {
  it('solo → label "Solo" + provider in detail', () => {
    expect(modeBadge({ kind: 'solo', provider: 'claude' })).toEqual({
      label: 'Solo', detail: 'claude', tone: 'solo',
    })
  })
  it('parallel → label "Parallel" + providers joined', () => {
    expect(modeBadge({ kind: 'parallel', providers: ['claude', 'codex'] })).toEqual({
      label: 'Parallel', detail: 'claude + codex', tone: 'parallel',
    })
  })
  it('primary_tool → label "Primary" + primary (tool: secondary)', () => {
    expect(modeBadge({ kind: 'primary_tool', primary: 'claude', secondary: 'codex' })).toEqual({
      label: 'Primary', detail: 'claude (tool: codex)', tone: 'primary',
    })
  })
  it('chatroom → label "Chatroom" + a ↔ b', () => {
    expect(modeBadge({ kind: 'chatroom', providers: ['claude', 'codex'] })).toEqual({
      label: 'Chatroom', detail: 'claude ↔ codex', tone: 'chatroom',
    })
  })
  it('handles legacy/partial shapes without crashing', () => {
    expect(modeBadge(null).label).toBe('—')
    expect(modeBadge(undefined).label).toBe('—')
    expect(modeBadge({ kind: 'solo' }).detail).toBe('—')           // no provider
    expect(modeBadge({ kind: 'parallel' }).detail).toBe('—')       // no providers list
    expect(modeBadge({ kind: 'unknown_future' }).label).toBe('unknown_future')
  })
})

describe('conversationRows', () => {
  it('maps conversations[] → {chatId, name, badge} sorted by tone then chat_id', () => {
    const rows = conversationRows([
      { chat_id: 'c2', user_name: 'Bob', mode: { kind: 'solo', provider: 'codex' } },
      { chat_id: 'c1', user_name: 'Alice', mode: { kind: 'chatroom', providers: ['claude', 'codex'] } },
      { chat_id: 'c3', user_name: null,  mode: { kind: 'solo', provider: 'claude' } },
    ])
    // Sort by tone (chatroom < solo) then chat_id ascending.
    expect(rows.map((r: { chatId: string }) => r.chatId)).toEqual(['c1', 'c2', 'c3'])
    // Falls back to chat_id when user_name is null.
    expect(rows[2]!).toMatchObject({ chatId: 'c3', name: 'c3' })
    expect(rows[0]!.badge.tone).toBe('chatroom')
  })
  it('returns [] for empty / non-array input', () => {
    expect(conversationRows([])).toEqual([])
    expect(conversationRows(undefined as unknown as never[])).toEqual([])
    expect(conversationRows(null as unknown as never[])).toEqual([])
  })
})

describe('updateProbeLine', () => {
  it('clean + behind=3 → info tone with sha→sha and lockfile note', () => {
    const line = updateProbeLine({
      ok: true, mode: 'check', currentCommit: 'aaaaaaa1234', latestCommit: 'bbbbbbb5678',
      behind: 3, aheadOfRemote: 0, lockfileWillChange: true, dirty: false, dirtyFiles: [], updateAvailable: true,
    })
    expect(line.tone).toBe('info')
    expect(line.headline).toContain('3 commits')
    expect(line.headline).toContain('依赖更新')
    expect(line.body).toContain('aaaaaaa')
    expect(line.body).toContain('bbbbbbb')
  })

  it('up to date → ok tone', () => {
    const line = updateProbeLine({
      ok: true, mode: 'check', currentCommit: 'abcdef0', latestCommit: 'abcdef0',
      behind: 0, aheadOfRemote: 0, lockfileWillChange: false, dirty: false, dirtyFiles: [], updateAvailable: false,
    })
    expect(line.tone).toBe('ok')
    expect(line.headline).toContain('已是最新')
  })

  it('dirty tree → warn tone with file count', () => {
    const line = updateProbeLine({
      ok: true, mode: 'check', currentCommit: 'abcdef0', latestCommit: 'fedcba9',
      behind: 1, aheadOfRemote: 0, lockfileWillChange: false, dirty: true, dirtyFiles: ['cli.ts', 'README.md'], updateAvailable: true,
    })
    expect(line.tone).toBe('warn')
    expect(line.headline).toContain('未提交')
    expect(line.body).toContain('2')
  })

  it('aheadOfRemote > 0 → warn tone (would diverge)', () => {
    const line = updateProbeLine({
      ok: true, mode: 'check', currentCommit: 'abc', latestCommit: 'def',
      behind: 0, aheadOfRemote: 5, lockfileWillChange: false, dirty: false, dirtyFiles: [], updateAvailable: false,
    })
    expect(line.tone).toBe('warn')
    expect(line.headline).toContain('领先')
    expect(line.headline).toContain('5')
  })

  it('fetch_failed (generic network) → bad tone', () => {
    const line = updateProbeLine({ ok: false, mode: 'check', reason: 'fetch_failed', message: 'network unreachable' })
    expect(line.tone).toBe('bad')
    expect(line.headline).toContain('检查失败')
  })

  it('not_a_git_repo (desktop bundle short-circuit) → hide tone', () => {
    const line = updateProbeLine({
      ok: false, mode: 'check', reason: 'not_a_git_repo',
      message: 'no git repo at this binary\'s location',
      details: { repoRoot: '/Applications/wechat-cc.app/Contents/MacOS' },
    })
    expect(line.tone).toBe('hide')
  })

  it('null/undefined probe → warn placeholder', () => {
    expect(updateProbeLine(null).tone).toBe('warn')
    expect(updateProbeLine(undefined).tone).toBe('warn')
  })
})

describe('updateApplyLine', () => {
  it('happy path with restart → ok tone', () => {
    const line = updateApplyLine({
      ok: true, mode: 'apply', fromCommit: 'aaaaaaa1', toCommit: 'bbbbbbb2',
      lockfileChanged: true, installRan: true, daemonAction: 'restarted', elapsedMs: 8000,
    })
    expect(line.tone).toBe('ok')
    expect(line.headline).toContain('aaaaaaa')
    expect(line.headline).toContain('bbbbbbb')
    expect(line.body).toContain('依赖')
  })

  it('restart_failed → warn tone with manual recovery hint', () => {
    const line = updateApplyLine({
      ok: true, mode: 'apply', fromCommit: 'a', toCommit: 'b',
      lockfileChanged: false, installRan: false, daemonAction: 'restart_failed', elapsedMs: 0,
    })
    expect(line.tone).toBe('warn')
    expect(line.body).toContain('手动重启')
  })

  it('daemonAction=noop on success → ok tone, no restart text', () => {
    const line = updateApplyLine({
      ok: true, mode: 'apply', fromCommit: 'a', toCommit: 'b',
      lockfileChanged: false, installRan: false, daemonAction: 'noop', elapsedMs: 0,
    })
    expect(line.tone).toBe('ok')
    expect(line.body).toContain('没有重启')
  })

  it('dirty_tree reject → warn tone with file list (truncated)', () => {
    const line = updateApplyLine({
      ok: false, mode: 'apply', reason: 'dirty_tree',
      message: 'working tree has uncommitted changes',
      details: { dirtyFiles: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'] },
    })
    expect(line.tone).toBe('warn')
    expect(line.body).toContain('a.ts')
    expect(line.body).toContain('5 个')
  })

  it('diverged reject → warn tone', () => {
    const line = updateApplyLine({ ok: false, mode: 'apply', reason: 'diverged', message: 'x' })
    expect(line.tone).toBe('warn')
    expect(line.headline).toContain('领先')
  })

  it('daemon_running_not_service reject → bad tone with Ctrl+C hint', () => {
    const line = updateApplyLine({ ok: false, mode: 'apply', reason: 'daemon_running_not_service', message: 'x' })
    expect(line.tone).toBe('bad')
    expect(line.body).toContain('Ctrl+C')
  })

  it('all 9 reasons map to a non-default headline', () => {
    const reasons = [
      'dirty_tree', 'diverged', 'detached_head', 'fetch_failed',
      'pull_conflict', 'install_failed', 'bun_missing',
      'daemon_running_not_service', 'service_stop_failed',
    ]
    for (const reason of reasons) {
      const line = updateApplyLine({ ok: false, mode: 'apply', reason, message: 'x' })
      expect(line.headline).not.toBe('升级失败')  // generic fallback
      expect(['warn', 'bad']).toContain(line.tone)
    }
  })
})

describe('UPDATE_REASON_COPY drift protection', () => {
  it('every UpdateReason has a row in the copy table', () => {
    const tableKeys = Object.keys(UPDATE_REASON_COPY).sort()
    expect(tableKeys).toEqual([...ALL_UPDATE_REASONS].sort())
  })

  it('every row has severity ∈ {warn, bad, hide} and a body fn', () => {
    for (const [reason, row] of Object.entries(UPDATE_REASON_COPY) as Array<[string, { severity: string; label: string; body: (d?: Record<string, unknown>) => string }]>) {
      expect(['warn', 'bad', 'hide']).toContain(row.severity)
      expect(typeof row.body).toBe('function')
      // Smoke-call body() with empty details — must return a string,
      // never throw or return undefined.
      const text = row.body({})
      expect(typeof text).toBe('string')
      // hide rows return empty body; non-hide rows must have non-empty.
      if (row.severity !== 'hide') {
        expect(text.length).toBeGreaterThan(0)
        expect(row.label.length).toBeGreaterThan(0)
      }
    }
  })

  it('updateProbeLine and updateApplyLine agree on severity for every reason', () => {
    // Both view-models must emit the same tone for hide rows (suppressing
    // the card) and the same warn/bad split for everything else. This is
    // the contract the refactor was supposed to enforce.
    for (const reason of ALL_UPDATE_REASONS) {
      const probe = updateProbeLine({ ok: false, mode: 'check', reason, message: 'x' })
      const apply = updateApplyLine({ ok: false, mode: 'apply', reason, message: 'x' })
      if (probe.tone === 'hide') expect(apply.tone).toBe('hide')
      if (apply.tone === 'hide') expect(probe.tone).toBe('hide')
    }
  })
})

describe('diagnose', () => {
  // ── helpers ──────────────────────────────────────────────────────────
  // Build a "fully healthy" report: daemon alive, service installed,
  // provider ok, 1 account, access allowlist populated.
  function healthyReport(overrides: Record<string, any> = {}): any {
    return fakeReport({
      expiredBots: [],
      checks: {
        daemon: { alive: true, pid: 1234 },
        service: { installed: true, kind: 'systemd-user' },
        provider: { ok: true, provider: 'claude', binaryPath: '/usr/local/bin/claude' },
        claude: { ok: true, path: '/usr/local/bin/claude' },
        accounts: { ok: true, count: 1, items: [{ id: 'bot-im-bot', userId: 'u1' }] },
        access: { ok: true, dmPolicy: 'allowlist', allowFromCount: 1 },
        ...(overrides.checks ?? {}),
      },
      ...(overrides.expiredBots !== undefined ? { expiredBots: overrides.expiredBots } : {}),
    })
  }

  // ── T1.1 — one test per code 0–8 ─────────────────────────────────────
  describe('code rows', () => {
    it('code 0 — all-green: daemon alive + no issues', () => {
      const result = diagnose({
        report: healthyReport(),
        healthOk: true,
        lastError: null,
      })
      expect(result.code).toBe(0)
      expect((result.primary.action as any).kind).toBe('auto-dismiss')
    })

    it('code 1 — daemon dead + service installed + pid non-null (crashed/OOM)', () => {
      const result = diagnose({
        report: healthyReport({
          checks: {
            daemon: { alive: false, pid: 5678 },
            service: { installed: true, kind: 'systemd-user' },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).toBe(1)
      expect(result.title).toBe('后台服务挂了')
      expect(result.hint).toBe('CC 意外退出了。日志里可能有线索，例如内存不足、程序崩溃或留下的 pid 文件。')
      expect(result.secondary).toBeDefined()
      expect((result.secondary!.action as any).kind).toBe('open-logs')
      expect((result.primary.action as any).kind).toBe('run-restart-sequence')
    })

    it('code 2 — daemon dead + service installed + pid null (never started)', () => {
      const result = diagnose({
        report: healthyReport({
          checks: {
            daemon: { alive: false, pid: null },
            service: { installed: true, kind: 'systemd-user' },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).toBe(2)
      expect(result.secondary).toBeDefined()
      expect((result.secondary!.action as any).kind).toBe('open-logs')
      expect((result.primary.action as any).kind).toBe('run-restart-sequence')
    })

    it('code 3 — service not installed', () => {
      const result = diagnose({
        report: healthyReport({
          checks: {
            daemon: { alive: false, pid: null },
            service: { installed: false, kind: 'systemd-user' },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).toBe(3)
      expect((result.primary.action as any).kind).toBe('route-to-wizard')
      expect((result.primary.action as any).step).toBe('service')
    })

    it('code 4 — provider hard-missing (daemon alive, active provider binary absent)', () => {
      const result = diagnose({
        report: healthyReport({
          checks: {
            claude: { ok: false, path: null, severity: 'hard', fix: { command: 'npm install -g @anthropic-ai/claude-code' } },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).toBe(4)
      expect((result.primary.action as any).kind).toBe('show-fix')
    })

    it('code 5 — accounts count = 0 (no account bound)', () => {
      const result = diagnose({
        report: healthyReport({
          checks: {
            accounts: { ok: false, count: 0, items: [] },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).toBe(5)
      expect((result.primary.action as any).kind).toBe('route-to-wizard')
      expect((result.primary.action as any).step).toBe('wechat')
    })

    it('code 5 — expiredBots non-empty (account expired)', () => {
      const result = diagnose({
        report: healthyReport({
          expiredBots: [{ botId: 'bot-im-bot', firstSeenExpiredAt: '2026-05-01T00:00:00Z' }],
        }),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).toBe(5)
      expect(result.hint).toMatch(/过期/)
    })

    it('code 6 — allowlist empty (accounts present but no allowed users)', () => {
      const result = diagnose({
        report: healthyReport({
          checks: {
            access: { ok: false, dmPolicy: 'allowlist', allowFromCount: 0 },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).toBe(6)
      expect((result.primary.action as any).kind).toBe('route-to-settings')
      expect((result.primary.action as any).section).toBe('access')
    })

    it('code 7 — lastError non-null AND healthOk=true (dashboard stuck)', () => {
      const result = diagnose({
        report: healthyReport(),
        healthOk: true,
        lastError: new Error('poll failed'),
      })
      expect(result.code).toBe(7)
      expect((result.primary.action as any).kind).toBe('restart-dashboard')
    })

    it('code 8 — Windows + pid unchanged after restart attempt', () => {
      const result = diagnose({
        report: healthyReport({
          checks: {
            daemon: { alive: false, pid: 9999 },
            service: { installed: true, kind: 'scheduled-task' },
          },
        }),
        healthOk: null,
        lastError: null,
        lastRestart: { pidUnchanged: true },
        platform: 'win32',
      })
      expect(result.code).toBe(8)
      expect((result.primary.action as any).kind).toBe('show-platform-hint')
      expect((result.primary.action as any).platform).toBe('win32')
      expect(result.secondary).toBeUndefined()
    })
  })

  // ── T1.2 — priority ordering ──────────────────────────────────────────
  describe('priority ordering', () => {
    it('code 8 (win pid-unchanged) takes priority over code 1 (daemon dead)', () => {
      // Both conditions satisfied: daemon dead+pid≠null+service-installed (code 1)
      // AND lastRestart.pidUnchanged=true on win32 (code 8).
      // Code 8 must win.
      const result = diagnose({
        report: healthyReport({
          checks: {
            daemon: { alive: false, pid: 9999 },
            service: { installed: true, kind: 'scheduled-task' },
          },
        }),
        healthOk: null,
        lastError: null,
        lastRestart: { pidUnchanged: true },
        platform: 'win32',
      })
      expect(result.code).toBe(8)
    })

    it('code 7 (frontend stuck) takes priority over provider/access issues', () => {
      // lastError set + healthOk=true should return code 7 even if provider
      // is soft-missing and access is empty — frontend-stuck is "rarest but
      // most misleading" and must be surfaced first so user doesn't chase
      // phantom provider issues when the real problem is the dashboard poll.
      const result = diagnose({
        report: healthyReport({
          checks: {
            claude: { ok: false, path: null, severity: 'hard', fix: { command: 'npm install -g @anthropic-ai/claude-code' } },
            access: { ok: false, dmPolicy: 'allowlist', allowFromCount: 0 },
          },
        }),
        healthOk: true,
        lastError: new Error('fetch failed'),
      })
      expect(result.code).toBe(7)
    })

    it('code 3 (service not installed) takes priority over code 4 (provider hard-missing) when daemon dead', () => {
      // Provider hard-missing is irrelevant if the service isn't even installed —
      // daemon isn't running anyway. Code 3 must win.
      const result = diagnose({
        report: healthyReport({
          checks: {
            daemon: { alive: false, pid: null },
            service: { installed: false, kind: 'systemd-user' },
            claude: { ok: false, path: null, severity: 'hard', fix: { command: 'npm install -g @anthropic-ai/claude-code' } },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).toBe(3)
    })

    it('code 6 (allowlist empty) takes priority over code 5 (accounts empty/expired) when both fire', () => {
      // Both code-5 signals (accounts.count=0) AND code-6 signal (allowFromCount=0)
      // are active simultaneously. Code 6 must win: pointing the user at access
      // config is more useful than WeChat re-bind when they have no allowlist users
      // to talk to anyway.
      const result = diagnose({
        report: healthyReport({
          expiredBots: [],
          checks: {
            accounts: { ok: false, count: 0, items: [] },
            access: { ok: false, dmPolicy: 'allowlist', allowFromCount: 0 },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).toBe(6)
      expect((result.primary.action as any).kind).toBe('route-to-settings')
      expect((result.primary.action as any).section).toBe('access')
    })

    it('code 4 (provider hard) only fires when daemon is alive', () => {
      // If daemon is dead, we return code 1/2/3 instead of code 4,
      // because a dead daemon makes the provider check moot.
      const deadDaemonResult = diagnose({
        report: healthyReport({
          checks: {
            daemon: { alive: false, pid: 1111 },
            service: { installed: true, kind: 'systemd-user' },
            claude: { ok: false, path: null, severity: 'hard', fix: { command: 'npm install -g @anthropic-ai/claude-code' } },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      // Daemon dead + service installed + pid≠null → code 1
      expect(deadDaemonResult.code).toBe(1)
      expect(deadDaemonResult.code).not.toBe(4)

      // When daemon IS alive, code 4 fires
      const aliveDaemonResult = diagnose({
        report: healthyReport({
          checks: {
            daemon: { alive: true, pid: 1234 },
            service: { installed: true, kind: 'systemd-user' },
            claude: { ok: false, path: null, severity: 'hard', fix: { command: 'npm install -g @anthropic-ai/claude-code' } },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(aliveDaemonResult.code).toBe(4)
    })
  })

  // ── T1.3 — edge cases ────────────────────────────────────────────────
  describe('edge cases', () => {
    it('(a) lastRestart=null + platform=win32 → no code 8', () => {
      // pidUnchanged check requires a known restart attempt; null means
      // no restart has been attempted yet, so code 8 cannot fire.
      const result = diagnose({
        report: healthyReport({
          checks: {
            daemon: { alive: false, pid: 9999 },
            service: { installed: true, kind: 'scheduled-task' },
          },
        }),
        healthOk: null,
        lastError: null,
        lastRestart: null,
        platform: 'win32',
      })
      expect(result.code).not.toBe(8)
    })

    it('(b) lastError=null → no code 7, even if healthOk=true', () => {
      // Code 7 requires lastError to be non-null — without a recorded error
      // there's nothing to indicate the dashboard is stuck.
      const result = diagnose({
        report: healthyReport(),
        healthOk: true,
        lastError: null,
      })
      expect(result.code).not.toBe(7)
    })

    it('(c) expiredBots=[] + accounts.count>0 → no code 5', () => {
      // Non-expired accounts with no expired entries → not a WeChat issue.
      const result = diagnose({
        report: healthyReport({
          expiredBots: [],
          checks: {
            accounts: { ok: true, count: 2, items: [] },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).not.toBe(5)
    })

    it('(d) all-green report returns code 0 with auto-dismiss primary', () => {
      const result = diagnose({
        report: healthyReport(),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).toBe(0)
      expect((result.primary.action as any).kind).toBe('auto-dismiss')
      expect(result.secondary).toBeUndefined()
    })

    it('code 5 hint says "没绑" when accounts.count=0 (distinct from expired)', () => {
      const noAccountResult = diagnose({
        report: healthyReport({
          checks: { accounts: { ok: false, count: 0, items: [] } },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(noAccountResult.hint).toMatch(/没绑|未绑|没有账号|没有绑/)
    })

    it('code 4 fix.command surfaced in show-fix action when present', () => {
      const result = diagnose({
        report: healthyReport({
          checks: {
            claude: { ok: false, path: null, severity: 'hard', fix: { command: 'npm install -g @anthropic-ai/claude-code' } },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).toBe(4)
      const action = result.primary.action as any
      expect(action.kind).toBe('show-fix')
      expect(action.command).toBe('npm install -g @anthropic-ai/claude-code')
    })

    it('code 4 fix.link surfaced when no fix.command (e.g. codex)', () => {
      const result = diagnose({
        report: fakeReport({
          expiredBots: [],
          checks: {
            daemon: { alive: true, pid: 1234 },
            service: { installed: true, kind: 'systemd-user' },
            provider: { ok: false, provider: 'codex', binaryPath: null },
            codex: { ok: false, path: null, severity: 'hard', fix: { link: 'https://github.com/openai/codex#installation' } },
            claude: { ok: false, path: null, severity: 'soft' },
            accounts: { ok: true, count: 1, items: [] },
            access: { ok: true, dmPolicy: 'allowlist', allowFromCount: 1 },
          },
        }),
        healthOk: null,
        lastError: null,
      })
      expect(result.code).toBe(4)
      const action = result.primary.action as any
      expect(action.kind).toBe('show-fix')
      expect(action.link).toBe('https://github.com/openai/codex#installation')
    })
  })
})

// fakeReport is intentionally unused-by-default in some test groups but
// needs to typecheck cleanly under tsc --noEmit.
void fakeReport

describe('diagnose — code 9 backend still on the old version', () => {
  function healthy(): any {
    return {
      expiredBots: [],
      checks: {
        daemon: { alive: true, pid: 1234 },
        service: { installed: true, kind: 'launchd' },
        provider: { ok: true, provider: 'claude', binaryPath: '/usr/local/bin/claude' },
        claude: { ok: true, path: '/usr/local/bin/claude' },
        accounts: { ok: true, count: 1, items: [{ id: 'bot', userId: 'u1' }] },
        access: { ok: true, dmPolicy: 'allowlist', allowFromCount: 1 },
      },
    }
  }
  it('fires when the running cli version differs from the bundled one', () => {
    const result = diagnose({ report: healthy(), healthOk: true, lastError: null, daemonVersion: { running: { cli: '0.6.3', head: null, boot_at: '2026-09-16T00:00:00Z' }, expected: '0.6.4' } })
    expect(result.code).toBe(9)
    expect(result.title).toContain('旧版')
    expect(result.hint).toContain('0.6.3')
    expect((result.primary.action as any).kind).toBe('run-restart-sequence')
  })
  it('stays green when versions match or the probe has nothing to compare', () => {
    expect(diagnose({ report: healthy(), healthOk: true, lastError: null, daemonVersion: { running: { cli: '0.6.4', head: null, boot_at: 'x' }, expected: '0.6.4' } }).code).toBe(0)
    expect(diagnose({ report: healthy(), healthOk: true, lastError: null, daemonVersion: { running: null, expected: '0.6.4' } }).code).toBe(0)
    expect(diagnose({ report: healthy(), healthOk: true, lastError: null }).code).toBe(0)
  })
})

describe('guardLine (网络守护,2026-10-02)', () => {
  it('bx protected → 「网络已保护」 ok,bx 只留在悬停详情里', () => {
    expect(guardLine({ enabled: true, source: 'bx', safe: true, detail: 'bx 保护中' })).toEqual({ state: 'ok', text: '网络已保护', detail: 'bx 保护中' })
  })
  it('unsafe (bx or probe) with protected providers in use → 「⚠ 网络未受保护：用到 Claude 等的调用暂停」 down, detail kept', () => {
    expect(guardLine({ enabled: true, source: 'bx', safe: false, detail: 'bx 未保护(protection_state=off)', protected_in_use: true, providers: [{ id: 'openai', protected: false, label: 'DeepSeek' }, { id: 'claude', protected: true, label: 'Claude' }] }))
      .toEqual({ state: 'down', text: '⚠ 网络未受保护：用到 Claude 等的调用暂停', detail: 'bx 未保护(protection_state=off)' })
    expect(guardLine({ enabled: true, source: 'probe', safe: false, detail: '探测失败' })?.state).toBe('down')
  })
  it('unsafe but no protected interface in use → neutral line, no red warning (守护 v2)', () => {
    expect(guardLine({ enabled: true, source: 'bx', safe: false, detail: 'bx 未保护', protected_in_use: false, providers: [] }))
      .toEqual({ state: 'idle', text: '当前没有用到需要保护的接口', detail: 'bx 未保护' })
  })
  it('old daemon (no protected_in_use field) + unsafe → still red, never silently neutral', () => {
    expect(guardLine({ enabled: true, source: 'bx', safe: false, detail: '' })?.text).toBe('⚠ 网络未受保护：用到 Claude 等的调用暂停')
  })
  it('missing safe is never green', () => {
    expect(guardLine({ enabled: true, source: 'bx', detail: '' })?.state).toBe('down')
  })
  it('guard off / old daemon without the field → null (nothing shown)', () => {
    expect(guardLine(undefined)).toBeNull()
    expect(guardLine({ enabled: false, source: 'off', safe: true, detail: '' })).toBeNull()
    expect(guardLine({ enabled: true, source: 'off', safe: true, detail: '' })).toBeNull()
  })
  it('probe safe → 探测可达', () => {
    expect(guardLine({ enabled: true, source: 'probe', safe: true, detail: '探测可达' })?.text).toBe('网络守护 · 探测可达')
  })
})

describe('guardRowVisible (网络守护开关显不显示,2026-10-18)', () => {
  it('没装 bx 又没开 ⇒ 不显示;装了 bx 或已开 ⇒ 显示', () => {
    expect(guardRowVisible({ enabled: false, bx_installed: false })).toBe(false)
    expect(guardRowVisible({ enabled: false })).toBe(false)
    expect(guardRowVisible(null)).toBe(false)
    expect(guardRowVisible({ enabled: false, bx_installed: true })).toBe(true)
    expect(guardRowVisible({ enabled: true, bx_installed: false })).toBe(true)
  })
})
