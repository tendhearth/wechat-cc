// @ts-check
import {createAgentAvatars} from '../shared/agent-avatars.js'
import {renderWorkbenchLedger} from './workbench-ledger.js'
import { V1,v1 } from '../daemon-client.js'
import { reopenRefusal, terminalInputReason } from './thing-thread-model.js'
import { bindTerminalDraft } from './terminal-draft.js'

/** Open the canonical kind first. Terminal/act ids never enter workbench task APIs.
 * @param {(method:any,path:string,body?:any)=>Promise<any>} call @param {string} id @param {(id:string)=>unknown} openTask @param {() => void} [onClose] */
export async function openConversationWork(call,id,openTask,onClose) {
  const detail=await v1(call,V1.matter.get,{query:{id}})
  if(detail.matter?.id!==id)throw Error('matter_not_found')
  if(detail.matter.kind==='task')return openTask(id)
  return showWorkDetail(call,detail,undefined,onClose)
}

/** @param {(method:any,path:string,body?:any)=>Promise<any>} call @param {string} sessionId @param {() => void} [onClose] @param {string} [requestId] @param {(draft:{text:string})=>unknown} [onDelegate] */
export function openConversationTerminal(call,sessionId,onClose,requestId,onDelegate){return showWorkDetail(call,{matter:{kind:'terminal',title:'电脑上的会话'},bindings:[{surface:'cli',surfaceKey:sessionId}]},undefined,onClose,requestId,onDelegate)}

