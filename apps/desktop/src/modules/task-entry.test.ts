import {afterEach, beforeEach, expect, it, vi} from 'vitest'
import {Window} from 'happy-dom'

// The existing dialog tests use this small DOM surface; events drive the real module.
class Dialog {
  className = ''; innerHTML = ''; open = false; removed = false
  listeners: Record<string, (event: any) => void> = {}
  controls = new Map<string, any>()
  setAttribute() {}
  addEventListener(name: string, fn: (event: any) => void) { this.listeners[name] = fn }
  querySelector(selector: string) {
    if (!this.controls.has(selector)) this.controls.set(selector, {focus() {}, addEventListener() {}, disabled: false})
    return this.controls.get(selector)
  }
  querySelectorAll() { return [] }
  showModal() { this.open = true }
  close() { this.open = false; this.listeners.close?.({}) }
  remove() { this.removed = true }
  event(type: string, target: Record<string, unknown> = {}) {
    this.listeners[type]?.({preventDefault() {}, target: {...target, closest() { return this }}})
  }
  edit(name: string, value: string) { this.event('input', {name, value}) }
  choose(name: string, value: string) { this.event('change', {name, value}) }
  click(action: string) { this.event('click', {dataset: {entryAction: action}}) }
  submit() { this.event('submit') }
}
let dialog: Dialog
let memory: Map<string, string>
const storage = {getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => {memory.set(key, value)}, removeItem: (key: string) => {memory.delete(key)}}
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
const capabilities = {version: 1, permissions: 'task', configuration: 'task-policy', completion: 'native', stop: 'confirmed', background: 'tracked', features: {nativeResume: true, attachments: true, executionSettings: true, modelCatalog: true}}
const options = () => ({status: 'ready', defaultProviderId: 'codex', providers: [{id: 'codex', displayName: 'Codex', available: true, capabilities}], projects: [{id: 'p-0123456789abcdef0123', name: '同名项目', path: '/projects/example', providerId: 'codex'}]})
const result = (requestId: string) => ({receipt: {requestId, taskId: 'aabbccdd', matterId: 'aabbccdd', runId: 'RUN', acceptedAt: 10}, task: {id: 'aabbccdd'}})
const drafts: Array<Record<string, any>> = []
function api(override?: (method: string, path: string, body?: Record<string, any>) => Promise<unknown>) {
  return async (method: 'GET'|'POST', path: string, body?: Record<string, any>) => {
    if (override) { const response = await override(method, path, body); if (response !== undefined) return response }
    if (path === '/v1/workbench/entry-options') return options()
    if (path.startsWith('/v1/matter/create-receipt?')) throw Error('entry_not_found')
    if (path === '/v1/matter/create') { drafts.push(structuredClone(body!)); return result(body!.requestId) }
    throw Error(`Unexpected API ${method} ${path}`)
  }
}
beforeEach(() => {
  memory = new Map(); drafts.length = 0
  vi.stubGlobal('document', {activeElement: null, body: {append() {}}, createElement() { dialog = new Dialog(); return dialog }})
})
afterEach(() => vi.unstubAllGlobals())

it('retries a failed options read in place without sending or discarding the draft', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  let reads = 0
  let finish = (_options: ReturnType<typeof options>) => {}
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path) => {
    if (path !== '/v1/workbench/entry-options') return
    if (++reads === 1) throw Error('temporary outage')
    return new Promise<ReturnType<typeof options>>(resolve => {finish = resolve})
  })})
  void entry.open({text: '原始要求', visibleMessages: [{role: 'user', text: '需要保留的讨论'}]})
  await settle()
  const footer = () => dialog.innerHTML.match(/<footer>[\s\S]*?<\/footer>/)?.[0]
  expect(footer()).toContain('重新读取交办选项')
  expect(footer()).toContain('要求和材料已保留')
  expect(dialog.innerHTML).not.toContain('type="submit"')
  dialog.edit('text', '修改后的要求')
  dialog.click('recent')
  dialog.click('retry-options')
  dialog.click('retry-options')
  expect(reads).toBe(2)
  expect(drafts).toHaveLength(0)
  finish(options())
  await settle()
  expect(dialog.open).toBe(true)
  expect(dialog.innerHTML).not.toContain('重新读取交办选项')
  expect(drafts).toHaveLength(0)
  dialog.submit()
  await settle()
  expect(drafts).toEqual([expect.objectContaining({
    text: '修改后的要求', providerId: 'codex',
    context: {source: 'owner-chat', excerpts: [{role: 'user', text: '需要保留的讨论'}]},
  })])
})

it('opens a managed preview without starting work or selecting private discussion', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({invokeWorkbenchApi: api(), storage})
  const pending = entry.open({text: '<要求>', visibleMessages: [{role: 'user', text: '私聊'}, {role: 'cc', text: '回复'}]})
  expect(entry.open({text: '重复点击不能替换原稿'})).toBe(pending)
  await settle()
  expect(dialog.innerHTML).toContain('&lt;要求&gt;')
  expect(dialog.innerHTML).toContain('随手交办')
  expect(dialog.innerHTML).not.toMatch(/type="checkbox"[^>]* checked/)
  expect(storage.getItem('cc.task-entry.window.v1')).not.toContain('私聊')
  expect(drafts).toEqual([])
  dialog.submit(); await settle()
  expect((await pending)?.receipt.taskId).toBe('aabbccdd')
  expect(drafts[0]).toMatchObject({text: '<要求>', target: {kind: 'managed'}})
  expect(drafts[0]).not.toHaveProperty('context')
})

