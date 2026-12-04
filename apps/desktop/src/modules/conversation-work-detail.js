// @ts-check
import {createAgentAvatars} from '../shared/agent-avatars.js'
import {renderWorkbenchLedger} from './workbench-ledger.js'
import { V1,v1 } from '../daemon-client.js'
import { terminalInputReason } from './thing-thread-model.js'
import { workbenchWindowStorage } from './workbench-window-state.js'
/** Session draft belongs to the canonical terminal detail, across dock/fullscreen hosts. @type {Map<string,string>} */
const terminalDrafts=new Map()
/** @type {Map<string,symbol>} */
const terminalDraftOwners=new Map()

/** @param {string} sessionId @param {HTMLTextAreaElement} input */
export function bindTerminalDraft(sessionId,input){
  const owner=Symbol(sessionId)
  terminalDraftOwners.set(sessionId,owner)
  const storage=workbenchWindowStorage(),key='cc.terminal.draft.v1:'+sessionId
  let draft=terminalDrafts.get(sessionId)
  if(draft===undefined){
    try{draft=storage?.getItem(key)??''}catch{draft=''}
  }
  input.value=draft
  const save=()=>{
    if(terminalDraftOwners.get(sessionId)!==owner)return
    terminalDrafts.set(sessionId,input.value)
    try{
      if(input.value)storage?.setItem(key,input.value)
      else storage?.removeItem(key)
    }catch{
      try{storage?.removeItem(key)}catch{ /* The draft remains available in this window. */ }
    }
  }
  input.addEventListener('input',save)
  return save
}

/** Open the canonical kind first. Terminal/act ids never enter workbench task APIs.
 * @param {(method:any,path:string,body?:any)=>Promise<any>} call @param {string} id @param {(id:string)=>unknown} openTask @param {() => void} [onClose] */
export async function openConversationWork(call,id,openTask,onClose) {
  const detail=await v1(call,V1.matter.get,{query:{id}})
  if(detail.matter?.id!==id)throw Error('matter_not_found')
  if(detail.matter.kind==='task')return openTask(id)
  return showWorkDetail(call,detail,undefined,onClose)
}

/** @param {(method:any,path:string,body?:any)=>Promise<any>} call @param {string} sessionId @param {() => void} [onClose] @param {string} [requestId] */
export function openConversationTerminal(call,sessionId,onClose,requestId){return showWorkDetail(call,{matter:{kind:'terminal',title:'电脑上的会话'},bindings:[{surface:'cli',surfaceKey:sessionId}]},undefined,onClose,requestId)}

