import { describe, expect, it } from 'vitest'
import { SHARE_NOTES_MAX, SHARE_TTL_MS, shareName, shareRefusal, sharedMatterView, sharedOutputKind, sharedOutputText, withoutLocalPaths, type ShareSource } from './share-scope'

describe('分享时给合伙人起的名字', () => {
  it.each([['小林', '小林'], ['  Lin   Wei ', 'Lin Wei'], ['a'.repeat(24), 'a'.repeat(24)]])('%j → %j', (raw, name) => expect(shareName(raw)).toBe(name))
  it.each(['', '   ', 'a'.repeat(25), 'partner:小林', '小林：设计', '<b>林', '`林`', 42, null])('%j 不收', raw => expect(shareName(raw)).toBeNull())
  it('换行和控制字符去掉,不留成两行署名', () => expect(shareName('小\n林\u0000')).toBe('小林'))
})

describe('链接还能不能打开', () => {
  const T0 = 1_800_000_000_000, share = { expiresAt: T0 + SHARE_TTL_MS, revokedAt: null }, task = { kind: 'task', archivedAt: null }
  it('没撤销、没过期、事还在 → 能', () => expect(shareRefusal(share, task, T0)).toBeNull())
  it.each([
    ['撤销了', { ...share, revokedAt: T0 - 1 }, task, T0, 'revoked'],
    ['到期那一刻', share, task, T0 + SHARE_TTL_MS, 'expired'],
    ['事归档了', share, { kind: 'task', archivedAt: T0 - 5 }, T0, 'archived'],
    ['事没了', share, null, T0, 'not_shareable'],
    ['聊天不能分享', share, { kind: 'chat', archivedAt: null }, T0, 'not_shareable'],
    ['撤销优先于过期', { expiresAt: T0 - 1, revokedAt: T0 - 2 }, task, T0, 'revoked'],
  ] as const)('%s → 不能', (_n, s, m, now, reason) => expect(shareRefusal(s, m, now)).toBe(reason))
})

describe('本机路径不到合伙人那里', () => {
  const root = '/Users/nate/Documents/shop'
  it.each([
    ['改了 /Users/nate/Documents/shop/src/LoginHero.tsx', '改了 src/LoginHero.tsx'],
    ['工作区是 /Users/nate/Documents/shop。', '工作区是 .。'],
    ['日志在 /Users/nate/Library/Logs/cc/run.log', '日志在 …/run.log'],
    ['家目录 /Users/nate 下', '家目录 … 下'],
    ['放在 ~/Downloads/图/hero.webp', '放在 …/hero.webp'],
    ['见 /Users/nate/文档/设计稿/v2.fig', '见 …/v2.fig'],
    ['C:\\Users\\nate\\shop\\a.ts 也一样', '…/a.ts 也一样'],
    ['临时文件 /private/tmp/cc-123/out.png', '临时文件 …/out.png'],
    // 评审 11-14:不空格、带前缀的写法也要收掉
    ['日志在/Users/nate/Library/Logs/run.log', '日志在…/run.log'],
    ['见 file:///Users/nate/secret/plan.md', '见 …/plan.md'],
    ['读了 @/Users/nate/other/notes.md', '读了 @…/notes.md'],
    ['编译带 -I/Users/nate/include/x', '编译带 -I…/x'],
    ['打开 vscode://file/Users/nate/a/b.txt', '打开 vscode://file…/b.txt'],
    ['别人的 ~nate/a/b.txt', '别人的 …/b.txt'],
    // 兄弟目录不被项目根削掉一截
    ['另一个 /Users/nate/Documents/shopping/list.md', '另一个 …/list.md'],
    ['还有 /Users/nate/Documents/shop-secret/x.ts', '还有 …/x.ts'],
  ])('%s', (text, expected) => expect(withoutLocalPaths(text, root)).toBe(expected))
  it.each([
    '接口是 /v1/health,返回 200',
    '文档见 https://example.com/docs/guide/start.html',
    '改了 src/pages/login/LoginHero.tsx 和 ./assets/img/hero.webp',
    '图是 1600×900 的 webp,深色那张文件名带 -dark',
    '支持 和/或 两种写法',
  ])('不该动的不动: %s', text => expect(withoutLocalPaths(text, root)).toBe(text))
  it('macOS 的 /tmp 与 /private/tmp 是同一个地方,两种写法都认成项目里', () => {
    expect(withoutLocalPaths('写了 /private/tmp/lab/notes.md 和 /tmp/lab/check.md', '/tmp/lab')).toBe('写了 notes.md 和 check.md')
  })
  it('没有项目路径时照样藏', () => expect(withoutLocalPaths('在 /Users/nate/x/y.md', null)).toBe('在 …/y.md'))
})