it('only submits selected real recent messages, with cc mapped to assistant', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const messages = Array.from({length: 12}, (_, index) => ({role: index % 2 ? 'cc' : 'user', text: `公开 ${index}`}))
  const entry = createTaskEntry({invokeWorkbenchApi: api(), storage})
  const pending = entry.open({text: '整理', visibleMessages: [...messages, {role: 'system', text: '系统'}, {role: 'error', text: '错误'}, {role: 'cc', text: '尚未完成', pending: true}] as any})
  await settle(); dialog.click('recent'); dialog.event('change', {name: 'excerpt', value: '0', checked: false}); dialog.submit(); await settle()
  await pending
  expect(drafts[0]?.context).toEqual({source: 'owner-chat', excerpts: messages.slice(3).map(m => ({role: m.role === 'cc' ? 'assistant' : 'user', text: m.text}))})
  expect(dialog.innerHTML).not.toContain('尚未完成')
})

it('shows formatted discussion with inspectable user source, but submits original selected excerpts', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const messages = [
    {role:'user' as const,text:'\n\n**原样要求**\r\n\r\n    原样缩进'},
    {role:'cc' as const,text:'## 完成\n\n**已整理**\n\n- 文档\n\n```js\nconst value = 1\n```\n\n| 项目 | 状态 |\n| --- | --- |\n| 文档 | 好了 |\n\n<script>alert(1)</script>\n\n[坏链接](javascript:alert(1))\n\n![外部图片](https://example.test/image.png)'},
  ]
  const entry = createTaskEntry({invokeWorkbenchApi:api(),storage})
  const pending = entry.open({text:'继续做',visibleMessages:messages})
  await settle()
  const document=new Window().document;document.body.innerHTML=dialog.innerHTML
  const user=document.querySelector('.task-entry-excerpt')!
  expect(user.querySelector('.cc-readable-markdown strong')?.textContent).toBe('原样要求')
  const source=user.querySelector('details')!;source.open=true
  expect(source.querySelector('pre code')?.textContent).toBe(messages[0]!.text)
  expect(dialog.innerHTML).toContain('<h2>完成</h2>')
  expect(dialog.innerHTML).toContain('<strong>已整理</strong>')
  expect(dialog.innerHTML).toContain('<ul>')
  expect(dialog.innerHTML).toContain('<pre><code class="language-js">const value = 1')
  expect(dialog.innerHTML).toContain('<table>')
  expect(dialog.innerHTML).not.toContain('<script>')
  expect(dialog.innerHTML).not.toContain('href="javascript:')
  expect(dialog.innerHTML).not.toContain('https://example.test/image.png')
  dialog.click('recent'); dialog.submit(); await settle(); await pending
  expect(drafts[0]?.context).toEqual({source:'owner-chat',excerpts:messages.map(m=>({role:m.role==='cc'?'assistant':'user',text:m.text}))})
})

it('uses the options catalog ID and retains canceled edited requirements', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({invokeWorkbenchApi: api(), storage})
  let pending = entry.open({text: '原稿'}); await settle()
  dialog.edit('text', '更明确的要求'); dialog.choose('project', 'p-0123456789abcdef0123'); dialog.click('cancel')
  expect(await pending).toBeNull()
  pending = entry.open({text: '原稿'}); await settle()
  expect(dialog.innerHTML).toContain('更明确的要求')
  dialog.submit(); await settle(); await pending
  expect(drafts[0]).toMatchObject({text: '更明确的要求', target: {kind: 'project', projectId: 'p-0123456789abcdef0123'}})
  expect(drafts[0]).not.toHaveProperty('path')
})

it('keeps a newer edited draft when the previous request is accepted', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  let finish!: (value: unknown) => void
  const onAccepted = vi.fn(async () => {})
  const entry = createTaskEntry({invokeWorkbenchApi: api(async (_method, path, body) => {
    if (path === '/v1/matter/create') { drafts.push(structuredClone(body!)); return await new Promise(resolve => {finish = resolve}) }
  }), storage, onAccepted})
  const pending = entry.open({text: '第一份'}); await settle(); dialog.submit(); await settle()
  dialog.edit('text', '再补一份要求'); dialog.submit(); await settle()
  expect(drafts).toHaveLength(1)
  finish(result(drafts[0]!.requestId)); await settle()
  expect(dialog.open).toBe(true)
  expect(dialog.innerHTML).toContain('再补一份要求')
  dialog.click('accepted'); expect(await pending).toBeNull()
  expect(onAccepted).toHaveBeenCalledExactlyOnceWith(result(drafts[0]!.requestId))
  const reopened = entry.open({text: ''}); await settle()
  expect(dialog.innerHTML).toContain('再补一份要求')
  dialog.click('cancel'); await reopened
})

