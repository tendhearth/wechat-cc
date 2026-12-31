// @vitest-environment happy-dom
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { mountTerminalThread } from './terminal-thread.js'
import { mountThingThread } from './thing-thread.js'
import type { Place } from './thing-thread-model.js'

afterEach(() => { vi.unstubAllGlobals() })

it.each([
  ['claude', 'claude_compaction', 'Claude 恢复了上下文', '<system-reminder>本文 <img src=x></system-reminder>'],
  ['codex', 'codex_instructions', 'Codex 加载了项目说明', '# AGENTS.md instructions for /test\n<INSTRUCTIONS>本文 <img src=x></INSTRUCTIONS>'],
])('%s 的执行器说明独立折叠、只展开已保存的纯文字，轮询后仍展开；同文的主人消息照常出现', async (agent, kind, label, body) => {
  const host = document.createElement('section')
  document.body.replaceChildren(host)
  const steps = [
    { id: '1', kind: 'step', text: '读 a.ts', at: 10 },
    { id: '2', kind: 'step', notice: kind, text: label, full: body, at: 20 },
    { id: '3', kind: 'step', text: '读 b.ts', at: 30 },
    { id: '4', kind: 'you', text: body, at: 40 },
  ]
  const thread = mountTerminalThread({
    host, id: 'history', agent, place: () => ({
      key: 'p:0000000000000000', name: 'melu', line: null, status: null, waiting: null, unseen: false, moving: false,
      updatedAt: 100, matterIds: [], messageIds: [], sessionIds: ['history'],
    }), ended: () => true, onStatus() {}, onWaiting() {},
    call: async () => ({ items: steps, earlier: null, source: 'archive' }),
  })
  try {
    const find = () => host.querySelector<HTMLDetailsElement>('details[data-converse-message="2"]')
    await expect.poll(() => find()?.querySelector('summary')?.textContent).toBe(label)
    const notice = find()!
    expect(notice.open).toBe(false)
    expect(notice.querySelector('pre')?.textContent).toBe(body)
    expect(notice.querySelector('img')).toBeNull()
    expect(host.querySelectorAll('.thing-steps')).toHaveLength(2)
    expect(host.querySelector('[data-converse-message="4"]')?.classList.contains('converse-msg-user')).toBe(true)
    notice.open = true
    await thread.refresh()
    expect(find()).toBe(notice)
    expect(notice.open).toBe(true)
  } finally { thread.destroy(); host.remove() }
})

it('旧的混合记录展开项目说明后仍能阅读和引用原任务', async () => {
  const host = document.createElement('section')
  document.body.replaceChildren(host)
  const source = '# AGENTS.md instructions for /test\n<INSTRUCTIONS>原始说明</INSTRUCTIONS>'
  const task = '核对一遍菜单'
  const thread = mountTerminalThread({
    host, id:'old-codex', agent:'codex', ended:() => true, onWaiting() {}, onStatus() {},
    place:() => ({
      key:'p:0000000000000000', name:'菜单', line:null, status:null, waiting:null, unseen:false,
      moving:false, updatedAt:1, matterIds:[], messageIds:[], sessionIds:['old-codex'],
    }),
    call:async () => ({source:'archive', items:[{id:'legacy',kind:'you',text:task,codexInstructions:source}]}),
  })
  try {
    await expect.poll(() => host.querySelector('[data-converse-message="legacy"]')?.textContent).toContain(task)
    const user = host.querySelector('[data-converse-message="legacy"]')!
    const note = user.previousElementSibling as HTMLDetailsElement
    expect(note.tagName).toBe('DETAILS')
    expect(note.open).toBe(false)
    expect(note.querySelector('pre')?.textContent).toBe(source)
    expect(user.textContent).not.toContain('原始说明')
    note.open = true
    await thread.refresh()
    expect(user.previousElementSibling).toBe(note)
    expect(note.open).toBe(true)
  } finally { thread.destroy(); host.remove() }
})

