// @vitest-environment happy-dom
import {afterEach,expect,it,vi} from 'vitest'
import {openConversationTerminal,openConversationWork} from './conversation-work-detail.js'
afterEach(()=>{for(const dialog of document.querySelectorAll('dialog'))dialog.dispatchEvent(new Event('close'));vi.useRealTimers();document.body.innerHTML=''})
it('puts the secondary terminal decision before the primary decision',async()=>{
  const call=async(_method:string,path:string)=>{
    if(path.startsWith('/v1/matter?'))return {matter:{id:'matter',kind:'terminal',title:'终端'},bindings:[{surface:'cli',surfaceKey:'session'}]}
    if(path.startsWith('/v1/cli/sessions'))return {sessions:[{session_id:'session',pending:{actionable:true,hash:'abcde',tool:'Read',summary:'备份目录'}}]}
    if(path.startsWith('/v1/cli/activity'))return {items:[]}
    throw Error(path)
  }
  await openConversationWork(call,'matter',vi.fn())
  const buttons=document.querySelectorAll('dialog button[data-terminal-approval]')
  expect([...buttons].map(button=>button.textContent)).toEqual(['先不做','允许这一步'])
})

it('keeps the terminal recipient visible while composing',async()=>{
  const call=async(_method:string,path:string)=>path.startsWith('/v1/cli/sessions')
    ? {sessions:[{session_id:'named',source:'codex',displayName:'Codex 本机',status:'idle',host:{kind:'terminal',name:'Warp'}}]}
    : {items:[]}
  await openConversationTerminal(call,'named')
  const input=document.querySelector<HTMLTextAreaElement>('[data-terminal-input]')!
  expect(document.querySelector('.terminal-direct-heading')?.textContent).not.toContain('Warp')
  input.value='这句话只发给这里'
  expect(input.labels?.[0]?.textContent).toBe('对 Codex 本机 说')
  expect(input.placeholder).toBe('接着说…')
})

it('holds a terminal draft until the local session can receive an explicit send',async()=>{
  vi.useFakeTimers()
  let status='waiting',remote=false,offline=false
  const posts:unknown[]=[]
  const call=async(method:string,path:string,body?:unknown)=>{
    if(method==='POST'){posts.push(body);return {ok:true}}
    if(path.startsWith('/v1/cli/sessions')){
      if(offline)throw Error('offline')
      return {sessions:[{session_id:'busy-direct',status,live_window:true}]}
    }
    if(remote)throw Error('cli_session_remote')
    return {items:[]}
  }
  await openConversationTerminal(call,'busy-direct')
  const input=document.querySelector<HTMLTextAreaElement>('[data-terminal-input]')!
  const send=document.querySelector<HTMLButtonElement>('.terminal-compose button')!
  input.value='手动发给这一场';input.dispatchEvent(new Event('input'))
  expect(input.disabled).toBe(false);expect(send.disabled).toBe(true)
  expect(document.querySelector<HTMLElement>('.terminal-draft-hint')?.hidden).toBe(false)
  status='idle';remote=true;await vi.advanceTimersByTimeAsync(3000)
  expect(send.disabled).toBe(true);send.click()
  remote=false;await vi.advanceTimersByTimeAsync(3000)
  expect(send.disabled).toBe(false)
  offline=true;await vi.advanceTimersByTimeAsync(3000)
  expect(send.disabled).toBe(true);send.click()
  offline=false;await vi.advanceTimersByTimeAsync(3000)
  expect(posts).toEqual([])
  send.click();await vi.advanceTimersByTimeAsync(0)
  expect(posts).toEqual([{session_id:'busy-direct',text:'手动发给这一场'}])
  status='waiting';await vi.advanceTimersByTimeAsync(3000)
  input.value='下一句';input.dispatchEvent(new Event('input'))
  expect(document.querySelector('dialog p[role="status"]')?.textContent).toBe('')
  expect(document.querySelector<HTMLElement>('.terminal-draft-hint')?.hidden).toBe(false)
  status='ended';await vi.advanceTimersByTimeAsync(3000)
  expect(input.value).toBe('下一句');expect(send.disabled).toBe(false)
})