it('recovers an unknown submission after reload before consulting changed options', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({invokeWorkbenchApi: api(async (_method, path, body) => {
    if (path === '/v1/matter/create') { drafts.push(structuredClone(body!)); throw Error('network disconnected') }
  }), storage})
  const first = entry.open({text: '不会重复'}); await settle(); dialog.submit(); await settle(); dialog.click('cancel'); await first
  let optionsRead = false
  const restored = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path) => {
    if (path.startsWith('/v1/matter/create-receipt?')) return result(drafts[0]!.requestId)
    if (path === '/v1/workbench/entry-options') {optionsRead = true; throw Error('unavailable')}
  })})
  const second = restored.open({text: '不会重复'}); await settle()
  expect((await second)?.receipt.requestId).toBe(drafts[0]!.requestId)
  expect(optionsRead).toBe(false)
  expect(drafts).toHaveLength(1)
})

it('retries the immutable unknown request with its original UUID even after editing', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path, body) => {
    if (path === '/v1/matter/create') {
      drafts.push(structuredClone(body!))
      if (drafts.length === 1) throw Error('offline')
      return result(body!.requestId)
    }
  })})
  const pending = entry.open({text: '已送出的要求'}); await settle(); dialog.submit(); await settle()
  dialog.edit('text', '稍后另做'); dialog.submit(); await settle()
  expect(drafts).toHaveLength(2)
  expect(drafts[1]).toEqual(drafts[0])
  expect(drafts[0]!.requestId).toMatch(/^[a-f0-9-]{14}4[a-f0-9-]{21}$/)
  expect(dialog.innerHTML).toContain('稍后另做')
  dialog.click('cancel'); await pending
})

it('rejects mismatched receipts and keeps requirements when no executor is available', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path) => {
    if (path === '/v1/workbench/entry-options') return {...options(), status: 'needs_connection', defaultProviderId: null, providers: [], reason: {code: 'unavailable_provider', message: '先连接一个执行者'}}
  })})
  const pending = entry.open({text: '保留要求'}); await settle(); dialog.submit(); await settle()
  expect(drafts).toHaveLength(0); expect(dialog.innerHTML).toContain('先连接一个执行者')
  dialog.click('cancel'); await pending
  const second = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path) => {
    if (path === '/v1/matter/create') return result('wrong-request')
  })})
  const next = second.open({text: '保留要求'}); await settle(); dialog.submit(); await settle()
  expect(dialog.open).toBe(true); expect(dialog.innerHTML).toContain('保留要求')
  dialog.click('cancel'); expect(await next).toBeNull()
})

it('does not resurrect a request when its closed preview finishes after recovery', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  let finish!: (value: unknown) => void, accepted = false
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path, body) => {
    if (path === '/v1/matter/create') {drafts.push(structuredClone(body!)); return new Promise(resolve => {finish = resolve})}
    if (path.startsWith('/v1/matter/create-receipt?') && accepted) return result(drafts[0]!.requestId)
  })})
  const first = entry.open({text: '同一件事'}); await settle(); dialog.submit(); await settle(); dialog.click('cancel'); await first
  accepted = true
  const recovered = entry.open({text: '同一件事'}); await settle(); await recovered
  finish(result(drafts[0]!.requestId)); await settle()
  expect(storage.getItem('cc.task-entry.window.v1')).toBeNull()
})

it('reserves uploaded materials across unknown results and submits only ready metadata', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const {createWorkbenchAttachments} = await import('./workbench-attachments.js')
  let attachments!: ReturnType<typeof createWorkbenchAttachments>
  const discarded: string[] = []
  const entry = createTaskEntry({storage, createAttachments: deps => (attachments = createWorkbenchAttachments({...deps, encode: async () => 'aGVsbG8='})), invokeWorkbenchApi: api(async (_method, path, body) => {
    if (path === '/v1/workbench/attachment') return {attachment: {id: body!.id, name: body!.name, mime: body!.mime, size: 5, sha256: 'a'.repeat(64)}}
    if (path === '/v1/workbench/discard-attachment') {discarded.push(body!.id); return {ok: true}}
    if (path === '/v1/matter/create') {drafts.push(structuredClone(body!)); throw Error('offline')}
  })})
  const first = entry.open({text: ''}); await settle()
  const state = JSON.parse(storage.getItem('cc.task-entry.window.v1')!)
  await attachments.add(`entry:${state.draftId}`, [new File(['hello'], 'notes.txt', {type: 'text/plain'})]); await settle()
  dialog.submit(); await settle()
  expect(drafts[0]?.attachmentIds).toHaveLength(1)
  expect(drafts[0]?.draftId).toBe(state.draftId)
  dialog.click('cancel'); await first
  const second = entry.open({text: ''}); await settle()
  attachments.remove(`entry:${state.draftId}`, drafts[0]!.attachmentIds[0]); await settle()
  expect(discarded).toEqual([])
  dialog.click('cancel'); await second
})

it('rejects oversized selected material without sending or silently truncating it', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api()})
  const pending = entry.open({text: '要求', visibleMessages: [{role: 'user', text: '长'.repeat(8001)}]})
  await settle(); dialog.click('recent'); dialog.submit(); await settle()
  expect(drafts).toHaveLength(0)
  expect(dialog.innerHTML).toContain('长'.repeat(8001))
  dialog.click('cancel'); await pending
})