it('会话里贴的图直接显示,点一下放大;老记录照「[Image #1]」数;取不到就只留那句话', async () => {
  const host = document.createElement('section')
  document.body.replaceChildren(host)
  const bytes = new TextEncoder().encode('picture'), sha256 = createHash('sha256').update(bytes).digest('hex')
  vi.stubGlobal('IntersectionObserver', undefined)
  vi.stubGlobal('Image', class { naturalWidth = 300; naturalHeight = 200; onload?: () => void; set src(_: string) { queueMicrotask(() => this.onload?.()) } })
  const reads: string[] = []
  const thread = mountTerminalThread({
    host, id:'pasted', agent:'claude', ended:() => true, onWaiting() {}, onStatus() {},
    place:() => ({ key:'p:0000000000000000', name:'图', line:null, status:null, waiting:null, unseen:false, moving:false, updatedAt:1, matterIds:[], messageIds:[], sessionIds:['pasted'] }),
    call:async (_method, path) => {
      if (!path.includes('session-image')) return {source:'archive', items:[{id:'a',kind:'you',text:'看这里',images:1},{id:'b',kind:'you',text:'[Image #4] 为什么'},{id:'c',kind:'you',text:'[图片]',images:1},{id:'d',kind:'said',text:'[Image #1] 是说明'}]}
      const q = new URL(path, 'http://x').searchParams
      reads.push(`${q.get('session_id')}:${q.get('id')}:${q.get('i')}`)
      if (q.get('id') === 'b') throw Error('not_found')
      return {name:'图片 1.png',mime:'image/png',size:bytes.length,sha256,offset:0,nextOffset:bytes.length,contentBase64:btoa('picture')}
    },
  })
  const row = (id: string) => host.querySelector(`[data-converse-message="${id}"]`)!
  try {
    await expect.poll(() => host.querySelectorAll('.thing-picture img').length).toBe(2)
    expect(reads.sort()).toEqual(['pasted:a:0','pasted:b:0','pasted:c:0'])
    expect(row('a').querySelector('img')).toMatchObject({width:300,height:200})
    expect(row('a').textContent).toContain('看这里')
    await expect.poll(() => row('b').querySelector('.thing-pictures')).toBeNull()
    expect(row('b').textContent).toContain('为什么')
    expect(row('c').textContent).not.toContain('[图片]')
    expect(row('b').textContent).toContain('[Image #4]') // 取不到图时原话照旧
    row('a').querySelector<HTMLButtonElement>('.thing-picture')!.click()
    await expect.poll(() => document.querySelector('dialog img')?.getAttribute('src')).toMatch(/^blob:/)
    expect(reads).toHaveLength(3)
  } finally { thread.destroy(); host.remove(); document.querySelector('dialog')?.remove() }
})

it('每条消息带几点和复制:拿到完整原文,正在发的那条没有', async () => {
  const host = document.createElement('section')
  document.body.replaceChildren(host)
  const at = new Date(2026, 11, 30, 9, 5).getTime(), written: string[] = []
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { written.push(text) } } })
  const thread = mountTerminalThread({
    host, id: 'copy', agent: 'codex', ended: () => true, onWaiting() {}, onStatus() {},
    place: () => ({
      key: 'p:0000000000000000', name: '菜单', line: null, status: null, waiting: null, unseen: false,
      moving: false, updatedAt: 1, matterIds: [], messageIds: [], sessionIds: ['copy'],
    }),
    call: async () => ({ source: 'archive', items: [{ id: 'ask', kind: 'you', text: '核对菜单', at },
      { id: 'step', kind: 'step', text: '读 menu.md', at }, { id: 'said', kind: 'said', text: '**对过了**', full: '**对过了**,三处要改', at }] }),
  })
  try {
    const row = (id: string) => host.querySelector<HTMLElement>(`[data-converse-message="${id}"]`)!
    await expect.poll(() => row('said')?.querySelector('time')?.textContent).toBe('09:05')
    expect(row('ask').getAttribute('aria-label')).toBe('你')
    expect(row('said').getAttribute('aria-label')).toMatch(/^codex$/i)
    expect(row('step').querySelector('.message-foot')).toBeNull()
    const button = row('said').querySelector<HTMLButtonElement>('.message-foot button')!
    button.click()
    await expect.poll(() => button.textContent).toBe('已复制')
    expect(written).toEqual(['**对过了**,三处要改'])
  } finally { thread.destroy(); host.remove() }
})