describe('合伙人看到的一件事', () => {
  const base = (): ShareSource => ({
    matter: { title: '登录页插图', projectPath: '/Users/nate/Documents/shop' },
    task: { status: 'running', phase: 'working', providerId: 'claude' },
    agentRuns: [
      { executor: 'claude', brief: '把插图接进 /Users/nate/Documents/shop/src/LoginHero.tsx', position: 2, status: 'running' },
      { executor: 'codex', brief: '出三张插图', position: 1, status: 'completed' },
      { executor: 'openai', brief: '跑一遍测试', position: 3, status: 'queued' },
    ],
    notes: [
      { author: 'CC', kind: 'plan', text: 'codex: 出三张插图', createdAt: 1 },
      { author: '执行者 codex', kind: 'note', text: '图在 /Users/nate/Documents/shop/public/hero-dark.webp,token=sk-abcdefghijklmnopqrstuvwxyz123456', createdAt: 2 },
      { author: 'partner:小林', kind: 'note', text: '第三张的熊再大一点', createdAt: 3 },
    ],
    notesTotal: 3, ownerPending: false,
    artifacts: [{ name: '.cc-workbench/ab12cd34/hero-dark.webp', size: 20480 }, { name: 'summary.md' }],
  })
  const edit = (f: (s: ShareSource) => void) => { const s = base(); f(s); return s }

  it('只有允许的字段:没有任何编号、路径、原始对话', () => {
    const view = sharedMatterView({ ...base(), matter: { ...base().matter, id: 'ab12cd34', ownerChatId: 'owner@im' } as never, events: [{ text: 'RAW_TRANSCRIPT' }], permissions: [{ description: 'rm -rf' }] } as never)
    expect(Object.keys(view).sort()).toEqual(['legs', 'notes', 'notesOmitted', 'outputs', 'state', 'talk', 'talkOmitted', 'title'])
    const wire = JSON.stringify(view)
    for (const hidden of ['ab12cd34', 'owner@im', 'RAW_TRANSCRIPT', 'rm -rf', '/Users/', 'nate', 'sk-abcdefghijklmnopqrstuvwxyz123456', 'runId', 'partner:']) expect(wire).not.toContain(hidden)
  })
  it('每一棒按顺序,是谁、做什么、到哪了', () => {
    expect(sharedMatterView(base()).legs).toEqual([
      { position: 1, executor: 'codex', brief: '出三张插图', status: 'done' },
      { position: 2, executor: 'claude', brief: '把插图接进 src/LoginHero.tsx', status: 'running' },
      { position: 3, executor: 'openai', brief: '跑一遍测试', status: 'queued' },
    ])
  })
  it('记录本:合伙人留的话显示成名字并标出来', () => {
    const notes = sharedMatterView(base()).notes
    expect(notes[2]).toEqual({ author: '小林', partner: true, kind: 'note', text: '第三张的熊再大一点', at: 3 })
    expect(notes[1]).toMatchObject({ author: '执行者 codex', partner: false })
    expect(notes[1]!.text).toContain('public/hero-dark.webp')
  })
  it('产出那一条只留第一行:提交号和工作区目录不给', () => {
    const view = sharedMatterView({ ...base(), notes: [{ author: 'codex', kind: 'artifact', text: '2 个文件 · src/a.ts、src/b.ts\n提交 9f3c2ab17de0\n工作区 /Users/nate/.cc/worktrees/ab12cd34-login', createdAt: 5 }], notesTotal: 1 })
    expect(view.notes).toEqual([{ author: 'codex', partner: false, kind: 'artifact', text: '2 个文件 · src/a.ts、src/b.ts', at: 5 }])
  })
  it('产出只给文件名和大小', () => {
    expect(sharedMatterView(base()).outputs).toEqual([{ name: 'hero-dark.webp', size: 20480 }, { name: 'summary.md', size: null }])
  })
  it('同一个文件改过几版只给最新那版;太多时留最新的', () => {
    const out = (artifacts: ShareSource['artifacts']) => sharedMatterView(edit(s => { s.artifacts = artifacts })).outputs
    expect(out([{ name: 'a.html', size: 2, ref: 'new', as: 'page' }, { name: 'b/a.html', size: 3 }, { name: 'a.html', size: 1, ref: 'old', as: 'page' }]))
      .toEqual([{ name: 'a.html', size: 2, ref: 'new', as: 'page' }, { name: 'a.html', size: 3 }])
    const many = out(Array.from({ length: 205 }, (_, i) => ({ name: `f${i}.txt`, size: i })))
    expect([many.length, many[0]!.name]).toEqual([200, 'f0.txt'])
  })
  it('哪些打得开:图片、网页、文本,太大的网页和文本不开', () => {
    expect(['image/png', 'text/html', 'text/csv', 'application/pdf', 'image/svg+xml', 'application/vnd.cc.git-review+json'].map(m => sharedOutputKind(m, 10))).toEqual(['image', 'page', 'text', null, null, null])
    expect([sharedOutputKind('text/html', 2 * 1024 * 1024 + 1), sharedOutputKind('text/plain', 512 * 1024 + 1), sharedOutputKind('image/png', 8 * 1024 * 1024), sharedOutputKind('image/png', 8 * 1024 * 1024 + 1)]).toEqual([null, null, 'image', null])
  })
  it('网页脱敏不改坏代码,但密钥、私钥和本机路径不出去', () => {
    const page = (text: string) => sharedOutputText('page', text, '/Users/nate/shop', '/Users/nate')
    const code = `<style>.sk-folding-cube-animation{color:red}</style><script>var o={key:'dark',token:1};o.x=~~a/2;fetch("/home/list/x")</script>`
    expect(page(code)).toBe(code)
    expect(page('cwd="/Users/nate/shop" /Users/nate/shopping/x')).toBe('cwd="." ~/shopping/x')
    expect(page('a /Users/nate/shop/src/a.png b /Users/nate/x sk-proj1abcdefghijklmnopqrst AKIAABCDEFGHIJKLMNOP')).toBe('a src/a.png b ~/x [已打码] [已打码]')
    expect(page('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----!')).toBe('[已打码]!')
  })
  it('记录太多只给最新的,并说明省了多少', () => {
    const many = edit(s => { s.notes = Array.from({ length: SHARE_NOTES_MAX + 5 }, (_, i) => ({ author: 'CC', kind: 'note', text: `第 ${i} 条`, createdAt: i })); s.notesTotal = 200 })
    const view = sharedMatterView(many)
    expect(view.notes).toHaveLength(SHARE_NOTES_MAX)
    expect(view.notes.at(-1)!.text).toBe(`第 ${SHARE_NOTES_MAX + 4} 条`)
    expect(view.notesOmitted).toBe(200 - SHARE_NOTES_MAX)
  })
  it('没见过的记录种类不往外放', () => {
    expect(sharedMatterView(edit(s => { s.notes = [{ author: 'CC', kind: 'internal', text: '内部', createdAt: 1 }] })).notes).toEqual([])
  })

  it.each([
    ['有棒在做', (_s: ShareSource) => {}, 'working'],
    ['主人有没处理的批准或提问(内容不给)', (s: ShareSource) => { s.ownerPending = true }, 'waiting_owner'],
    ['有棒停在半路', (s: ShareSource) => { s.agentRuns = [{ ...s.agentRuns[0]!, status: 'failed' }, s.agentRuns[1]!, s.agentRuns[2]!] }, 'stopped'],
    ['上一棒刚做完、下一棒马上起', (s: ShareSource) => { s.agentRuns = s.agentRuns.map(r => r.status === 'running' ? { ...r, status: 'completed' } : r) }, 'working'],
    ['上一棒做完、下一棒派不出去', (s: ShareSource) => { s.agentRuns = s.agentRuns.map(r => r.status === 'running' ? { ...r, status: 'completed' } : r); s.task = { status: 'running', phase: 'replied', providerId: 'claude' } }, 'stopped'],
    ['每一棒都做完', (s: ShareSource) => { s.agentRuns = s.agentRuns.map(r => ({ ...r, status: 'completed' })); s.task = { status: 'running', phase: 'replied', providerId: 'claude' } }, 'done'],
    ['没见过的棒状态当成停下', (s: ShareSource) => { s.agentRuns = [{ ...s.agentRuns[0]!, status: 'mystery' }] }, 'stopped'],
  ] as const)('状态: %s → %s', (_n, change, state) => expect(sharedMatterView(edit(change)).state).toBe(state))

  it.each([
    [{ status: 'running', phase: 'working', providerId: 'codex' }, 'running', 'working'],
    [{ status: 'running', phase: 'replied', providerId: 'codex' }, 'done', 'done'],
    [{ status: 'completed', providerId: 'codex' }, 'done', 'done'],
    [{ status: 'failed', providerId: 'codex' }, 'stopped', 'stopped'],
  ] as const)('只有一位执行者(没有记录本)时用任务状态拼出一棒: %j', (task, leg, state) => {
    const view = sharedMatterView(edit(s => { s.agentRuns = []; s.task = task }))
    expect(view.legs).toEqual([{ position: 1, executor: 'codex', brief: '', status: leg }])
    expect(view.state).toBe(state)
  })
  it('任务信息没有时不编造', () => {
    const view = sharedMatterView(edit(s => { s.agentRuns = []; s.task = null }))
    expect(view.legs).toEqual([]); expect(view.state).toBe('stopped')
  })
})