/** @param {(method:any,path:string,body?:any)=>Promise<any>} call @param {any} detail @param {HTMLElement} [mount] @param {() => void} [onClose] @param {string} [requestId] */
export async function showWorkDetail(call,detail,mount,onClose,requestId){
  const dialog=document.createElement(mount?'section':'dialog');dialog.className='wb-history-dialog';dialog.ariaLabel=detail.matter.title
  const title=document.createElement('h2');title.textContent=detail.matter.title
  const close=document.createElement('button');close.type='button';close.textContent='关闭';close.onclick=()=>{ if(dialog instanceof HTMLDialogElement)dialog.close();else{dispose();dialog.remove()} }
  const body=document.createElement('div');body.className='wb-handoff-body'
  const note=document.createElement('p');note.role='status'
  dialog.append(title,close,body,note)
  let alive=true,busy=false,confirmed='',timer=0
  let saveDraft=()=>{}
  let unwatchAvailability=()=>{}
  const dispose=()=>{saveDraft();unwatchAvailability();alive=false;clearInterval(timer);dialog.remove()}
  if(mount){close.hidden=true;mount.append(dialog)}else{dialog.addEventListener('close',()=>{dispose();onClose?.()},{once:true});document.body.append(dialog);if(dialog instanceof HTMLDialogElement)dialog.showModal()}
  if(detail.terminalParticipants?.length){
    const ledger=document.createElement('div')
    ledger.innerHTML=renderWorkbenchLedger({...detail,task:{id:detail.matter.id}},id=>detail.matter.agentNames?.[id])
    ledger.addEventListener('click',async event=>{
      const button=event.target instanceof Element?event.target.closest('button[data-participation-id]'):null
      if(!(button instanceof HTMLButtonElement))return
      button.disabled=true
      try{await v1(call,V1.cli.detach,{body:{participationId:button.dataset.participationId}});button.textContent='已摘下';note.textContent='终端已摘下'}catch{button.disabled=false;note.textContent='没摘下，请重试'}
    })
    body.append(ledger)
  }
  if(detail.matter.kind==='act') {
    for(const turn of detail.actTurns??[])for(const step of turn.steps??[]){const line=document.createElement('p');line.textContent=step.payload?.text??step.kind;body.append(line)}
    return dispose
  }
  const sessionId=detail.bindings?.find((/** @type {any} */ b)=>b.surface==='cli')?.surfaceKey
  if(!sessionId){note.textContent='这条会话尚未同步';return dispose}
  const input=document.createElement('textarea');input.dataset.terminalInput='';input.placeholder='接着说…';input.maxLength=4000
  saveDraft=bindTerminalDraft(sessionId,input)
  const send=document.createElement('button');send.type='button';send.textContent='发送';send.disabled=true
  const stop=document.createElement('button');stop.type='button';stop.textContent='停止这一轮';stop.hidden=true
  const avatar=document.createElement('span');avatar.setAttribute('aria-hidden','true')
  const recipient=document.createElement('span');recipient.textContent='对终端说'
  const inputName=document.createElement('span');inputName.className='terminal-compose-recipient';inputName.append(avatar,recipient)
  const label=document.createElement('label');label.append(inputName,input)
  const draftHint=document.createElement('p');draftHint.className='terminal-draft-hint';draftHint.hidden=true
  const composer=document.createElement('div');composer.className='terminal-compose';composer.append(label,send)
  const heading=document.createElement('header');heading.className='terminal-direct-heading';heading.append(title,stop,close)
  const summary=document.createElement('p');summary.className='terminal-work-summary'
  dialog.classList.add('terminal-work-detail')
  dialog.prepend(heading);body.append(summary);dialog.append(draftHint,composer)
  if(mount){send.ariaLabel='发送';send.textContent='↑'}
  /** @type {any} */ let session=null
  /** @type {string|undefined} */ let shownRequest
  /** @type {HTMLElement|undefined} */ let decisionCard
  /** @type {string|undefined} */ let answered
  /** @type {string|undefined} */ let deciding

  let sessionFresh=false,remote=false,sending=false
  const stopped=()=>document.documentElement.hasAttribute('data-desk-cc-stopped')
  const inputReason=()=>terminalInputReason(session,session?.displayName||session?.source||'终端',!!session?.pending?.actionable,
    {fresh:sessionFresh,remote,stopped:stopped()})
  function reflectComposer(){
    const reason=inputReason()
    composer.hidden=session?.status==='ended'
    input.disabled=composer.hidden||!session
    input.placeholder=reason||'接着说…'
    draftHint.hidden=composer.hidden||!input.value||!reason||!!note.textContent
    const hint=draftHint.hidden?'':reason
    if(draftHint.textContent!==hint)draftHint.textContent=hint
    input.ariaDescription=hint||null
    send.title=reason
    send.disabled=composer.hidden||!!reason||sending||!input.value.trim()
  }
  input.addEventListener('input',reflectComposer)
  function renderDecision(){
    const pending=session?.pending
    const hash=pending?.actionable && typeof pending.hash==='string' ? pending.hash : undefined
    if(!hash || hash===answered){
      decisionCard?.remove();decisionCard=undefined;shownRequest=undefined
      return
    }
    const summary=[pending.tool,pending.summary].filter(Boolean).join(' · ')
    if(decisionCard && shownRequest===hash){
      const description=decisionCard.querySelector('[data-terminal-approval="description"]')
      if(description && description.textContent!==summary)description.textContent=summary
      return
    }
    decisionCard?.remove()
    const card=document.createElement('section');card.className='terminal-decision';card.tabIndex=-1
    card.ariaLabel='等你定'
    const description=document.createElement('p');description.dataset.terminalApproval='description';description.textContent=summary
    const actions=document.createElement('div');actions.className='terminal-decision-actions'
    card.append(description,actions)
    for(const [label,decision] of /** @type {[string,string][]} */([['先不做','deny'],['允许这一步','allow']])){
      const button=document.createElement('button');button.type='button';button.textContent=label;button.dataset.terminalApproval=decision
      button.onclick=async()=>{
        if(!alive||deciding||session?.pending?.hash!==hash)return
        deciding=hash
        for(const control of actions.querySelectorAll('button'))control.disabled=true
        try{
          const receipt=await v1(call,V1.cli.decide,{body:{session_id:sessionId,hash,decision}})
          if(receipt?.ok!==true)throw Error('permission_receipt_unknown')
          if(!alive)return
          answered=hash
          renderDecision()
          note.textContent=decision==='deny'?'已选择先不做':'已允许这一步'
        }catch{
          if(alive)note.textContent='暂时确认不了这一步的处理结果'
        }finally{
          deciding=undefined
          for(const control of actions.querySelectorAll('button'))control.disabled=false
        }
      }
      actions.append(button)
    }
    shownRequest=hash;decisionCard=card
    body.append(card)
    if(hash===requestId)card.focus()
  }

  const refresh=async()=>{
    if(busy||!alive)return;busy=true
    let receivedSession=false
    try{
      const list=await v1(call,V1.cli.sessions,{query:{owner:1,session_id:sessionId}})
      if(!alive)return;session=list.sessions?.find((/** @type {any} */ s)=>s.session_id===sessionId)
      receivedSession=true
      sessionFresh=!stopped()
      const who=session?.displayName||session?.source
      const target=who?`对 ${who} 说`:'对终端说'
      if(recipient.textContent!==target){
        recipient.textContent=target
        avatar.innerHTML=createAgentAvatars().agentAvatarsHtml(session?.source?[session.source]:[])
      }
      reflectComposer()
      stop.hidden=!session?.run_id
      if(confirmed && confirmed!==session?.run_id){
        confirmed=''
        stop.textContent='停止这一轮'
      }
      summary.textContent=session?.pending&&!session.pending.actionable?'这一步在原终端等你':session?.last_summary??'尚未同步'
      renderDecision()
      requestId=undefined
      const activity=await v1(call,V1.cli.activity,{query:{session_id:sessionId}})
      if(!alive)return
      remote=false
      let progress=body.querySelector('[data-terminal-progress]');if(!progress){progress=document.createElement('div');progress.setAttribute('data-terminal-progress','');body.prepend(progress)}
      progress.replaceChildren(...(activity.items??[]).map((/** @type {any} */ item)=>{const p=document.createElement('p');p.textContent=item.text;return p}))
    }catch(error){
      if(!receivedSession)sessionFresh=false
      else if(/cli_session_remote/.test(String(error)))remote=true
      if(alive)summary.textContent='暂时读不到终端进展'
    }finally{busy=false;if(alive)reflectComposer()}
  }
  send.onclick=async()=>{
    const text=input.value.trim()
    if(!alive||!text||send.disabled||inputReason())return
    sending=true
    reflectComposer()
    try{
      await v1(call,V1.cli.sessionSay,{body:{session_id:sessionId,text}})
      if(input.value.trim()===text){input.value='';saveDraft()}
      note.textContent='已收下'
      await refresh()
    }catch{note.textContent='没送成，请重试'}
    finally{sending=false;if(alive)reflectComposer()}
  }
  const onAvailability=()=>{
    if(stopped())sessionFresh=false
    reflectComposer()
    if(!stopped())void refresh()
  }
  document.addEventListener('desk-cc-availability',onAvailability)
  unwatchAvailability=()=>document.removeEventListener('desk-cc-availability',onAvailability)
  reflectComposer()
  stop.onclick=async()=>{const run=session?.run_id;if(!run)return;if(confirmed!==run){confirmed=run;stop.textContent='再点一次，确认停止';return}try{await v1(call,V1.cli.stop,{body:{session_id:sessionId,run_id:run,confirmed:true}});confirmed='';stop.textContent='停止这一轮';await refresh()}catch{note.textContent='这一轮已经结束或换了一轮，请刷新'}}
  timer=window.setInterval(()=>{if(document.visibilityState==='visible')void refresh()},3000);await refresh()
  return dispose
}