it('终端会话卡在请求补全后把允许这一步放回先不做右边', async () => {
  const host = document.createElement('section')
  document.body.replaceChildren(host)
  const place: Place = {
    key: 'p:0000000000000000', name: '花园', line: null, status: null, waiting: null, unseen: false, moving: false,
    updatedAt: 100, matterIds: [], messageIds: [], sessionIds: ['terminal'],
  }
  let truncated = true
  const thread = mountTerminalThread({
    host, id: 'terminal', agent: 'claude', place: () => place, ended: () => false, onStatus() {}, onWaiting() {},
    call: async (_method, path) => {
      if (path.startsWith('/v1/cli/sessions')) {
        return { sessions: [{
          session_id: 'terminal', status: 'waiting', pending: {
            actionable: true, hash: 'req01', tool: 'Bash', cwd: '/work',
            display: { body: { kind: 'command', command: 'printf sample' }, truncated },
          },
        }] }
      }
      if (path.startsWith('/v1/cli/activity')) return { items: [] }
      throw Error(path)
    },
  })
  const labels = () => [...host.querySelectorAll('.thing-waiting:not([hidden]) .place-ask button')].map(button => button.textContent)
  try {
    await expect.poll(labels).toEqual(['先不做'])
    expect(host.querySelector('.thing-waiting-note')?.textContent).toBe('这里看不全，请回到原程序看全再定。')
    truncated = false
    await thread.refresh()
    expect(labels()).toEqual(['先不做', '允许这一步'])
    expect(host.querySelector('.place-ask .place-allow')?.textContent).toBe('允许这一步')
  } finally {
    thread.destroy()
    host.remove()
  }
})

it('终端会话卡用大白话说要做什么，摘要里保留原始工具名', async () => {
  const host = document.createElement('section')
  document.body.replaceChildren(host)
  const place: Place = {
    key: 'p:0000000000000000', name: '花园', line: null, status: null, waiting: null, unseen: false, moving: false,
    updatedAt: 100, matterIds: [], messageIds: [], sessionIds: ['terminal'],
  }
  const thread = mountTerminalThread({
    host, id: 'terminal', agent: 'codex', place: () => place, ended: () => false, onStatus() {}, onWaiting() {},
    call: async (_method, path) => {
      if (path.startsWith('/v1/cli/sessions')) return { sessions: [{
        session_id: 'terminal', source: 'codex', displayName: 'Codex', status: 'waiting',
        pending: { actionable: true, hash: 'req01', tool: 'Read', summary: '读备份目录？' },
      }] }
      if (path.startsWith('/v1/cli/activity')) return { items: [] }
      throw Error(path)
    },
  })
  try {
    await expect.poll(() => host.querySelector('.desk-waiting-question')?.textContent).toBe('Codex 想看一个文件')
    expect(host.querySelector('.approval-disclosure')?.textContent).toContain('工具：Read')
    expect(host.querySelector('.approval-panel')?.textContent).toBe('读备份目录？')
  } finally {
    thread.destroy()
    host.remove()
  }
})

