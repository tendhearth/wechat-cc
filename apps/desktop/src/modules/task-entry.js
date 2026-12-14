// @ts-check
import {createWorkbenchAttachments, renderAttachmentComposer, attachmentSignature} from './workbench-attachments.js'
import {terminalHandoffProject} from './terminal-handoff.js'
import {createWorkbenchDraftStore} from './workbench-window-state.js'
import {createExecutionCatalogs, renderExecutionControls, executionErrorMessage} from './workbench-execution.js'
import {createWorkbenchThumbnails} from './workbench-thumbnails.js'
import {ENTRY_LIMITS,entryContentError,entryFailureKind} from '../shared/task-entry-contract.js'
import {renderWorkbenchUserText,captureUserSources,restoreUserSources} from './workbench-markdown.js'
// 交办预览里的讨论摘录只读不点:外部图片 / 链接不出现 URL(阅读页那套「打开图片」不用在这里)。
import {renderMarkdown as renderExcerptMarkdown} from '../vendor/markdown.js'
import { V1, v1 } from '../daemon-client.js'

/** @typedef {import('../../../../src/adapters/workbench/task-entry').EntryInput} EntryInput */
/** @typedef {import('../../../../src/features/workbench/service').EntryResult} EntryResult */
/** @typedef {import('../../../../src/adapters/workbench/task-entry').EntryOptions} EntryOptions */
/** @typedef {{role:'user'|'cc',text:string,pending?:boolean}} Message */
/** @typedef {{text:string,visibleMessages?:Message[],projectPath?:string,terminal?:{sessionId:string,placeKey:string}}} Draft */
/** @typedef {{input:EntryInput,signature:string,uncertain:boolean,material:import('./workbench-window-state.js').Draft}} Submission */
/** @typedef {{sourceText:string,text:string,draftId:string,target:EntryInput['target'],providerId:string,execution:import('./workbench-execution.js').ExecutionChoice,candidates:Message[],selected:number[],pending:Submission|null,terminalEdited?:boolean,untilCommand?:string,untilRounds?:number}} EntryDraft */
/** @typedef {{invokeWorkbenchApi:(method:'GET'|'POST',path:string,body?:Record<string,unknown>)=>Promise<unknown>,storage?:Pick<Storage,'getItem'|'setItem'|'removeItem'>|null,createAttachments?:typeof createWorkbenchAttachments,onManageProjects?:()=>void,onAccepted?:(result:EntryResult)=>void|Promise<void>}} Deps */
const KEY='cc.task-entry.window.v1'
const esc=(/** @type {unknown} */v)=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]??c)
const uuid=(/** @type {unknown} */v)=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(v)
const auto=()=>({defaults:/** @type {const} */('provider'),model:null,reasoningEffort:null})
/** @param {unknown} value @returns {Message[]} */
function messages(value){return Array.isArray(value)?value.filter(m=>m&&(m.role==='user'||m.role==='cc')&&!m.pending&&typeof m.text==='string'&&m.text.trim()).slice(-ENTRY_LIMITS.excerpts).map(m=>({role:m.role,text:m.text})):[]}
/** @param {unknown} value @param {string} requestId @returns {EntryResult|null} */
function receipt(value,requestId){
  const r=/** @type {EntryResult|undefined} */(value),a=r?.receipt
  return a?.requestId===requestId&&typeof a.taskId==='string'&&/^[a-f0-9]{8}$/i.test(a.taskId)&&a.matterId===a.taskId&&typeof a.runId==='string'&&!!a.runId&&Number.isFinite(a.acceptedAt)&&r?.task?.id===a.taskId?r:null
}
/** A single per-window preview. Network retries keep an immutable submitted snapshot.
 * Existing project forms retain their own draft store and creation path.
 * @param {Deps} deps */