it('uses the shared composed prompt boundary, including selected context labels, before creating',async()=>{
  const {createTaskEntry}=await import('./task-entry.js')
  const {composeEntryPrompt,ENTRY_LIMITS}=await import('../shared/task-entry-contract.js')
  const context={excerpts:[{role:'user' as const,text:'x'.repeat(8000)}]}
  const remaining=ENTRY_LIMITS.text-composeEntryPrompt({text:'',context}).length
  const entry=createTaskEntry({storage,invokeWorkbenchApi:api()})
  const pending=entry.open({text:'y'.repeat(remaining+1),visibleMessages:[{role:'user',text:context.excerpts[0]!.text}]})
  await settle();dialog.click('recent');dialog.submit();await settle()
  expect(drafts).toHaveLength(0)
  expect(dialog.innerHTML).toContain('合计过长')
  dialog.edit('text','y'.repeat(remaining));dialog.submit();await settle();await pending
  expect(drafts).toHaveLength(1)
  expect(composeEntryPrompt(drafts[0] as any)).toHaveLength(20_000)
})

it.each(['invalid_text', 'project_stale', 'attachment_changed'])('lets a request rejected with %s be corrected without reusing its payload identity', async rejection => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path, body) => {
    if (path === '/v1/matter/create') {
      drafts.push(structuredClone(body!))
      if (drafts.length === 1) throw Error(rejection)
      return result(body!.requestId)
    }
  })})
  const pending = entry.open({text: '旧稿'}); await settle(); dialog.submit(); await settle()
  dialog.edit('text', '已修正要求'); dialog.submit(); await settle()
  expect(drafts[1]?.text).toBe('已修正要求')
  expect(drafts[1]?.requestId).not.toBe(drafts[0]?.requestId)
  await pending
})

it.each(['creation_conflict','unavailable_provider'])('preserves an unknown identity after POST %s even when the current draft is edited',async code=>{
  const {createTaskEntry}=await import('./task-entry.js')
  const entry=createTaskEntry({storage,invokeWorkbenchApi:api(async(_method,path,body)=>{
    if(path==='/v1/matter/create'){
      drafts.push(structuredClone(body!))
      if(drafts.length===1)throw Error(code)
      return result(body!.requestId)
    }
  })})
  const pending=entry.open({text:'已送出的旧要求'});await settle();dialog.submit();await settle()
  dialog.edit('text','尚未交办的新要求');dialog.submit();await settle()
  expect(drafts[1]).toEqual(drafts[0])
  expect(dialog.innerHTML).toContain('尚未交办的新要求')
  dialog.click('cancel');await pending
})

it('blocks incomplete attachments and then sends the ready attachment identity', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const {createWorkbenchAttachments} = await import('./workbench-attachments.js')
  let attachments!: ReturnType<typeof createWorkbenchAttachments>, finish!: () => void
  const entry = createTaskEntry({storage, createAttachments: deps => (attachments = createWorkbenchAttachments({...deps, encode: async () => 'aGVsbG8='})), invokeWorkbenchApi: api(async (_method, path, body) => {
    if (path === '/v1/workbench/attachment') {await new Promise<void>(resolve => {finish = resolve}); return {attachment: {id: body!.id, name: body!.name, mime: body!.mime, size: 5, sha256: 'b'.repeat(64)}}}
  })})
  const pending = entry.open({text: '一起处理文件'}); await settle()
  const state = JSON.parse(storage.getItem('cc.task-entry.window.v1')!)
  const upload = attachments.add(`entry:${state.draftId}`, [new File(['hello'], 'notes.txt', {type: 'text/plain'})]); await settle()
  dialog.submit(); await settle(); expect(drafts).toHaveLength(0)
  finish(); await upload; dialog.submit(); await settle(); await pending
  expect(drafts[0]?.attachmentIds).toHaveLength(1)
})

it('inherits the chosen catalog project executor and preserves explicit execution choices', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path) => {
    if (path === '/v1/workbench/entry-options') return {...options(), providers: [...options().providers, {id: 'claude', displayName: 'Claude', available: true, capabilities}], projects: [{...options().projects[0], providerId: 'claude'}]}
  })})
  const pending = entry.open({text: '在项目里处理'}); await settle()
  dialog.choose('project', 'p-0123456789abcdef0123'); dialog.choose('defaults', 'native')
  dialog.event('change', {id: 'task-entry-model', value: 'provided-model'})
  dialog.event('change', {id: 'task-entry-effort', value: 'high'})
  dialog.submit(); await settle(); await pending
  expect(drafts[0]).toMatchObject({providerId: 'claude', execution: {defaults: 'native', model: 'provided-model', reasoningEffort: 'high'}})
})
it('keeps requirements after a definitively expired request and allocates a new ID only on the next explicit submit',async()=>{
  const {createTaskEntry}=await import('./task-entry.js')
  const entry=createTaskEntry({storage,invokeWorkbenchApi:api(async(_method,path,body)=>{
    if(path==='/v1/matter/create'){drafts.push(structuredClone(body!));if(drafts.length===1)throw Error('entry_expired');return result(body!.requestId)}
  })})
  const pending=entry.open({text:'保留这份要求'});await settle();dialog.submit();await settle()
  expect(drafts).toHaveLength(1);expect(dialog.innerHTML).toContain('保留这份要求')
  dialog.submit();await settle()
  expect(drafts).toHaveLength(2);expect(drafts[1]?.requestId).not.toBe(drafts[0]?.requestId)
  expect(drafts[1]?.text).toBe('保留这份要求');await pending
})