it('终端会话卡在 CC 停止时仍能叫它起来，恢复后收起提示', async () => {
  const host = document.createElement('section')
  document.body.replaceChildren(host)
  const place: Place = {
    key: 'p:0000000000000000', name: '花园', line: null, status: null, waiting: null, unseen: false, moving: false,
    updatedAt: 100, matterIds: [], messageIds: [], sessionIds: ['terminal'],
  }
  const thread = mountTerminalThread({
    host, id: 'terminal', agent: 'codex', place: () => place, ended: () => false, onStatus() {}, onWaiting() {},
    call: async (_method, path) => {
      if (path.startsWith('/v1/cli/sessions')) return { sessions: [{
        session_id: 'terminal', status: 'waiting',
        pending: { actionable: true, hash: 'req01', tool: 'Read', summary: '读备份目录？' },
      }] }
      if (path.startsWith('/v1/cli/activity')) return { items: [] }
      throw Error(path)
    },
  })
  const setStopped = (stopped: boolean) => {
    document.documentElement.toggleAttribute('data-desk-cc-stopped', stopped)
    document.dispatchEvent(new Event('desk-cc-availability'))
  }
  try {
    await expect.poll(() => host.querySelector<HTMLElement>('.thing-waiting')?.hidden).toBe(false)
    setStopped(true)
    const notes = host.querySelectorAll<HTMLElement>('.desk-waiting-card .desk-offline-note')
    expect(notes).toHaveLength(1)
    const note = notes[0]!
    expect(note.hidden).toBe(false)
    expect(note.textContent).toContain('CC 没在运行，叫它起来以后才能回答。')
    const wake = note.querySelector<HTMLButtonElement>('[data-wake-cc]')!
    expect(wake.textContent).toBe('叫它起来')
    expect(wake.disabled).toBe(false)
    const deny = host.querySelector<HTMLButtonElement>('[data-place-decision="deny"]')!
    expect(deny.disabled).toBe(true)
    expect(deny.title).toBe('CC 没在运行')
    setStopped(false)
    expect(note.hidden).toBe(true)
    expect(deny.disabled).toBe(false)
    expect(deny.hasAttribute('title')).toBe(false)
  } finally {
    thread.destroy()
    setStopped(false)
    host.remove()
  }
})

it('直接打开页签名单以外的出处时，把它放到并排的最后', () => {
  const root = document.createElement('section')
  root.innerHTML = `<h1 class="thing-name"></h1><div class="thing-status">
    <span class="thing-agent"></span><span class="thing-state"></span></div>
    <div class="thing-sessions"></div><div class="thing-content"></div>`
  document.body.replaceChildren(root)
  const sessions: NonNullable<Place['sessions']> = Array.from({length: 30}, (_, i) =>
    ({sessionId: `recent-${i}`, agent: 'codex', status: 'replied', updatedAt: 100 - i, endedAt: null}))
  const place: Place = {
    key: 'p:0000000000000000', name: '花园', line: null, status: null, waiting: null, unseen: false, moving: false,
    updatedAt: 100, matterIds: [], messageIds: [], sessionIds: [...sessions.map(s => s.sessionId), 'earlier'], sessions,
  }
  const thread = mountThingThread({
    root, call: async () => ({}), openTask: async () => {}, closeTask() {}, home() {}, onSession() {}, onWaiting() {},
  })
  const visible = () => [...root.querySelectorAll<HTMLElement>('.thing-sessions > [data-thread-session]')]
  const keys = () => visible().map(tab => tab.dataset.threadSession)
  try {
    thread.open(place)
    const first = keys()
    expect(first.length).toBeGreaterThan(1)
    expect(root.querySelector('[data-thread-more]')?.textContent).toBe(`其他会话（${sessions.length - first.length}）`)
    const target = thread.linkedItem(place, {kind: 'terminal', id: 'earlier'})!
    thread.open(place, target.key, target)
    expect(keys()).toEqual([...first.slice(0, -1), 'terminal:earlier'])
    expect(visible().at(-1)?.getAttribute('aria-pressed')).toBe('true')
    thread.setRoster([])
    expect(thread.current()?.id).toBe('earlier')
    expect(keys().at(-1)).toBe('terminal:earlier')
  } finally {
    thread.destroy()
  }
})