it('focuses only the requested terminal decision and retains it during a refresh',async()=>{
  vi.useFakeTimers()
  let pending={actionable:true,hash:'bcdef',tool:'Read',summary:'备份目录'}
  const call=vi.fn(async(_method:string,path:string)=>path.startsWith('/v1/cli/sessions')
    ? {sessions:[{session_id:'only-here',status:'waiting',pending}]}
    : {items:[]})
  await openConversationTerminal(call,'only-here',undefined,'abcde')
  const earlier=document.querySelector('dialog')!
  expect(earlier.contains(document.activeElement?.closest('.terminal-decision')??null)).toBe(false)
  earlier.dispatchEvent(new Event('close'))

  await openConversationTerminal(call,'only-here',undefined,'bcdef')
  const card=document.querySelector('.terminal-decision')!
  expect(document.activeElement).toBe(card)
  pending={...pending,summary:'备份目录及其说明'}
  await vi.advanceTimersByTimeAsync(3000)
  expect(document.activeElement).toBe(card)
  expect(card.textContent).toContain('备份目录及其说明')
  pending={...pending,hash:'cdefg'}
  await vi.advanceTimersByTimeAsync(3000)
  expect(document.activeElement).not.toBe(document.querySelector('.terminal-decision'))
  expect(call.mock.calls.every(([method])=>method==='GET')).toBe(true)
})

it.each([false,true])('requires a receipt for a terminal decision (ok=%s)',async ok=>{
  const call=vi.fn(async(_method:string,path:string,_body?:unknown)=>{
    if(path.startsWith('/v1/cli/sessions'))return {sessions:[{session_id:'receipt',pending:{actionable:true,hash:'abcde',tool:'Read',summary:'备份目录'}}]}
    if(path==='/v1/cli/decide')return {ok}
    return {items:[]}
  })
  await openConversationTerminal(call,'receipt',undefined,'abcde')
  document.querySelector<HTMLButtonElement>('button[data-terminal-approval="deny"]')!.click()
  await expect.poll(()=>document.querySelector('dialog p[role="status"]')?.textContent)
    .toBe(ok?'已选择先不做':'暂时确认不了这一步的处理结果')
  expect(call).toHaveBeenCalledWith('POST','/v1/cli/decide',{session_id:'receipt',hash:'abcde',decision:'deny'})
  expect(document.querySelector('.terminal-decision')===null).toBe(ok)
})

it('keeps the confirmed decision visible when later reads of terminal progress fail',async()=>{
  vi.useFakeTimers()
  let progressReadable=true
  const call=async(_method:string,path:string)=>{
    if(path.startsWith('/v1/cli/sessions'))return {sessions:[{session_id:'read-failure',pending:{actionable:true,hash:'abcde',tool:'Read',summary:'备份目录'}}]}
    if(path==='/v1/cli/decide')return {ok:true}
    if(!progressReadable)throw Error('offline')
    return {items:[]}
  }
  await openConversationTerminal(call,'read-failure',undefined,'abcde')
  document.querySelector<HTMLButtonElement>('button[data-terminal-approval="allow"]')!.click()
  await Promise.resolve()
  const note=document.querySelector('dialog p[role="status"]')!
  expect(note.textContent).toBe('已允许这一步')
  progressReadable=false
  await vi.advanceTimersByTimeAsync(3000)
  expect(note.textContent).toBe('已允许这一步')
  expect(document.querySelector('.terminal-work-summary')?.textContent).toBe('暂时读不到会话进展')
})

it('starts a new confirmation when the terminal switches to a different run',async()=>{
  vi.useFakeTimers()
  let run='one'
  const call=vi.fn(async(_method:string,path:string,_body?:unknown)=>{
    if(path.startsWith('/v1/cli/sessions'))return {sessions:[{session_id:'new-run',status:'running',run_id:run}]}
    if(path==='/v1/cli/session-stop')return {ok:true}
    return {items:[]}
  })
  await openConversationTerminal(call,'new-run')
  const stop=document.querySelector<HTMLButtonElement>('.terminal-direct-heading button:not([hidden])')!
  stop.click()
  expect(stop.textContent).toBe('再点一次，确认停止')
  run='two'
  await vi.advanceTimersByTimeAsync(3000)
  expect(stop.textContent).toBe('停止这一轮')
  stop.click()
  expect(call.mock.calls.filter(([method])=>method==='POST')).toHaveLength(0)
  stop.click()
  expect(call.mock.calls.filter(([method])=>method==='POST')).toEqual([
    ['POST','/v1/cli/session-stop',{session_id:'new-run',run_id:'two',confirmed:true}],
  ])
})