it('preselects a project by its path, inherits its executor, and submits only the catalog ID', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path) => {
    if (path === '/v1/workbench/entry-options') return {...options(), providers: [...options().providers, {id: 'claude', displayName: 'Claude', available: true, capabilities}], projects: [{...options().projects[0], providerId: 'claude'}]}
  })})
  const pending = entry.open({text: '在当前项目处理', projectPath: '/projects/example'}); await settle()
  expect(dialog.innerHTML).toContain('项目：同名项目')
  expect(JSON.parse(storage.getItem('cc.task-entry.window.v1')!)).toMatchObject({target: {kind: 'project', projectId: 'p-0123456789abcdef0123'}, providerId: 'claude'})
  dialog.submit(); await settle(); await pending
  expect(drafts[0]).toMatchObject({target: {kind: 'project', projectId: 'p-0123456789abcdef0123'}, providerId: 'claude'})
  expect(drafts[0]).not.toHaveProperty('projectPath')
  expect(drafts[0]).not.toHaveProperty('path')
})

it('retains edited requirements, attachments, and execution when reopening the same project', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const {createWorkbenchAttachments} = await import('./workbench-attachments.js')
  let attachments!: ReturnType<typeof createWorkbenchAttachments>
  const entry = createTaskEntry({storage, createAttachments: deps => (attachments = createWorkbenchAttachments({...deps, encode: async () => 'aGVsbG8='})), invokeWorkbenchApi: api(async (_method, path, body) => {
    if (path === '/v1/workbench/attachment') return {attachment: {id: body!.id, name: body!.name, mime: body!.mime, size: 5, sha256: 'a'.repeat(64)}}
  })})
  const first = entry.open({text: '原稿', projectPath: '/projects/example'}); await settle()
  dialog.edit('text', '编辑后保留'); dialog.choose('defaults', 'native')
  dialog.event('change', {id: 'task-entry-model', value: 'selected-model'})
  const state = JSON.parse(storage.getItem('cc.task-entry.window.v1')!)
  await attachments.add(`entry:${state.draftId}`, [new File(['hello'], 'notes.txt', {type: 'text/plain'})]); await settle()
  dialog.click('cancel'); await first
  const second = entry.open({text: '', projectPath: '/projects/example'}); await settle()
  dialog.choose('project', 'p-0123456789abcdef0123')
  expect(dialog.innerHTML).toContain('编辑后保留')
  expect(dialog.innerHTML).toContain('notes.txt')
  expect(JSON.parse(storage.getItem('cc.task-entry.window.v1')!)).toMatchObject({draftId: state.draftId, execution: {defaults: 'native', model: 'selected-model', reasoningEffort: null}})
  dialog.submit(); await settle(); await second
  expect(drafts[0]).toMatchObject({text: '编辑后保留', draftId: state.draftId, execution: {defaults: 'native', model: 'selected-model', reasoningEffort: null}})
  expect(drafts[0]?.attachmentIds).toHaveLength(1)
})

it('keeps requirements and materials when changing the hinted project but resets execution for the new destination', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const {createWorkbenchAttachments} = await import('./workbench-attachments.js')
  let attachments!: ReturnType<typeof createWorkbenchAttachments>
  const entry = createTaskEntry({storage, createAttachments: deps => (attachments = createWorkbenchAttachments({...deps, encode: async () => 'aGVsbG8='})), invokeWorkbenchApi: api(async (_method, path, body) => {
    if (path === '/v1/workbench/entry-options') return {...options(), providers: [...options().providers, {id: 'claude', displayName: 'Claude', available: true, capabilities}], projects: [...options().projects, {id: 'p-11111111111111111111', name: '第二项目', path: '/projects/second', providerId: 'claude'}]}
    if (path === '/v1/workbench/attachment') return {attachment: {id: body!.id, name: body!.name, mime: body!.mime, size: 5, sha256: 'b'.repeat(64)}}
  })})
  const first = entry.open({text: '原稿', projectPath: '/projects/example'}); await settle()
  dialog.edit('text', '已有要求'); dialog.choose('defaults', 'native')
  dialog.event('change', {id: 'task-entry-model', value: 'old-project-model'})
  const state = JSON.parse(storage.getItem('cc.task-entry.window.v1')!)
  await attachments.add(`entry:${state.draftId}`, [new File(['hello'], 'notes.txt', {type: 'text/plain'})]); await settle()
  dialog.click('cancel'); await first
  const second = entry.open({text: '不同来源文本', projectPath: '/projects/second'}); await settle()
  expect(dialog.innerHTML).toContain('已有要求')
  expect(dialog.innerHTML).toContain('notes.txt')
  expect(dialog.innerHTML).toContain('项目：第二项目')
  expect(JSON.parse(storage.getItem('cc.task-entry.window.v1')!)).toMatchObject({draftId: state.draftId, providerId: 'claude', execution: {defaults: 'provider', model: null, reasoningEffort: null}})
  dialog.submit(); await settle(); await second
  expect(drafts[0]).toMatchObject({text: '已有要求', draftId: state.draftId, target: {kind: 'project', projectId: 'p-11111111111111111111'}, providerId: 'claude'})
  expect(drafts[0]?.attachmentIds).toHaveLength(1)
})