it.each([false, true])('会话标题旁只在跳回按钮上显示程序名 (native=%s)', async focusEnabled => {
  const host = document.createElement('section')
  const heading = document.createElement('header')
  document.body.replaceChildren(heading, host)
  const place: Place = {
    key: 'p:0000000000000000', name: '花园', line: null, status: null, waiting: null, unseen: false, moving: false,
    updatedAt: 100, matterIds: [], messageIds: [], sessionIds: ['terminal'],
  }
  let pos: object = { terminal: { bundle_id: 'com.googlecode.iterm2' }, host: { kind: 'terminal', name: 'iTerm2' } }
  let headingName = ''
  let denied = false
  const thread = mountTerminalThread({
    host, focusEnabled, id: 'terminal', agent: 'claude', place: () => place, ended: () => false, onStatus(name) { headingName = name }, onWaiting() {},
    call: async (_method, path, body) => {
      if (path.startsWith('/v1/cli/sessions')) return { sessions: [{ session_id: 'terminal', displayName: 'Claude Code', status: 'idle', ...pos }] }
      if (path === '/v1/cli/focus') {
        expect(body).toEqual({ session_id: 'terminal' })
        if (!denied) throw Error('offline')
        return { ok: true, method: 'app', reason: 'automation_denied' }
      }
      return { items: [] }
    },
  })
  if (thread.focusAction) heading.append(thread.focusAction)
  const button = () => heading.querySelector<HTMLButtonElement>('.thing-terminal-action:not([hidden]) [data-terminal-focus]')
  const status = () => heading.querySelector('.terminal-focus [role=status]')?.textContent
  try {
    await thread.refresh()
    expect(button()).toBeNull()
    await expect.poll(() => headingName).toBe('Claude Code')
    pos = { ...pos, can_focus: true, host: undefined }
    await expect.poll(async () => { await thread.refresh(); return !!button() }).toBe(focusEnabled)
    if (!focusEnabled) return
    const action = button()!
    expect(action.textContent).toBe('回到会话')
    action.click()
    expect(status()).toBe('正在找这条会话…')
    await expect.poll(status).toBe('暂时回不去，请重试')
    denied = true
    action.click()
    await expect.poll(status).toBe('请在系统设置的「自动化」里允许 CC 控制那个程序')
    pos = { ...pos, host: { kind: 'terminal', name: 'iTerm2' } }
    await thread.refresh()
    expect(button()).toBe(action)
    expect(action.textContent).toBe('回到 iTerm2')
    expect(headingName).toBe('Claude Code')
    action.click()
    await expect.poll(status).toBe('请在系统设置的「自动化」里允许 CC 控制 iTerm2')
    pos = { can_focus: true, terminal: { bundle_id: 'com.microsoft.VSCode' }, host: { kind: 'editor', name: 'VS Code' } }
    await thread.refresh()
    expect(action.textContent).toBe('回到 VS Code')
    denied = false
    action.click()
    expect(status()).toBe('正在回到 VS Code…')
    await expect.poll(status).toBe('暂时打不开 VS Code，请重试')
  } finally {
    thread.destroy()
    host.remove()
    heading.remove()
  }
})