it('terminal and act matter ids never enter task APIs; only task dispatches to the workbench',async()=>{
  const openTask=vi.fn(),call=vi.fn(async(_m:string,path:string)=>{
    if(path.startsWith('/v1/matter?'))return {matter:{id:'terminal-id',kind:'terminal',title:'Terminal'},bindings:[{surface:'cli',surfaceKey:'session-real'}]}
    if(path.startsWith('/v1/cli/sessions'))return {sessions:[{session_id:'session-real',status:'running',stale:false,run_id:'run-real',last_summary:'running'}]}
    if(path.startsWith('/v1/cli/activity'))return {items:[{text:'真实进展'}]}
    if(path.endsWith('/session-stop'))return {ok:true}
    throw Error(path)
  })
  await openConversationWork(call,'terminal-id',openTask)
  expect(openTask).not.toHaveBeenCalled();expect(document.querySelector('dialog')?.textContent).toContain('真实进展')
  const stop=[...document.querySelectorAll('button')].find(b=>b.textContent==='停止这一轮')!
  stop.click();expect(call.mock.calls.some(c=>c[1].endsWith('/session-stop'))).toBe(false)
  stop.click();await expect.poll(()=>call.mock.calls.some(c=>c[1].endsWith('/session-stop'))).toBe(true)
  expect(call.mock.calls.find(c=>c[1].endsWith('/session-stop'))).toEqual(['POST','/v1/cli/session-stop',{session_id:'session-real',run_id:'run-real',confirmed:true}])
  await openConversationWork(async()=>({matter:{id:'act-id',kind:'act',title:'Consultation'},actTurns:[{steps:[{payload:{text:'consulted'}}]}]}),'act-id',openTask)
  expect(openTask).not.toHaveBeenCalled();expect(document.body.textContent).toContain('consulted')
  await openConversationWork(async()=>({matter:{id:'task-id',kind:'task'}}),'task-id',openTask)
  expect(openTask).toHaveBeenCalledWith('task-id')
})

it('a delayed delivery cannot leave a duplicate or clear a new draft in the reopened detail',async()=>{
  let acknowledge!:()=>void
  const delivered=new Promise<void>(resolve=>{acknowledge=resolve})
  const posts:unknown[]=[]
  const call=async(method:string,path:string,body?:unknown)=>{
    if(method==='POST'){posts.push(body);await delivered;return {ok:true}}
    if(path.startsWith('/v1/cli/sessions'))return {sessions:[{session_id:'late-say',status:'idle'}]}
    return {items:[]}
  }
  await openConversationTerminal(call,'late-say')
  const draft=()=>document.querySelector<HTMLTextAreaElement>('dialog textarea')!
  const send=()=>document.querySelector<HTMLButtonElement>('dialog .terminal-compose button')!
  draft().value='第一句';draft().dispatchEvent(new Event('input'));send().click()
  document.querySelector('dialog')!.dispatchEvent(new Event('close'))
  await openConversationTerminal(call,'late-say')
  expect(draft().value).toBe('')
  draft().value='第一句';draft().dispatchEvent(new Event('input'))
  expect(send().disabled).toBe(true);send().click()
  acknowledge()
  await expect.poll(()=>send().disabled).toBe(false)
  expect(draft().value).toBe('第一句')
  expect(posts).toEqual([{session_id:'late-say',text:'第一句'}])
})

it.each([false,true])('reload during delivery keeps the uncertain message separate (cancelled before reload: %s)',async cancelled=>{
  let disconnect!:()=>void
  const delivery=new Promise((_resolve,reject)=>{disconnect=()=>reject(new TypeError('Failed to fetch'))})
  const id='reload-say-'+cancelled
  const posts:unknown[]=[]
  const call=async(method:string,path:string,body?:unknown)=>{
    if(method==='POST'){posts.push(body);return delivery}
    if(path.startsWith('/v1/cli/sessions'))return {sessions:[{session_id:id,status:'idle'}]}
    return {items:[]}
  }
  await openConversationTerminal(call,id)
  const draft=()=>document.querySelector<HTMLTextAreaElement>('dialog textarea')!
  const send=()=>document.querySelector<HTMLButtonElement>('.terminal-compose button')!
  const write=(text:string)=>{draft().value=text;draft().dispatchEvent(new Event('input'))}
  write('发送中的一句');send().click();write('另外一件事')
  if(cancelled){disconnect();await Promise.resolve();await Promise.resolve();await Promise.resolve()}
  document.querySelector('dialog')!.dispatchEvent(new Event('close'))
  vi.resetModules()
  const {openConversationTerminal:reloaded}=await import('./conversation-work-detail.js')
  await reloaded(call,id)
  expect(draft().value).toBe('另外一件事')
  const recovery=document.querySelector<HTMLDetailsElement>('.terminal-draft-recovery')
  expect(recovery?.hidden).toBe(false)
  expect(recovery?.textContent).toContain('发送中的一句')
  expect(send().disabled).toBe(true)
  recovery!.querySelector<HTMLButtonElement>('[data-restore-draft]')!.click()
  expect(draft().value).toBe('发送中的一句\n另外一件事')
  expect(send().disabled).toBe(false)
  expect(posts).toHaveLength(1)
})