it('blocks a missing hinted project until the owner explicitly chooses another destination', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api()})
  const pending = entry.open({text: '保留要求', projectPath: '/projects/missing'}); await settle()
  expect(dialog.innerHTML).toContain('所选项目暂不可用，请在更多设置里重新选择。')
  expect(dialog.innerHTML).toContain('<option value="" selected disabled>')
  expect(dialog.innerHTML).toContain('type="submit" disabled')
  dialog.submit(); await settle(); expect(drafts).toHaveLength(0)
  dialog.choose('project', 'managed'); dialog.submit(); await settle(); await pending
  expect(drafts[0]).toMatchObject({text: '保留要求', target: {kind: 'managed'}})
})

it('keeps the explicitly chosen destination when project options finish loading later', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  let finish!: (value: unknown) => void
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path) => {
    if (path === '/v1/workbench/entry-options') return await new Promise(resolve => {finish = resolve})
  })})
  const pending = entry.open({text: '手动选择优先', projectPath: '/projects/example'}); await settle()
  dialog.choose('project', 'managed')
  finish(options()); await settle()
  expect(JSON.parse(storage.getItem('cc.task-entry.window.v1')!).target).toEqual({kind: 'managed'})
  dialog.submit(); await settle(); await pending
  expect(drafts[0]?.target).toEqual({kind: 'managed'})
})

it.each(['offline', 'invalid_text'])('does not redirect a pending %s request when opening from another project', async failure => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path, body) => {
    if (failure === 'offline' && drafts.length && path === '/v1/workbench/entry-options') throw Error('offline')
    if (path === '/v1/matter/create') {
      drafts.push(structuredClone(body!))
      if (drafts.length === 1) throw Error(failure)
      return result(body!.requestId)
    }
  })})
  const first = entry.open({text: '待确认的原稿', projectPath: '/projects/example'}); await settle()
  dialog.choose('defaults', 'native'); dialog.event('change', {id: 'task-entry-model', value: 'original-model'})
  dialog.submit(); await settle(); dialog.click('cancel'); await first
  const frozen = JSON.parse(storage.getItem('cc.task-entry.window.v1')!).pending.input
  const second = entry.open({text: '不能覆盖待确认要求', projectPath: '/projects/missing'}); await settle()
  const restored = JSON.parse(storage.getItem('cc.task-entry.window.v1')!)
  expect(restored).toMatchObject({text: '待确认的原稿', target: frozen.target, providerId: frozen.providerId, execution: frozen.execution})
  expect(restored.pending.input).toEqual(frozen)
  expect(dialog.innerHTML).toContain('上一份交办仍需确认')
  expect(dialog.innerHTML).not.toContain('所选项目暂不可用，请在更多设置里重新选择。')
  if (failure === 'offline') {
    const footer = dialog.innerHTML.match(/<footer>[\s\S]*?<\/footer>/)?.[0]
    expect(footer).toContain('确认结果 / 重试原请求')
    expect(footer).not.toContain('重新读取交办选项')
  }
  dialog.submit(); await settle(); await second
  expect(drafts[1]).toEqual(drafts[0])
})

it('blocks resubmitting a rejected request while options are unavailable', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path, body) => {
    if (path === '/v1/workbench/entry-options' && drafts.length) throw Error('offline')
    if (path === '/v1/matter/create') {
      drafts.push(structuredClone(body!))
      if (drafts.length === 1) throw Error('invalid_text')
      return result(body!.requestId)
    }
  })})
  const first = entry.open({text: '留住要求'}); await settle()
  dialog.submit(); await settle(); dialog.click('cancel'); await first
  const second = entry.open({text: '留住要求'}); await settle()
  dialog.submit(); await settle()
  expect(drafts).toHaveLength(1)
  dialog.click('cancel'); await second
})

it('requires an explicit executor change when the hinted project executor is unavailable', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path) => {
    if (path === '/v1/workbench/entry-options') return {...options(), providers: [...options().providers, {id: 'claude', displayName: 'Claude', available: false, unavailableReason: {code: 'quota_exhausted', message: 'Claude 额度暂不可用'}, capabilities}], projects: [{...options().projects[0], providerId: 'claude'}]}
  })})
  const pending = entry.open({text: '沿用项目执行者', projectPath: '/projects/example'}); await settle()
  const footer = dialog.innerHTML.match(/<footer>[\s\S]*?<\/footer>/)?.[0]
  expect(footer).toContain('Claude 额度暂不可用')
  expect(footer).toContain('data-entry-action="choose-provider"')
  expect(footer).not.toContain('type="submit"')
  expect(JSON.parse(storage.getItem('cc.task-entry.window.v1')!).providerId).toBe('claude')
  dialog.submit(); await settle(); expect(drafts).toHaveLength(0)
  dialog.choose('provider', 'codex'); dialog.submit(); await settle(); await pending
  expect(drafts[0]?.providerId).toBe('codex')
})