it.each([true, false])('从终端当前会话主动开新交办，只带已保存的发言（存档=%s）', async archived => {
  const host = document.createElement('section')
  document.body.replaceChildren(host)
  const place: Place = {
    key: 'p:0000000000000000', name: 'melu', line: null, status: null, waiting: null, unseen: false, moving: false,
    updatedAt: 100, matterIds: [], messageIds: [], sessionIds: ['old'],
  }
  const previews: import('./task-entry.js').Draft[] = []
  const sent: unknown[] = []
  let cancel!: () => void
  const thread = mountTerminalThread({
    host, id: 'old', agent: 'claude', place: () => place, ended: () => archived, onStatus() {}, onWaiting() {},
    onDelegate: async draft => {
      previews.push(draft)
      return new Promise<null>(resolve => { cancel = () => resolve(null) })
    },
    call: async (_method, path, body) => {
      if (path.startsWith('/v1/cli/sessions')) return {sessions: [{session_id:'old', status:'idle', source:'claude', displayName:'Claude'}]}
      if (path.startsWith('/v1/cli/activity')) return {items: [
        {kind: 'you', id: '1', text: '查看 build 37'},
        {kind: 'step', id: '2', text: '执行的命令'},
        {kind: 'said', id: '3', text: '短句', full: 'build 37 已提交'},
      ]}
      if (path.startsWith('/v1/cli/session-say')) { sent.push(body); return {ok:true, accepted:true} }
      throw Error(path)
    },
  })
  try {
    await expect.poll(() => host.textContent).toContain('build 37 已提交')
    const button = host.querySelector<HTMLButtonElement>('[data-terminal-handoff]')
    expect(button?.hidden).toBe(false)
    const input = host.querySelector('textarea')
    if (input) { input.value = '继续原来的会话'; input.dispatchEvent(new Event('input')) }
    button!.focus()
    button!.click()
    button!.click()
    expect(previews).toHaveLength(1)
    expect(previews[0]?.terminal).toEqual({sessionId:'old', placeKey:place.key})
    expect(previews[0]?.text).toMatch(/我：查看 build 37[\s\S]*claude：build 37 已提交/i)
    expect(previews[0]?.text).not.toMatch(/执行的命令|继续原来的会话|短句/)
    expect(sent).toHaveLength(0)
    // Model a dialog closing while its opener is disabled.
    document.body.tabIndex = -1
    document.body.focus()
    expect(document.activeElement).toBe(document.body)
    cancel()
    await expect.poll(() => document.activeElement === button, { timeout: 200 }).toBe(true)
    if (input) {
      host.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable:true}))
      await expect.poll(() => sent).toEqual([{session_id:'old', text:'继续原来的会话'}])
    }
  } finally {
    document.body.removeAttribute('tabindex')
    thread.destroy()
    host.remove()
  }
})

it('小结在聚合事项的同一个页签打开指定终端，切回事项仍看聚合；轮询和再次打开保持收件人', async () => {
  const root = document.createElement('section')
  root.innerHTML = '<h1 class="thing-name"></h1><div class="thing-status"><span class="thing-agent"></span><span class="thing-state"></span></div><div class="thing-sessions"></div><div class="thing-content"></div>'
  document.body.replaceChildren(root)
  const place: Place = {
    key:'p:0000000000000000',name:'melu',line:null,status:null,waiting:null,moving:false,unseen:false,updatedAt:42,
    matterIds:['review'],messageIds:[],sessionIds:['primary','source','old'],
    sessions:[{sessionId:'source',matterId:'review',agent:'codex',status:'replied',updatedAt:42,endedAt:null,title:'审核进展'},
      {sessionId:'old',agent:'claude',status:'replied',updatedAt:30,endedAt:null}],
  }
  const sent: unknown[] = []
  let detailReads = 0
  const thread = mountThingThread({root,openTask:async()=>{},closeTask(){},home(){},onSession(){},onWaiting(){},
    call:async (_method,path,body)=>{
      if (path.startsWith('/v1/matter?')) {
        detailReads++
        return {matter:{id:'review',kind:'terminal',title:'聚合事项'},bindings:[
          {surface:'cli',surfaceKey:'primary'},{surface:'cli',surfaceKey:'source'},
        ]}
      }
      if (path.startsWith('/v1/cli/sessions?')) return {sessions:['primary','source','old'].map(session_id=>({session_id,source:'codex',status:'idle'}))}
      if (path.startsWith('/v1/cli/activity?')) return {items:[{id:'1',kind:'said',text:'当前记录来自 '+new URLSearchParams(path.split('?')[1]).get('session_id')}]}
      if (path==='/v1/cli/session-say') {sent.push(body);return {ok:true,accepted:true}}
      return {}
    },
  })
  try {
    thread.open(place)
    await expect.poll(()=>root.querySelector('.thing-detail')?.textContent).toContain('聚合事项')
    thread.open(place,'terminal:source')
    expect(thread.current()?.key).toBe('terminal:source')
    const visible = () => root.querySelector('.thing-terminal:not([hidden])')
    await expect.poll(()=>visible()?.textContent).toContain('当前记录来自 source')
    expect(root.querySelectorAll('[data-thread-session]')).toHaveLength(2)
    expect(root.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1)
    expect(root.querySelector('[aria-pressed="true"]')?.textContent).toContain('审核进展')
    thread.setRoster([])
    thread.open({...place,recap:{sessionId:'old',source:'cc',text:'另一场的小结',at:50,awayFrom:42}})
    expect(thread.current()?.key).toBe('terminal:source')
    expect(thread.terminalSource(place,'absent')).toBeUndefined()
    const input=visible()!.querySelector('textarea')!
    input.value='接着处理'
    input.dispatchEvent(new Event('input'))
    thread.open(place,'terminal:old')
    thread.setRoster([])
    thread.open(place,'terminal:source')
    expect(visible()?.querySelector('textarea')).toBe(input)
    expect(input.value).toBe('接着处理')
    visible()!.querySelector('form')!.dispatchEvent(new Event('submit',{cancelable:true}))
    await expect.poll(()=>sent).toEqual([{session_id:'source',text:'接着处理'}])
    expect(detailReads).toBe(1)
    thread.open(place,'matter:review')
    await expect.poll(()=>root.querySelector('.thing-detail')?.textContent).toContain('聚合事项')
    thread.open(place,'terminal:source')
    await expect.poll(()=>visible()?.textContent).toContain('当前记录来自 source')
    thread.close()
    thread.open(place)
    expect(thread.current()?.key).toBe('terminal:source')
    expect(visible()?.textContent).toContain('当前记录来自 source')
  } finally {thread.destroy();root.remove()}
})