/** @param {(method:any,path:string,body?:any)=>Promise<any>} call @param {any} detail @param {HTMLElement} [mount] @param {() => void} [onClose] @param {string} [requestId] @param {(draft:{text:string})=>unknown} [onDelegate] */
export async function showWorkDetail(call,detail,mount,onClose,requestId,onDelegate){
  const dialog=document.createElement(mount?'section':'dialog');dialog.className='wb-history-dialog';dialog.ariaLabel=detail.matter.title
  const title=document.createElement('h2');title.textContent=detail.matter.title
  const close=document.createElement('button');close.type='button';close.textContent='关闭';close.onclick=()=>{ if(dialog instanceof HTMLDialogElement)dialog.close();else{dispose();dialog.remove()} }
  const body=document.createElement('div');body.className='wb-handoff-body'
  const note=document.createElement('p');note.role='status'
  dialog.append(title,close,body,note)
  let alive=true,busy=false,confirmed='',timer=0
  let closeDraft=()=>{}
  let unwatchAvailability=()=>{}
  const dispose=()=>{closeDraft();unwatchAvailability();alive=false;clearInterval(timer);dialog.remove()}
  if(mount){close.hidden=true;mount.append(dialog)}else{dialog.addEventListener('close',()=>{dispose();onClose?.()},{once:true});document.body.append(dialog);if(dialog instanceof HTMLDialogElement)dialog.showModal()}
  if(detail.terminalParticipants?.length){
    const ledger=document.createElement('div')
    ledger.innerHTML=renderWorkbenchLedger({...detail,task:{id:detail.matter.id}},id=>detail.matter.agentNames?.[id])
    ledger.addEventListener('click',async event=>{
      const button=event.target instanceof Element?event.target.closest('button[data-participation-id]'):null
      if(!(button instanceof HTMLButtonElement))return
      button.disabled=true
      try{await v1(call,V1.cli.detach,{body:{participationId:button.dataset.participationId}});button.textContent='已摘下';note.textContent='会话已摘下'}catch{button.disabled=false;note.textContent='没摘下，请重试'}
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
  const send=document.createElement('button');send.type='button';send.textContent='发送';send.disabled=true
  const stop=document.createElement('button');stop.type='button';stop.textContent='停止这一轮';stop.hidden=true
  const avatar=document.createElement('span');avatar.setAttribute('aria-hidden','true')
  const recipient=document.createElement('span');recipient.textContent='对这条会话说'
  const inputName=document.createElement('span');inputName.className='terminal-compose-recipient';inputName.append(avatar,recipient)
  const label=document.createElement('label');label.append(inputName,input)
  const draftHint=document.createElement('p');draftHint.className='terminal-draft-hint';draftHint.hidden=true
  const composer=document.createElement('div');composer.className='terminal-compose';composer.append(label,send)
  const heading=document.createElement('header');heading.className='terminal-direct-heading';heading.append(title,stop,close)
  const summary=document.createElement('p');summary.className='terminal-work-summary'
  dialog.classList.add('terminal-work-detail')
  const back=document.createElement('section');back.className='terminal-return';back.ariaLabel='上次停在哪';back.hidden=true
  dialog.prepend(heading);body.before(back);body.append(summary);dialog.append(draftHint,composer)
  if(mount){send.ariaLabel='发送';send.textContent='↑'}
  /** @type {any} */ let session=null
  /** @type {string|undefined} */ let shownRequest
  /** @type {HTMLElement|undefined} */ let decisionCard
  /** @type {string|undefined} */ let answered
  /** @type {string|undefined} */ let deciding

  let sessionFresh=false,remote=false,connection=0
  const draft=bindTerminalDraft(sessionId,input,reflectComposer,error=>{note.textContent=reopenRefusal(error)||'没送成，请重试'})
  closeDraft=draft.dispose
  composer.before(draft.recovery)
  const stopped=()=>document.documentElement.hasAttribute('data-desk-cc-stopped')
  const inputReason=()=>terminalInputReason(session,session?.displayName||session?.source||'这个执行者',!!session?.pending?.actionable,
    {fresh:sessionFresh,remote,stopped:stopped()})
  function reflectComposer(){
    const reason=inputReason()
    if(input.value&&note.textContent==='已收下')note.textContent=''
    draft.recovery.hidden=!draft.unconfirmed
    input.disabled=!session
    input.placeholder=reason||(session?.status==='ended'?'接着说，会重新打开这次会话…':'接着说…')
    draftHint.hidden=!input.value||!reason||!!note.textContent
    const hint=draftHint.hidden?'':reason
    if(draftHint.textContent!==hint)draftHint.textContent=hint
    input.ariaDescription=hint||null
    send.title=reason
    send.disabled=!!reason||draft.sending||draft.unconfirmed||!input.value.trim()
  }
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

  /** Where it stopped and what was settled. Older daemons and any failure simply leave the card out. */
  let returning=true
  const loadReturn=async()=>{
    if(!returning)return
    returning=false
    try{
      const card=await v1(call,V1.cli.return,{query:{session_id:sessionId}})
      if(!alive)return
      returning=card.writing===true
      const line=(/** @type {string} */ tag,/** @type {string} */ text)=>{const node=document.createElement(tag);node.textContent=text;return node}
      const parts=[]
      if(card.recap?.text)parts.push(line('h3','上次停在哪'),line('p',card.recap.text))
      else if(returning)parts.push(line('h3','上次停在哪'),line('p','正在看你们聊到哪了…'))
      if(card.decided?.length){const list=document.createElement('ul');list.append(...card.decided.map((/** @type {string} */ text)=>line('li',text)));parts.push(line('h3','定了什么'),list)}
      if(onDelegate&&parts.length&&!returning){
        const fresh=document.createElement('button');fresh.type='button';fresh.className='desk-text-button';fresh.textContent='带着这些新开一条'
        fresh.onclick=()=>{
          const said=input.value.trim()
          const text=['接着之前的一次会话做。',card.recap?.text&&`上次停在哪\n${card.recap.text}`,card.decided?.length&&`定了什么\n${card.decided.map((/** @type {string} */ line)=>`- ${line}`).join('\n')}`,`这次要做的\n${said}`].filter(Boolean).join('\n\n')
          close.click()
          onDelegate({text})
        }
        parts.push(fresh)
      }
      back.replaceChildren(...parts);back.hidden=!parts.length
    }catch{ if(alive&&!back.querySelector('ul'))back.hidden=true }
  }
  const refresh=async()=>{
    void loadReturn()
    if(busy||!alive)return;busy=true
    const readConnection=connection
    let receivedSession=false
    try{
      const list=await v1(call,V1.cli.sessions,{query:{owner:1,session_id:sessionId}})
      if(!alive||readConnection!==connection)return;session=list.sessions?.find((/** @type {any} */ s)=>s.session_id===sessionId)
      receivedSession=true
      sessionFresh=!stopped()
      const who=session?.displayName||session?.source
      const target=who?`对 ${who} 说`:'对这条会话说'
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
      summary.textContent=session?.pending&&!session.pending.actionable?'这一步在原程序里等你':session?.last_summary??'尚未同步'
      renderDecision()
      requestId=undefined
      const activity=await v1(call,V1.cli.activity,{query:{session_id:sessionId}})
      if(!alive||readConnection!==connection)return
      remote=false
      let progress=body.querySelector('[data-terminal-progress]');if(!progress){progress=document.createElement('div');progress.setAttribute('data-terminal-progress','');body.prepend(progress)}
      progress.replaceChildren(...(activity.items??[]).map((/** @type {any} */ item)=>{const p=document.createElement('p');p.textContent=item.text;return p}))
    }catch(error){
      if(!alive||readConnection!==connection)return
      if(!receivedSession)sessionFresh=false
      else if(/cli_session_remote/.test(String(error)))remote=true
      if(alive)summary.textContent='暂时读不到会话进展'
    }finally{
      busy=false
      if(alive){reflectComposer();if(readConnection!==connection&&!stopped())void refresh()}
    }
  }
  send.onclick=async()=>{
    const text=input.value.trim()
    if(!alive||!text||send.disabled||inputReason()||!draft.begin(text))return
    try{
      await v1(call,V1.cli.sessionSay,{body:{session_id:sessionId,text}})
      if(alive){note.textContent='已收下';void refresh()}
    }catch(error){draft.reject(text,error)}
    finally{draft.finish()}
  }
  const onAvailability=()=>{
    connection++
    sessionFresh=false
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