it('打开一条会话先看到停在哪、定了什么;正在写就过会儿再问,写好就不再问',async()=>{
  vi.useFakeTimers()
  let asked=0
  const call=async(_method:string,path:string)=>{
    if(path.startsWith('/v1/cli/sessions'))return {sessions:[{session_id:'old',status:'ended'}]}
    if(path.startsWith('/v1/cli/return'))return ++asked===1
      ? {ok:true,writing:true,decided:['种番茄']}
      : {ok:true,writing:false,recap:{text:'停在选种子。',source:'cc',at:2,awayFrom:1},decided:['种番茄']}
    return {items:[]}
  }
  await openConversationTerminal(call,'old')
  const card=document.querySelector<HTMLElement>('.terminal-return')!
  expect(card.hidden).toBe(false)
  expect(card.textContent).toBe('上次停在哪正在看你们聊到哪了…定了什么种番茄')
  await vi.advanceTimersByTimeAsync(3000)
  expect(card.textContent).toBe('上次停在哪停在选种子。定了什么种番茄')
  await vi.advanceTimersByTimeAsync(9000)
  expect(asked).toBe(2)
})

it('旧版没有这一问,或什么都没有:不留一张空卡',async()=>{
  for(const answer of [()=>{throw Error('not_found')},()=>({ok:true,writing:false,decided:[]})]){
    await openConversationTerminal(async(_method:string,path:string)=>path.startsWith('/v1/cli/return')?answer():path.startsWith('/v1/cli/sessions')?{sessions:[]}:{items:[]},'plain')
    expect([...document.querySelectorAll<HTMLElement>('.terminal-return')].at(-1)!.hidden).toBe(true)
  }
})

it('结束了的会话直接接着说;接不回去说清为什么、话留着;也能带着小卡新开一条',async()=>{
  const posts:unknown[]=[],opened:unknown[]=[];let refuse='cli_session_gone'
  const call=async(method:string,path:string,body?:unknown)=>{
    if(path.startsWith('/v1/cli/return'))return {ok:true,writing:false,recap:{text:'停在换灯泡',source:'cc',at:1,awayFrom:1},decided:['用暖光']}
    if(path.startsWith('/v1/cli/sessions'))return {sessions:[{session_id:'done',source:'codex',displayName:'Codex',status:'ended'}]}
    if(method==='POST'){posts.push(body);if(refuse)throw Error(refuse);return {ok:true,accepted:true}}
    return {items:[]}
  }
  await openConversationTerminal(call,'done',undefined,undefined,draft=>{opened.push(draft)})
  const input=document.querySelector<HTMLTextAreaElement>('[data-terminal-input]')!,send=document.querySelector<HTMLButtonElement>('.terminal-compose button')!
  const note=()=>document.querySelector('dialog p[role="status"]')!.textContent
  expect(input.disabled).toBe(false);expect(input.placeholder).toContain('重新打开')
  input.value='接着换';input.dispatchEvent(new Event('input'));send.click()
  await expect.poll(note).toContain('记录已经不在了');expect(input.value).toBe('接着换')
  refuse='';input.dispatchEvent(new Event('input'));send.click()
  await expect.poll(note).toBe('已收下');expect(posts).toEqual([{session_id:'done',text:'接着换'},{session_id:'done',text:'接着换'}])
  input.value='换客厅的';input.dispatchEvent(new Event('input'))
  const fresh=[...document.querySelectorAll('button')].find(b=>b.textContent==='带着这些新开一条')!
  fresh.click()
  expect(opened).toEqual([{text:'接着之前的一次会话做。\n\n上次停在哪\n停在换灯泡\n\n定了什么\n- 用暖光\n\n这次要做的\n换客厅的'}])
  expect(document.querySelector('dialog')).toBeNull()
})