it('does not present an available executor as selected when the default is missing', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({storage, invokeWorkbenchApi: api(async (_method, path) => {
    if (path === '/v1/workbench/entry-options') return {
      ...options(), status: 'needs_connection', defaultProviderId: null,
      reason: {code: 'unavailable_provider', message: '默认执行者不可用'},
    }
  })})
  const pending = entry.open({text: '保留这份要求'}); await settle()
  expect(dialog.innerHTML).toContain('<option value="" selected disabled>请选择执行者</option>')
  expect(dialog.innerHTML).toContain('data-entry-action="choose-provider"')
  expect(dialog.innerHTML).toContain('默认执行者不可用')
  expect(drafts).toHaveLength(0)
  dialog.choose('provider', 'codex')
  expect(dialog.innerHTML).not.toContain('默认执行者不可用')
  expect(dialog.innerHTML).not.toContain('data-entry-action="choose-provider"')
  dialog.submit(); await settle(); await pending
  expect(drafts[0]).toMatchObject({text: '保留这份要求', providerId: 'codex'})
})

it('the independent-workspace checkbox (2026-10-07) only appears for a project and puts isolation on the target', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({invokeWorkbenchApi: api(), storage})
  const pending = entry.open({text: '并行做一件事'}); await settle()
  expect(dialog.innerHTML).not.toContain('name="isolation"')
  dialog.choose('project', 'p-0123456789abcdef0123')
  expect(dialog.innerHTML).toContain('name="isolation"')
  dialog.event('change', {name: 'isolation', checked: true})
  dialog.event('change', {name: 'isolation', checked: false})
  dialog.event('change', {name: 'isolation', checked: true})
  dialog.submit(); await settle(); await pending
  expect(drafts.at(-1)).toMatchObject({target: {kind: 'project', projectId: 'p-0123456789abcdef0123', isolation: 'worktree'}})
})

it('until (对标 #9) only shows with an independent workspace and goes out as {command,maxRounds}; unticking drops it', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({invokeWorkbenchApi: api(), storage})
  const pending = entry.open({text: '修到测试通过'}); await settle()
  dialog.choose('project', 'p-0123456789abcdef0123')
  expect(dialog.innerHTML).not.toContain('name="until"')
  dialog.event('change', {name: 'isolation', checked: true})
  expect(dialog.innerHTML).toContain('name="until"')
  expect(dialog.innerHTML).toContain('没开放行规则时，执行者每一步照样要你点')
  dialog.event('change', {name: 'untilRounds', value: '5'})
  dialog.event('change', {name: 'until', value: ' bun run test '})
  dialog.submit(); await settle(); await pending
  expect(drafts.at(-1)).toMatchObject({until: {command: 'bun run test', maxRounds: 5}})
})

it('until is dropped when the independent workspace is unticked', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({invokeWorkbenchApi: api(), storage})
  const pending = entry.open({text: '修'}); await settle()
  dialog.choose('project', 'p-0123456789abcdef0123')
  dialog.event('change', {name: 'isolation', checked: true})
  dialog.event('change', {name: 'until', value: 'bun run test'})
  dialog.event('change', {name: 'isolation', checked: false})
  dialog.submit(); await settle(); await pending
  expect(drafts.at(-1)).not.toHaveProperty('until')
})

it('终端新交办可改摘录和执行者，按完整目录定位，同名的其他目录需重新选择', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const {placeKey} = await import('../../../../src/features/roster/places-reader')
  const catalog = options()
  catalog.providers.push({...catalog.providers[0]!, id:'agy', displayName:'Agy'})
  const entry = createTaskEntry({invokeWorkbenchApi: api(async (_method, path) => path.endsWith('/entry-options') ? catalog : undefined), storage})
  const previous = entry.open({text:'CC 草稿'})
  await settle()
  dialog.edit('text', 'CC 私下改过的要求')
  dialog.click('cancel')
  await previous
  const terminal = {sessionId:'history', placeKey:placeKey('/projects/example')}
  const preview = entry.open({text:'来自这次会话的摘录', terminal})
  await vi.waitFor(() => expect(dialog.innerHTML).toContain('项目：同名项目'))
  expect(dialog.innerHTML).toContain('新交办')
  expect(dialog.innerHTML).toContain('交给 Codex 接着做')
  expect(dialog.innerHTML).not.toContain('CC 私下改过的要求')
  expect(drafts).toHaveLength(0)
  dialog.edit('text','只带我改过的那段摘录')
  dialog.choose('provider','agy')
  expect(dialog.innerHTML).toContain('交给 Agy 接着做')
  dialog.submit()
  await preview
  expect(drafts[0]).toMatchObject({text:'只带我改过的那段摘录', providerId:'agy', target:{kind:'project',projectId:catalog.projects[0]!.id}})
  expect(drafts[0]).not.toHaveProperty('context')

  const other = entry.open({text:'另一次会话', terminal:{sessionId:'elsewhere',placeKey:placeKey('/other/example')}})
  await vi.waitFor(() => expect(dialog.innerHTML).toContain('选择新交办的位置'))
  dialog.submit()
  await settle()
  expect(drafts).toHaveLength(1)
  dialog.click('cancel')
  await other
  const back = entry.open({text:''})
  await settle()
  expect(dialog.innerHTML).toContain('CC 私下改过的要求')
  dialog.click('cancel')
  await back
})