it('会话只在可发送时接收手动提交，等候和短暂断线仍可写草稿', async () => {
  const host=document.createElement('section')
  document.body.replaceChildren(host)
  const place:Place={key:'p:0000000000000021',name:'花园',line:null,status:null,waiting:null,unseen:false,moving:false,updatedAt:1,matterIds:[],messageIds:[],sessionIds:['draft-test']}
  let status='running',live=false,unavailable=false
  const sent:unknown[]=[]
  const thread=mountTerminalThread({host,agent:'codex',id:'draft-test',ended:()=>false,place:()=>place,onStatus(){},onWaiting(){},
    call:async(_method,path,body)=>{
      if (path.startsWith('/v1/cli/sessions')) {
        if(unavailable)throw Error('offline')
        return {sessions:[{session_id:'draft-test',source:'codex',status,live_window:live}]}
      }
      if(path==='/v1/cli/session-say'){sent.push(body);return {ok:true}}
      return {items:[]}
    },
  })
  try {
    const input=host.querySelector('textarea')!
    const send=host.querySelector<HTMLButtonElement>('button[type=submit]')!
    const submit=()=>host.querySelector('form')!.dispatchEvent(new Event('submit',{cancelable:true}))
    await expect.poll(()=>input.disabled).toBe(false)
    input.focus()
    input.value='我补充一件事';input.dispatchEvent(new Event('input'))
    expect(send.disabled).toBe(true)
    submit()
    live=true;status='waiting';await thread.refresh()
    expect(send.disabled).toBe(true)
    submit()
    status='running';await thread.refresh()
    expect(send.disabled).toBe(false)
    unavailable=true;await thread.refresh()
    expect(send.disabled).toBe(true)
    submit()
    unavailable=false;await thread.refresh()
    expect(send.disabled).toBe(false)
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('我补充一件事')
    expect(sent).toEqual([])
    submit()
    await expect.poll(()=>sent).toEqual([{session_id:'draft-test',text:'我补充一件事'}])
  }finally{thread.destroy();host.remove()}
})