export function createTaskEntry(deps){
  let storage=deps.storage
  if(storage===undefined){try{storage=window.sessionStorage}catch{storage=null}}
  const drafts=createWorkbenchDraftStore(storage)
  // A private conversation and each terminal have independent drafts and submission receipts.
  /** @type {Map<string,EntryDraft>} */const retained=new Map()
  /** @type {{promise:Promise<EntryResult|null>,dialog:HTMLDialogElement}|null} */let active=null
  /** @param {string} key @returns {EntryDraft|undefined} */
  function savedDraft(key){
    if(retained.has(key))return retained.get(key)
    try{
      const saved=JSON.parse(storage?.getItem(key)??'null')
      if(saved&&typeof saved.sourceText==='string'&&typeof saved.text==='string'&&uuid(saved.draftId)&&saved.target&&['managed','project'].includes(saved.target.kind)){
        const candidates=messages(saved.excerpts)
        /** @type {EntryDraft} */
        const state={sourceText:saved.sourceText,text:saved.text,draftId:saved.draftId,target:saved.target,providerId:typeof saved.providerId==='string'?saved.providerId:'',execution:saved.execution??auto(),candidates,selected:candidates.map((_,i)=>i),pending:null}
        if(typeof saved.terminalEdited==='boolean')state.terminalEdited=saved.terminalEdited
        if(typeof saved.untilCommand==='string')state.untilCommand=saved.untilCommand
        if([1,2,3,5,10].includes(saved.untilRounds))state.untilRounds=saved.untilRounds
        if(saved.pending&&uuid(saved.pending.input?.requestId)&&typeof saved.pending.input?.text==='string'&&typeof saved.pending.signature==='string')state.pending=saved.pending
        return state
      }
    }catch{/* An invalid local draft must never prevent starting a new request. */}
  }
  return{
    /** @param {Draft} draft @returns {Promise<EntryResult|null>} */
    open(draft){
      if(active)return active.promise
      const terminal=draft.terminal
      const key=terminal?`${KEY}:terminal:${terminal.sessionId}`:KEY
      const previous=savedDraft(key)
      /** @param {EntryDraft} state */
      function persist(state){
        retained.set(key,state)
        const excerpts=state.selected.flatMap(i=>state.candidates[i]?[state.candidates[i]]:[])
        try{
          storage?.setItem(key,JSON.stringify({...state,candidates:undefined,selected:undefined,excerpts}))
        }catch{
          // The in-memory draft is newer than a previously persisted one.
          try{storage?.removeItem(key)}catch{}
        }
      }
      const projectPath=typeof draft.projectPath==='string'&&draft.projectPath?draft.projectPath:null
      const recovering=!!previous?.pending
      const same=previous?.sourceText===draft.text||!draft.text.trim()
      // Until a terminal's registered project is known, starting any task requires an explicit destination.
      // Refresh excerpts only in an untouched preview. Older drafts have no marker and stay intact.
      const refreshTerminal=terminal&&previous?.terminalEdited===false&&!recovering&&!same
      const keep=terminal||same||previous?.pending||projectPath
      const state=/** @type {EntryDraft} */(previous&&keep?previous:{sourceText:draft.text,text:draft.text,draftId:crypto.randomUUID(),
        ...(terminal?{terminalEdited:false}:{}),target:terminal?{kind:'project',projectId:''}:{kind:'managed'},providerId:'',execution:auto(),candidates:messages(draft.visibleMessages),selected:[],pending:null})
      if(refreshTerminal||previous&&!same&&previous.pending&&!projectPath&&!terminal){state.sourceText=draft.text;state.text=draft.text}
      const scope=`entry:${state.draftId}`
      let attachmentDraft=drafts.get(scope);attachmentDraft.draftId=state.draftId;drafts.set(scope,attachmentDraft)
      const dialog=document.createElement('dialog');dialog.className='task-entry-dialog';dialog.setAttribute('aria-label',terminal?'新交办':'交给 CC 做')
      /** @type {EntryOptions|null} */let options=null
      /** @type {EntryResult|null} */let answer=null
      /** @type {EntryResult|null} */let accepted=null
      let busy=false,alive=true,error='',notice=projectPath&&recovering?'上一份交办仍需确认，已保留原来的项目和执行设置。请先确认结果，再切换项目。':'',more=false
      let destinationChosen=!!terminal&&state===previous&&!refreshTerminal&&(state.target.kind==='managed'||!!state.target.projectId)
      let readingOptions=false,optionsReadFailed=false
      /** @type {(result:EntryResult|null)=>void} */let resolve=()=>{}
      const promise=new Promise(/** @param {(result:EntryResult|null)=>void} done */done=>{resolve=done})
      active={dialog,promise}
      const thumbnails=createWorkbenchThumbnails({invoke:deps.invokeWorkbenchApi})
      const attachments=(deps.createAttachments??createWorkbenchAttachments)({drafts,invokeWorkbenchApi:deps.invokeWorkbenchApi,preview:thumbnails.local,removePreview:thumbnails.remove,changed:()=>{
        if(retained.get(key)===state){
          if(terminal)state.terminalEdited=true
          persist(state)
        }
        render()
      }})
      const catalogs=createExecutionCatalogs({invokeWorkbenchApi:deps.invokeWorkbenchApi,changed:()=>render()})
      /** @type {(()=>void)|null} */let release=null
      if(state.pending)release=attachments.reserve(scope,state.pending.material??drafts.get(scope))
      const project=()=>options?.projects.find(p=>state.target.kind==='project'&&p.id===state.target.projectId)
      const provider=()=>options?.providers.find(p=>p.id===state.providerId)
      const projectUnavailable=()=>!!options&&state.target.kind==='project'&&!project()
      /** Only a changed destination resets the project's execution choices.
       * A missing catalog project stays invalid until the owner chooses a destination.
       * @param {EntryInput['target']} target @param {string|null|undefined} preferred */
      function setDestination(target,preferred){
        const changed=state.target.kind!==target.kind||(target.kind==='project'&&(state.target.kind!=='project'||state.target.projectId!==target.projectId))
        if(!changed)return
        state.target=target
        if(preferred&&options?.providers.some(p=>p.id===preferred))state.providerId=preferred
        state.execution=auto()
      }
      const loadModels=()=>{const p=project();if(more&&p&&provider()?.capabilities.features.modelCatalog)void catalogs.load(state.providerId,p.path)}
      /** @param {string} requestId @returns {EntryInput} */
      const input=requestId=>{
        const material=drafts.get(scope),selected=state.selected.flatMap(i=>state.candidates[i]?[state.candidates[i]]:[])
        return{requestId,text:state.text,target:structuredClone(state.target),...(state.providerId?{providerId:state.providerId}:{}),execution:{...state.execution},draftId:state.draftId,...(material.attachments?.length?{attachmentIds:material.attachments.map(a=>a.id)}:{}),...(state.untilCommand&&state.target.kind==='project'&&state.target.isolation==='worktree'?{until:{command:state.untilCommand,maxRounds:state.untilRounds??3}}:{}),...(selected.length?{context:{source:'owner-chat',excerpts:selected.map(m=>({role:/** @type {'user'|'assistant'} */(m.role==='cc'?'assistant':'user'),text:m.text}))}}:{})}
      }
      const signature=()=>JSON.stringify([input(''),attachmentSignature(drafts.get(scope).attachments)])
      const disabled=()=>busy||(!state.pending?.uncertain&&(!options||projectUnavailable()||!provider()?.available||!attachments.ready(scope)||(!state.text.trim()&&!drafts.get(scope).attachments?.length)))
      const reflect=()=>{const button=/** @type {HTMLButtonElement|null} */(dialog.querySelector('[type="submit"]'));if(button)button.disabled=disabled()}
      function render(){
        if(!alive)return
        const open=captureUserSources(dialog)
        const focused=/** @type {HTMLInputElement|null} */(document.activeElement),name=focused?.name,selection=focused?.selectionStart
        const material=drafts.get(scope),p=project(),selectedProvider=provider(),canExecution=selectedProvider?.capabilities.features.executionSettings
        const canChooseProvider=!busy&&!state.pending?.uncertain&&!projectUnavailable()&&!selectedProvider?.available&&options?.providers.some(p=>p.available)
        const destinationHint=terminal&&state.target.kind==='project'&&!state.target.projectId?'选择新交办的位置':'所选项目暂不可用，请在更多设置里重新选择。'
        const visibleError=error||(projectUnavailable()?destinationHint:options&&!selectedProvider?.available?(selectedProvider?.unavailableReason?.message??options.reason?.message??'所选执行者暂不可用。'):'')
        const optionsError=optionsReadFailed?'暂时无法读取交办选项，要求和材料已保留。':''
        const retryOptions=optionsReadFailed?`<button type="button" data-entry-action="retry-options"${readingOptions?' disabled':''}>${readingOptions?'正在重新读取…':'重新读取交办选项'}</button>`:''
        // An unconfirmed submission can be looked up even when options are unavailable.
        const recoverOptions=optionsReadFailed&&!state.pending?.uncertain&&!busy
        const recoveryMessage=recoverOptions?optionsError:canChooseProvider?visibleError:''
        const providerField=`<label class="task-entry-provider">执行者<select name="provider">${options&&!selectedProvider?'<option value="" selected disabled>请选择执行者</option>':''}${(options?.providers??[]).map(p=>`<option value="${esc(p.id)}"${state.providerId===p.id?' selected':''}${p.available?'':' disabled'}>${esc(p.displayName)}${p.available?'':` · ${esc(p.unavailableReason?.message??'暂不可用')}`}</option>`).join('')}</select></label>`
        dialog.innerHTML=`<form class="task-entry-form"><header><div><h2>${terminal?'新交办':'交给 CC 做'}</h2><p>${terminal?'确认摘录、执行者和位置后开始。':'确认要求和材料后开始；成果会留在这件事里。'}</p></div><button type="button" data-entry-action="cancel" aria-label="关闭交办预览">×</button></header>
          <div class="task-entry-body">${terminal?providerField:''}<label for="task-entry-text">${terminal?'要求与会话摘录':'要求'}</label><textarea id="task-entry-text" name="text" rows="5" maxlength="${ENTRY_LIMITS.text}" placeholder="希望 CC 帮你完成什么？">${esc(state.text)}</textarea>
          ${terminal?'':`<section class="task-entry-context" aria-label="主人选择的讨论材料"><div class="task-entry-section-head"><h3>讨论材料 <small>默认不带聊天</small></h3>${state.candidates.length?'<button type="button" data-entry-action="recent">带上最近五轮</button>':''}</div>
          ${state.candidates.length?state.candidates.map((m,i)=>`<div class="task-entry-excerpt"><input id="task-entry-excerpt-${i}" type="checkbox" name="excerpt" value="${i}" aria-label="带上${m.role==='user'?'我':'CC'}的第 ${i+1} 段讨论"${state.selected.includes(i)?' checked':''}><div class="task-entry-excerpt-content"><label class="task-entry-excerpt-author" for="task-entry-excerpt-${i}">${m.role==='user'?'我':'CC'}</label><div class="task-entry-excerpt-body ${m.role==='cc'?'cc-readable-markdown wb-markdown':''}">${m.role==='cc'?renderExcerptMarkdown(m.text):renderWorkbenchUserText(m.text,`entry:${state.draftId}:${i}`)}</div></div></div>`).join(''):'<p class="task-entry-hint">没有选择讨论材料，只会交办上面的要求。</p>'}</section>`}
          ${renderAttachmentComposer(material,attachments.error(scope)).replace('id="wb-attachment-files"','id="task-entry-files"')}
          <details class="task-entry-more"${more?' open':''}><summary>更多：项目和执行设置</summary>${deps.onManageProjects?'<button type="button" data-entry-action="projects">管理项目与文件夹</button>':''}<label>放在哪里<select name="project">${projectUnavailable()?`<option value="" selected disabled>${terminal?'选择新交办的位置':'所选项目暂不可用，请重新选择'}</option>`:''}<option value="managed"${state.target.kind==='managed'?' selected':''}>随手交办 · 自动准备独立文件夹</option>${(options?.projects??[]).map(p=>`<option value="${esc(p.id)}"${state.target.kind==='project'&&state.target.projectId===p.id?' selected':''}>${esc(p.name)} · ${esc(p.path)}</option>`).join('')}</select></label>
          ${terminal?'':providerField}
          ${canExecution?`<label>默认设置<select name="defaults"><option value="provider"${state.execution.defaults==='provider'?' selected':''}>沿用 CC 设置</option><option value="native"${state.execution.defaults==='native'?' selected':''}>沿用执行者本身设置</option></select></label>${p?renderExecutionControls(state.execution,catalogs.get(state.providerId,p.path)).replaceAll('wb-model','task-entry-model').replaceAll('wb-reasoning-effort','task-entry-effort'):'<p class="task-entry-hint">新事项使用自动模型；选择已有项目后可读取该项目的模型设置。</p>'}`:'<p class="task-entry-hint">这个执行者沿用已连接的设置。</p>'}</details>
          <p class="task-entry-destination">${(projectPath||terminal)&&!recovering&&!destinationChosen&&!options?'正在确认所选项目…':state.target.kind==='managed'?'随手交办：CC 会为这件事准备独立文件夹。':`项目：${esc(p?.name??(terminal?'请选择位置':'所选项目暂不可用'))}`}</p>
          ${state.target.kind==='project'&&p?`<label class="task-entry-isolate"><input type="checkbox" name="isolation"${state.target.isolation==='worktree'?' checked':''}> 在独立工作区里做 <small>同一个项目可以同时做几件，互不排队。从最新提交开始，不带你还没提交的改动；项目需要是 Git 仓库。.env 这类不进 Git 的文件，列在项目根的 .worktreeinclude 里就会一起带上。</small></label>${state.target.isolation==='worktree'?`<label class="task-entry-base">从分支开始 <span class="task-entry-hint">可选</span><input name="base" maxlength="200" autocomplete="off" spellcheck="false" placeholder="留空 = 最新提交；或写本地或远端跟踪分支名，如 feature/login" value="${esc(state.target.base??'')}"></label><label class="task-entry-until">直到这条命令通过 <span class="task-entry-hint">可选</span><input name="until" maxlength="300" autocomplete="off" spellcheck="false" placeholder="如 bun run test" value="${esc(state.untilCommand??'')}"><select name="untilRounds" aria-label="最多几轮">${[1,2,3,5,10].map(n=>`<option value="${n}"${(state.untilRounds??3)===n?' selected':''}>最多 ${n} 轮</option>`).join('')}</select><small>每轮做完，CC 在这件事自己的独立工作区里跑一次这条命令，没过就接着改。没开放行规则时，执行者每一步照样要你点。</small></label>`:''}`:''}
          ${visibleError&&!canChooseProvider?`<p class="task-entry-error" role="alert">${esc(visibleError)}</p>`:''}${notice?`<p class="task-entry-notice" role="status">${esc(notice)}</p>`:''}
          ${optionsReadFailed&&!recoverOptions?`<p class="task-entry-error" role="alert">${optionsError}</p>${retryOptions}`:''}
          ${accepted?'<button type="button" data-entry-action="accepted">查看已交办任务</button>':''}</div>
          <footer>${recoveryMessage?`<p class="task-entry-error" role="alert">${esc(recoveryMessage)}</p>`:''}
          <div class="task-entry-actions"><button type="button" data-entry-action="cancel">${state.pending?.uncertain?'暂时关闭，保留待确认请求':'取消'}</button>
          ${recoverOptions?retryOptions:canChooseProvider?'<button type="button" data-entry-action="choose-provider">选择执行者</button>':`<button type="submit"${disabled()?' disabled':''}>${busy?'正在确认…':state.pending?.uncertain?'确认结果 / 重试原请求':terminal&&selectedProvider?`交给 ${esc(selectedProvider.displayName)} 接着做`:'交给 CC 做'}</button>`}</div></footer></form>`
        restoreUserSources(dialog,open)
        dialog.querySelector('.task-entry-more')?.addEventListener('toggle',event=>{more=/** @type {HTMLDetailsElement} */(event.target).open;loadModels()})
        thumbnails.mount(dialog)
        if(name==='text'){const field=/** @type {HTMLTextAreaElement|null} */(dialog.querySelector('[name="text"]'));field?.focus();if(typeof selection==='number')field?.setSelectionRange?.(selection,selection)}
        if(name==='provider')/** @type {HTMLSelectElement|null} */(dialog.querySelector('[name="provider"]'))?.focus()
      }
      /** @param {EntryResult} result @param {Submission} submission */
      function receive(result,submission){
        if(!alive)return
        const matches=signature()===submission.signature
        state.pending=null;accepted=result;error=''
        release?.();release=null
        if(matches){drafts.delete(scope);retained.delete(key);try{storage?.removeItem(key)}catch{};answer=result;dialog.close();return}
        // Only materials consumed by the accepted request belong to that old draft.
        const current=drafts.get(scope),used=new Set(submission.input.attachmentIds??[])
        current.attachments=current.attachments?.filter(a=>!used.has(a.id));drafts.set(scope,current)
        notice='上一份已接收，当前修改尚未交办。已提交的附件留在上一件事里。';persist(state);render()
      }
      /** @param {Submission} submission */
      async function lookup(submission){
        try{return receipt(await v1(deps.invokeWorkbenchApi, V1.workbench.entryReceipt, { query: { requestId: submission.input.requestId } }),submission.input.requestId)}catch{return null}
      }
      async function readOptions(){
        if(!alive||readingOptions)return
        readingOptions=true
        const retryButton=dialog.querySelector('[data-entry-action="retry-options"]')
        const retryFocused=!!retryButton&&retryButton===document.activeElement
        const draftBeforeRetry=state.text
        if(optionsReadFailed){
          render()
          if(retryFocused)dialog.querySelector('textarea')?.focus()
        }
        try{
          const loaded=/** @type {EntryOptions} */(await v1(deps.invokeWorkbenchApi, V1.workbench.entryOptions))
          if(!Array.isArray(loaded?.projects)||!Array.isArray(loaded?.providers))throw Error('invalid_options')
          if(!alive)return
          const sourceProject=terminal&&!recovering&&!destinationChosen
            ? await terminalHandoffProject(loaded.projects,terminal.placeKey) : undefined
          if(!alive)return
          options=loaded
          optionsReadFailed=false
          if(terminal&&!recovering&&!destinationChosen){
            setDestination({kind:'project',projectId:sourceProject?.id??''},loaded.defaultProviderId)
          }
          if(projectPath&&!recovering&&!destinationChosen){
            const p=loaded.projects.find(p=>p.path===projectPath)
            setDestination({kind:'project',projectId:p?.id??''},p?.providerId??loaded.defaultProviderId)
            if(!p)more=true
          }
          if(!state.providerId)state.providerId=loaded.defaultProviderId??''
          if(terminal&&projectUnavailable())more=true
        }catch{optionsReadFailed=true}
        finally{
          readingOptions=false
          if(alive){
            const restoreRetry=optionsReadFailed&&retryFocused&&state.text===draftBeforeRetry&&dialog.querySelector('textarea')===document.activeElement
            persist(state);render()
            if(restoreRetry)/** @type {HTMLButtonElement|null} */(dialog.querySelector('[data-entry-action="retry-options"]'))?.focus()
          }
        }
      }
      async function submit(){
        if(busy)return
        error=''
        if(disabled()){error=projectUnavailable()?'所选项目暂不可用，请在更多设置里重新选择。':options?.reason?.message??'先连接一个可用的执行者，并等附件上传完成。';render();return}
        let submission=state.pending
        if(!submission||!submission.uncertain&&submission.signature!==signature()){
          // 分支名只收安全子集(与 daemon validBaseBranch 同一条):字母数字开头,只含 ._/-,不含 ..
          const base=state.target.kind==='project'?state.target.base:undefined
          if(base&&(!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(base)||base.includes('..')||base.includes('//')||/(\/|\.lock|\.)$/.test(base))){error='分支名格式不对：只能用字母、数字和 . _ / -，例如 feature/login。';render();return}
          const payload=input(crypto.randomUUID()),contentError=entryContentError(payload)
          if(contentError){error=contentError==='invalid_context'?`讨论材料超过 ${ENTRY_LIMITS.context.toLocaleString('en-US')} 字或 ${ENTRY_LIMITS.excerpts} 条，请取消部分摘录。`:'要求和所选讨论材料合计过长，请缩减后再交办。';render();return}
          submission={input:payload,signature:signature(),uncertain:false,material:drafts.get(scope)}
        }
        state.pending=submission;busy=true;persist(state);render()
        release??=attachments.reserve(scope,submission.material)
        let creating=false
        try{
          const known=await lookup(submission)
          if(!alive)return
          if(known){receive(known,submission);return}
          submission.uncertain=true;persist(state)
          creating=true
          const response=await v1(deps.invokeWorkbenchApi, V1.workbench.createEntry, { body: /** @type {Record<string,unknown>} */(structuredClone(submission.input)) })
          const confirmed=receipt(response,submission.input.requestId)
          if(!confirmed)throw Error('unconfirmed_receipt')
          receive(confirmed,submission)
        }catch(cause){
          const confirmed=await lookup(submission)
          if(!alive)return
          if(confirmed){receive(confirmed,submission);return}
          const kind=entryFailureKind(cause instanceof Error?cause.message:String(cause),{surface:'desktop',method:creating?'POST':'GET',...(cause&&typeof cause==='object'&&'status' in cause&&typeof cause.status==='number'?{status:cause.status}:{})})
          if(kind==='expired'){state.pending=null;release?.();release=null;error='这份未接受的交办已过期，要求仍保留。请重新选择材料，再点击交办。'}
          else if(kind==='rejected'){submission.uncertain=false;release?.();release=null;error=executionErrorMessage(cause)??'这次交办未被接受，请检查要求和所选材料后重试。'}
          else error='暂时无法确认是否已接收。要求和材料已保留；重试只确认或重发同一请求。'
          persist(state)
        }finally{busy=false;render()}
      }
      dialog.addEventListener('input',event=>{
        const field=/** @type {HTMLInputElement} */(event.target)
        if(field.name==='text'){
          if(terminal)state.terminalEdited=true
          state.text=field.value;persist(state);reflect()
        }
      })
      dialog.addEventListener('change',event=>{
        const field=/** @type {HTMLInputElement} */(event.target),name=field.name
        // Text already persists on input. Rebuilding on blur removes the button
        // the owner is about to click (including Cancel and Submit).
        if(name==='text')return
        if(terminal)state.terminalEdited=true
        if(name==='excerpt'){const index=Number(field.value);if(state.candidates[index])state.selected=field.checked?[...new Set([...state.selected,index])].sort((a,b)=>a-b):state.selected.filter(i=>i!==index)}
        else if(name==='project'){const p=options?.projects.find(p=>p.id===field.value);if(field.value!=='managed'&&!p)return;destinationChosen=true;error='';setDestination(p?{kind:'project',projectId:p.id}:{kind:'managed'},terminal?null:p?.providerId??options?.defaultProviderId)}
        // 独立工作区(2026-10-07):只对项目有效;换项目时 setDestination 换了新对象,自然取消勾选。
        else if(name==='isolation'&&state.target.kind==='project'){const {isolation:_,base:__,...rest}=state.target;state.target=field.checked?{...rest,isolation:'worktree'}:rest;if(!field.checked)state.untilCommand=undefined}
        // 从哪个分支开始(10-08):留空 = 最新提交;名字格式不对时 daemon 拒(invalid_target),这里只去掉首尾空白
        else if(name==='base'&&state.target.kind==='project'&&state.target.isolation==='worktree'){const {base:_,...rest}=state.target,value=field.value.trim();state.target=value?{...rest,base:value}:rest;persist(state);return}
        // 做到条件成立为止(对标 #9):只跟独立工作区一起出现;空 = 不设。命令原样交给 daemon 校验(一行、≤300 字)。
        else if(name==='until'){state.untilCommand=field.value.trim()||undefined;persist(state);return}
        else if(name==='untilRounds'){state.untilRounds=Number(field.value)||3;persist(state);return}
        else if(name==='provider'){if(!options?.providers.some(p=>p.id===field.value&&p.available))return;state.providerId=field.value;state.execution=auto()}
        else if(name==='defaults')state.execution={...state.execution,defaults:field.value==='native'?'native':'provider'}
        else if(field.id==='task-entry-model')state.execution={...state.execution,model:field.value||null,reasoningEffort:null}
        else if(field.id==='task-entry-effort')state.execution={...state.execution,reasoningEffort:field.value||null}
        persist(state);render();loadModels()
      })
      dialog.addEventListener('click',event=>{
        const button=/** @type {HTMLElement|null} */(event.target)?.closest?.('button'),action=button?.dataset.entryAction
        if(action==='projects'){persist(state);dialog.close();deps.onManageProjects?.()}
        else if(action==='cancel'){persist(state);dialog.close()}
        else if(action==='accepted'&&accepted){const result=accepted;dialog.close();void deps.onAccepted?.(result)}
        else if(action==='retry-options')void readOptions()
        else if(action==='choose-provider'){
          const details=/** @type {HTMLDetailsElement|null} */(dialog.querySelector('.task-entry-more'))
          if(details&&!terminal){more=true;details.open=true}
          /** @type {HTMLSelectElement|null} */(dialog.querySelector('[name="provider"]'))?.focus()
        }
        else if(action==='recent'){state.selected=state.candidates.map((_,i)=>i);persist(state);render()}
        else if(button?.dataset.action==='choose-attachments'){
          const picker=document.createElement('input');picker.type='file';picker.multiple=true
          picker.addEventListener('change',()=>{void attachments.add(scope,Array.from(picker.files??[]))},{once:true});picker.click()
        }else if(button?.dataset.action==='remove-attachment'&&button.dataset.attachmentId)attachments.remove(scope,button.dataset.attachmentId)
        else if(button?.dataset.action==='retry-execution-models'){const p=project();if(p)void catalogs.load(state.providerId,p.path,true)}
      })
      dialog.addEventListener('paste',event=>{const files=Array.from(event.clipboardData?.files??[]);if(files.length){event.preventDefault();void attachments.add(scope,files)}})
      dialog.addEventListener('submit',event=>{event.preventDefault();void submit()})
      dialog.addEventListener('close',()=>{alive=false;catalogs.destroy();thumbnails.destroy();dialog.remove();active=null;resolve(answer)},{once:true})
      persist(state);render();document.body.append(dialog)
      try{dialog.showModal();dialog.querySelector('textarea')?.focus()}catch(cause){alive=false;active=null;catalogs.destroy();thumbnails.destroy();dialog.remove();resolve(null);return promise}
      void(async()=>{
        if(state.pending){busy=true;render();const submission=state.pending,known=await lookup(submission);busy=false;if(!alive)return;if(known){receive(known,submission);if(!alive)return}}
        await readOptions()
      })()
      return promise
    },
  }
}