it('关闭未读到选项的终端预览再开，会核对出处目录才允许交办', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  let finish!: (value: ReturnType<typeof options>) => void
  const opts = options()
  let reads = 0
  const entry = createTaskEntry({storage, invokeWorkbenchApi:api(async (_method, path) => {
    if (!path.endsWith('/entry-options')) return
    if (++reads === 1) return new Promise<typeof opts>(resolve => { finish = resolve })
    return opts
  })})
  const draft = {text:'旧会话的发言', terminal:{sessionId:'old',placeKey:'p:0000000000000000'}}
  const first = entry.open(draft)
  dialog.click('cancel')
  await first
  const next = entry.open(draft)
  await settle()
  finish(opts)
  await vi.waitFor(() => expect(dialog.innerHTML).toContain('选择新交办的位置'))
  dialog.submit()
  await settle()
  expect(drafts).toHaveLength(0)
  expect(dialog.innerHTML).toContain('选择新交办的位置')
  dialog.click('cancel')
  await next
})

it.each(['provider','project','attachment','until','untouched'])('终端已经出现新发言，重开仍保存草稿中手选的 %s', async edit => {
  const {createTaskEntry} = await import('./task-entry.js')
  const {createWorkbenchAttachments} = await import('./workbench-attachments.js')
  const {placeKey} = await import('../../../../src/features/roster/places-reader')
  const key = 'cc.task-entry.window.v1:terminal:terminal'
  const terminal = {sessionId:'terminal',placeKey:placeKey('/projects/example')}
  let attachments!: ReturnType<typeof createWorkbenchAttachments>
  const opts = options()
  opts.providers.push({...opts.providers[0]!, id:'agy', displayName:'Agy'})
  const instance = () => createTaskEntry({storage,createAttachments:deps =>
    (attachments=createWorkbenchAttachments({...deps,encode:async ()=>'aGVsbG8='})),invokeWorkbenchApi:api(async (_method,path,body) => {
    if (path.endsWith('/entry-options')) return opts
    if (path.endsWith('/attachment')) return {attachment:{id:body!.id,name:body!.name,mime:body!.mime,size:5,sha256:'1'.repeat(64)}}
  })})
  const oldText = '截至周一的摘录', newText = '截至周二的摘录'
  const initial = instance().open({terminal,text:oldText})
  await vi.waitFor(() => expect(dialog.innerHTML).toContain('项目：同名项目'))
  const draftId = JSON.parse(storage.getItem(key)!).draftId
  if (edit==='provider') dialog.choose('provider','agy')
  if (edit==='project') dialog.choose('project','managed')
  if (edit==='attachment') await attachments.add('entry:'+draftId, [new File(['hello'],'notes.txt',{type:'text/plain'})])
  if (edit==='until') {
    dialog.event('change',{name:'isolation',checked:true})
    dialog.choose('until','bun run check')
    dialog.choose('untilRounds','5')
  }
  dialog.click('cancel')
  await initial
  const next = instance().open({terminal,text:newText})
  const wanted = edit==='untouched'?newText:oldText
  expect(dialog.innerHTML).toContain(wanted)
  if (edit==='attachment') expect(dialog.innerHTML).toContain('notes.txt')
  await vi.waitFor(() => expect(dialog.innerHTML).toContain('交给 '+(edit==='provider'?'Agy':'Codex')+' 接着做'))
  dialog.submit()
  await next
  expect(drafts).toHaveLength(1)
  expect(drafts[0]).toMatchObject({text:wanted,providerId:edit==='provider'?'agy':'codex',
    target:edit==='project'?{kind:'managed'}:{kind:'project',projectId:opts.projects[0]!.id}})
  expect(drafts[0]?.draftId).toBe(draftId)
  if (edit==='attachment') expect(drafts[0]?.attachmentIds).toHaveLength(1)
  if (edit==='until') expect(drafts[0]?.until).toEqual({command:'bun run check',maxRounds:5})
})

it('同终端有新摘录时，重试未知结果仍发送同一份请求', async () => {
  const {createTaskEntry} = await import('./task-entry.js')
  const entry = createTaskEntry({storage,invokeWorkbenchApi:api(async (_method,path,body)=>{
    if (path==='/v1/matter/create'){
      drafts.push(structuredClone(body!))
      if (drafts.length===1)throw Error('transport_timeout')
      return result(body!.requestId)
    }
  })})
  const terminal={sessionId:'wait',placeKey:'p:0000000000000000'}
  const first=entry.open({terminal,text:'原摘录'})
  await vi.waitFor(()=>expect(dialog.innerHTML).toContain('选择新交办的位置'))
  dialog.choose('project','managed')
  dialog.submit();await settle()
  dialog.click('cancel');await first
  const next=entry.open({terminal,text:'最新摘录'})
  await settle()
  expect(dialog.innerHTML).toContain('重试原请求')
  expect(dialog.innerHTML).not.toContain('最新摘录')
  dialog.submit();await next
  expect(drafts).toHaveLength(2)
  expect(drafts[1]).toEqual(drafts[0])
})