it('迟到的发送失败把原话还给重开的会话，保留后写的内容',async()=>{
  let reject!:()=>void
  const delivery=new Promise<void>((_resolve,fail)=>{reject=()=>fail(Error('cli_session_busy'))})
  const id='late-rejected'
  const place:Place={key:'p:0000000000000021',name:'花园',line:null,status:null,waiting:null,unseen:false,moving:false,updatedAt:1,matterIds:[],messageIds:[],sessionIds:[id]}
  const host=document.createElement('section');document.body.replaceChildren(host)
  const mount=()=>mountTerminalThread({host,agent:'codex',id,ended:()=>false,place:()=>place,onStatus(){},onWaiting(){},call:async(method,path)=>{
    if(method==='POST')return delivery
    if(path.startsWith('/v1/cli/sessions'))return {sessions:[{session_id:id,source:'codex',status:'idle'}]}
    return {items:[]}
  }})
  let thread=mount()
  try{
    const input=()=>host.querySelector('textarea')!
    const write=(value:string)=>{input().value=value;input().dispatchEvent(new Event('input'))}
    await expect.poll(()=>input().disabled).toBe(false)
    write('先说的');host.querySelector('form')!.dispatchEvent(new Event('submit',{cancelable:true}))
    write('后写的')
    thread.destroy();thread=mount()
    await expect.poll(()=>input().disabled).toBe(false)
    expect(input().value).toBe('后写的')
    reject()
    await expect.poll(()=>input().value).toBe('先说的\n后写的')
  }finally{thread.destroy();host.remove()}
})

it('断线前的空闲快照不能在重连后解锁发送',async()=>{
  const id='stale-connection',host=document.createElement('section');document.body.replaceChildren(host)
  const place:Place={key:'p:0000000000000021',name:'花园',line:null,status:null,waiting:null,unseen:false,moving:false,updatedAt:1,matterIds:[],messageIds:[],sessionIds:[id]}
  let reads=0,release!:()=>void
  const oldRead=new Promise<void>(resolve=>{release=resolve})
  const thread=mountTerminalThread({host,agent:'codex',id,ended:()=>false,place:()=>place,onStatus(){},onWaiting(){},call:async(_method,path)=>{
    if(!path.startsWith('/v1/cli/sessions'))return {items:[]}
    const read=++reads;if(read===2)await oldRead
    return {sessions:[{session_id:id,status:read===2?'idle':'waiting'}]}
  }})
  const avail=()=>document.dispatchEvent(new Event('desk-cc-availability'))
  try{
    const input=host.querySelector('textarea')!,send=host.querySelector<HTMLButtonElement>('button[type=submit]')!
    await expect.poll(()=>input.disabled).toBe(false)
    input.value='重连草稿';input.dispatchEvent(new Event('input'))
    const old=thread.refresh()
    document.documentElement.setAttribute('data-desk-cc-stopped','');avail()
    document.documentElement.removeAttribute('data-desk-cc-stopped');avail()
    release();await old
    expect(send.disabled).toBe(true)
    await expect.poll(()=>reads).toBeGreaterThan(2)
    expect(input.value).toBe('重连草稿')
  }finally{document.documentElement.removeAttribute('data-desk-cc-stopped');thread.destroy();host.remove()}
})

it('不在近期名单的旧任务仍能按话题里的进展打开，不把原来的失败换成已答复', () => {
  const root = document.createElement('section')
  root.innerHTML = `<h1 class="thing-name"></h1><div class="thing-status"><span class="thing-agent"></span><span class="thing-state"></span></div>
    <div class="thing-sessions"></div><div class="thing-content"></div>`
  const target = { kind: 'matter' as const, id: 'login' }
  const place: Place = {
    key: 'p:0000000000000000', name: '登录', line: '验证手机', status: 'failed', waiting: null, unseen: false, moving: false,
    updatedAt: 100, matterIds: ['copy', 'login'], messageIds: [], sessionIds: [],
    progress: { state: 'failed', summary: '没做成', next: '排查原因', at: 20, blocked: 1, target },
  }
  const thread = mountThingThread({
    root, call: async () => ({}), openTask: async () => {}, closeTask() {}, home() {}, onSession() {}, onWaiting() {},
  })
  try {
    const item = thread.linkedItem(place, target)!
    expect(item).toMatchObject({ status: 'failed', updatedAt: 20, title: '验证手机' })
    expect(thread.linkedItem(place, { kind: 'matter', id: 'copy' })?.status).toBe('replied')
    thread.open(place, item.key, item)
    expect(root.querySelector('.thing-state')?.textContent).toBe('没做成')
  } finally { thread.destroy() }
})
