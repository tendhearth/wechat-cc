import {makeMatterShares} from '../matter-shares'
import {makeMatterLedger} from '../matter-ledger'
import type { WorktreeStart } from '../../git/worktree-workspaces'
import { makeMessagesStore } from '../../../lib/messages-store'
import { existsSync } from 'node:fs'
import { sumUsage, type TurnUsage, type UsageTotals } from '../../../domain/turn-usage'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import type {StoredHandoff,HandoffView} from './handoff-record'
import {publicSource,type StoredNativeSource} from '../../workbench/native-adoption'
import type {NativeHistoryMessage} from '../../workbench/native-history'
import type { Db } from '../../../lib/db'
import type { Artifact } from '../../../ports/workbench'
import {makeLiveInputStore} from './live-inputs'
import {makeTaskAttachmentStore} from '../../workbench/attachments'
import {createAttachmentUploads} from '../../workbench/attachment-uploads'
import {makeExecutionSettingsStore,NATIVE_EXECUTION_CHOICE} from './execution-settings'
import {makeMatterLog} from '../matter-log'
import {READY_STEP_PAYLOAD,readyStepKey} from '../../../domain/matters/ready-step'
import {matterFeed} from '../matter-feed'
import {makeControlReceiptStore} from './control-receipts'
import {makeCreationReceiptStore} from './creation-receipts'
import {createEntryStore} from './entry-store'
import {makeWechatNotificationStore} from './wechat-notifications'
import {makeArtifactDeliveryStore} from './artifact-deliveries'
import {makeTimelineEvents} from './timeline-events'
import {makeReviewMarkStore} from './review-marks'
import {makeReviewHunkLog} from './review-hunk-log'
import {makeMatterStore} from '../matters-store'
import type {MatterOrigin,MatterStore} from '../../../ports/matters'

/** Projects with an actual dispatch in the rolling window; no list() row limit. */
export function recentDependencyProjects(db: Db, since: number): string[] {
  return db.query<{path:string},[number,number]>(`SELECT DISTINCT COALESCE(w.repo_root,t.path) AS path
    FROM workbench_tasks t LEFT JOIN workbench_worktrees w ON w.task_id=t.id
    LEFT JOIN workbench_sources s ON s.task_id=t.id
    WHERE t.workspace_kind='project' AND (
      COALESCE(s.first_dispatched_at,CASE WHEN s.task_id IS NULL THEN t.created_at END)>=?
      OR EXISTS (SELECT 1 FROM matter_turns mt WHERE mt.matter_id=t.matter_id AND mt.started_at>=?)
    )`).all(since,since).map(row => row.path)
}

export type TaskStatus = 'queued' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export interface Task {
  id: string; title: string; path: string; providerId: string; status: TaskStatus
  workspaceKind: 'project' | 'managed'
  createdAt: number; updatedAt: number; error: string | null; archivedAt: number | null
}
/** 独立工作区一行(v74;scriptSha / port / setupAt 是 v79)。 */
export interface WorktreeRecord { taskId:string;projectPath:string;repoRoot:string;root:string;branch:string;createdAt:number;removedAt:number|null;mergedAt:number|null;scriptSha:string|null;port:number|null;setupAt:number|null;start?:WorktreeStart }
export interface WorkbenchProject { id:string; path:string; name:string; providerId:string; createdAt:number }
const PROJECT_SELECT='SELECT id,path,name,provider_id AS providerId,created_at AS createdAt FROM workbench_projects'
const projectName=(project:WorkbenchProject):WorkbenchProject=>({...project,name:project.name||basename(project.path)||project.path})
/** writer_groups:旧格式是组号数组;2026-10-10 起是 {boot, groups}(boot = 记下时的开机时刻,毫秒)。 */
function parseGroups(raw:string|null):{groups:number[]|null;boot:number|null} {
  if(!raw)return {groups:null,boot:null}
  const ok=(v:unknown):v is number[]=>Array.isArray(v)&&v.length>0&&v.every(g=>Number.isInteger(g)&&g>1)
  try {
    const v:unknown=JSON.parse(raw)
    if(ok(v))return {groups:v,boot:null}
    if(v&&typeof v==='object'){const r=v as {groups?:unknown;boot?:unknown};if(ok(r.groups))return {groups:r.groups,boot:typeof r.boot==='number'&&Number.isFinite(r.boot)?r.boot:null}}
  } catch { /* 下面 */ }
  return {groups:null,boot:null}
}
/** script_groups:同 writer_groups 的 {boot, groups},外加 starts(组长启动时刻,与 groups 等长;不齐 ⇒ null)。 */
function parseScriptGroups(raw:string|null):{groups:number[]|null;boot:number|null;starts:number[]|null} {
  const base=parseGroups(raw)
  let starts:number[]|null=null
  try {
    const v:unknown=raw?JSON.parse(raw):null
    const s=v&&typeof v==='object'&&!Array.isArray(v)?(v as {starts?:unknown}).starts:undefined
    if(Array.isArray(s)&&base.groups&&s.length===base.groups.length&&s.every(x=>typeof x==='number'&&Number.isFinite(x)))starts=s as number[]
  } catch { /* 没有 starts */ }
  return {...base,starts}
}
export interface GoalRecord { taskId:string; command:string; maxRounds:number; rounds:number; status:'active'|'passed'|'exhausted'|'stopped'; lastExit:number|null; stopReason:string|null; checkedTurn:string|null; updatedAt:number }
export interface StoredTask extends Task { ownerChatId: string | null; sessionId: string | null }
export {stepPayload,timelineKind,type TimelineKind,type TimelinePayload} from './timeline-events'
export interface StoredArtifact extends Artifact { storagePath: string }
const TASK_SELECT = 'SELECT id,title,path,provider_id AS providerId,owner_chat_id AS ownerChatId,session_id AS sessionId,status,error,created_at AS createdAt,updated_at AS updatedAt,archived_at AS archivedAt,workspace_kind AS workspaceKind FROM workbench_tasks'
const HANDOFF_SELECT='SELECT id,source_task_id AS sourceTaskId,target_task_id AS targetTaskId,purpose,request,packet_sha256 AS packetSha256,artifact_refs_json AS artifactRefsJson,quote_json AS quoteJson,created_at AS createdAt,request_event_id AS requestEventId,source_native_id AS sourceNativeId,target_native_id AS targetNativeId,packet_json AS packetJson,token_hash AS tokenHash FROM workbench_handoffs'
const SOURCE_SELECT='SELECT id,task_id AS taskId,provider_id AS providerId,native_id AS nativeId,cwd,imported_at AS importedAt,first_dispatched_at AS firstDispatchedAt,snapshot_sha256 AS snapshotSha256,observed_fingerprint AS observedFingerprint,selected_message_count AS selectedMessageCount,truncated,snapshot_json AS snapshotJson,pages_json AS pagesJson FROM workbench_sources'
const ART_SELECT = 'SELECT id,task_id AS taskId,name,mime,size,sha256,storage_path AS storagePath,created_at AS createdAt,approved_at AS approvedAt FROM workbench_artifacts'
export function publicTask({ ownerChatId: _owner, sessionId: _session, ...task }: StoredTask): Task { return task }
export function publicArtifact({ storagePath: _path, ...artifact }: StoredArtifact): Artifact { return artifact }

export interface WorkbenchListQuery {
  q?: string
  archived?: 'exclude' | 'only' | 'all'
  limit?: number
  cursor?: string
}
export interface TaskPage {
  tasks: Task[]
  page: {limit: number; total: number; hasMore: boolean; nextCursor: string | null}
}
export const TERMINAL_TASK_STATUSES: readonly TaskStatus[]=['completed','failed','cancelled','interrupted']

function listFilters(query:WorkbenchListQuery) {
  const q=query.q===undefined ? '' : typeof query.q==='string' ? query.q.trim() : null
  const archived=query.archived??'exclude',limit=query.limit??50
  if(q===null || q.length>200 || !['exclude','only','all'].includes(archived) || !Number.isInteger(limit) || limit<1 || limit>100) throw new Error('invalid_request')
  const filterHash=createHash('sha256').update(JSON.stringify({q,archived})).digest('hex')
  let cursor:{v:1;updatedAt:number;id:string;filterHash:string}|undefined
  if(query.cursor!==undefined) {
    try {
      if(typeof query.cursor!=='string' || query.cursor.length>1024 || !/^[A-Za-z0-9_-]+$/.test(query.cursor)) throw new Error()
      const bytes=Buffer.from(query.cursor,'base64url')
      if(bytes.toString('base64url')!==query.cursor) throw new Error()
      const decoded=JSON.parse(bytes.toString('utf8'))
      if(!decoded || decoded.v!==1 || !Number.isSafeInteger(decoded.updatedAt) || decoded.updatedAt<0 || typeof decoded.id!=='string' || !/^[a-f0-9]{8}$/.test(decoded.id) || decoded.filterHash!==filterHash) throw new Error()
      cursor=decoded
    } catch {throw new Error('invalid_cursor')}
  }
  return {q,archived,limit,filterHash,cursor}
}

/** `matters`:接线时交进来的那一个(同一个时钟、同一个实例);不给 ⇒ 就地开一个(单测、只读的报表)。 */
export function makeWorkbenchStore(db: Db, opts: { matters?: MatterStore } = {}) {
  const matterStore=opts.matters??makeMatterStore(db)
  const addProject=(input:{path:string;name?:string;providerId:string}):WorkbenchProject=>{
    db.query('INSERT OR IGNORE INTO workbench_projects(id,path,name,provider_id,created_at) VALUES(?,?,?,?,?)').run('p-'+randomUUID(),input.path,input.name?.trim()||basename(input.path)||input.path,input.providerId,Date.now())
    return projectName(db.query<WorkbenchProject,[string]>(PROJECT_SELECT+' WHERE path=?').get(input.path)!)
  }
  const get = (id: string): StoredTask => {
    const task = db.query<StoredTask, [string]>(`${TASK_SELECT} WHERE id=?`).get(id)
    if (!task) throw new Error('not_found')
    return task
  }
  const artifacts = (id: string) => db.query<StoredArtifact, [string]>(`${ART_SELECT} WHERE task_id=? ORDER BY created_at DESC,rowid DESC`).all(id)
  const matterLog=makeMatterLog(db)
  const execution=makeExecutionSettingsStore(db,matterLog)
  const {steps,events,addEvent:insertEvent,recordAgentEvent:upsertAgentEvent,finishRunActivities:finishActivities}=makeTimelineEvents(db,matterLog)
  const bump=(id:string):number=>{
    const row=db.query<{seq:number},[number,string]>('UPDATE workbench_tasks SET seq=seq+1,updated_at=? WHERE id=? RETURNING seq').get(Date.now(),id)
    if(!row)throw new Error('not_found')
    // 版本号(seq)照旧是详情的 version / 事件的 v;「变了」的信号从 P1a 起只认这件事的游标 —— 同一笔写里推进它(任务与它的那件事同 id)。
    matterLog.touch(id)
    return row.seq
  }
  const version=(id:string)=>db.query<{seq:number},[string]>('SELECT seq FROM workbench_tasks WHERE id=?').get(id)?.seq??0
  const marks=makeReviewMarkStore(db)
  const addEvent=(id:Parameters<typeof insertEvent>[0],kind:Parameters<typeof insertEvent>[1],text:Parameters<typeof insertEvent>[2],sourceId:Parameters<typeof insertEvent>[3]=null,runId:Parameters<typeof insertEvent>[4]=null,attachments:Parameters<typeof insertEvent>[5]=[],turnId?:string|null,ownerPermission?:Parameters<typeof insertEvent>[8])=>db.transaction(()=>insertEvent(id,kind,text,sourceId,runId,attachments,bump(id),turnId,ownerPermission))()
  const recordAgentEvent=(taskId:Parameters<typeof upsertAgentEvent>[0],runId:Parameters<typeof upsertAgentEvent>[1],event:Parameters<typeof upsertAgentEvent>[2])=>db.transaction(()=>upsertAgentEvent(taskId,runId,event,bump(taskId)))()
  const finishRunActivities=(taskId:Parameters<typeof finishActivities>[0],runId:Parameters<typeof finishActivities>[1],status:Parameters<typeof finishActivities>[2])=>db.transaction(()=>{finishActivities(taskId,runId,status,bump(taskId))})()
  const sourceRow=(row:StoredNativeSource|null)=>row?{...row,truncated:!!row.truncated}:null
  const source=(id:string)=>sourceRow(db.query<StoredNativeSource,[string]>(SOURCE_SELECT+' WHERE task_id=?').get(id))
  const sourceByIdentity=(providerId:string,nativeId:string)=>sourceRow(db.query<StoredNativeSource,[string,string]>(SOURCE_SELECT+' WHERE provider_id=? AND native_id=?').get(providerId,nativeId))
  const handoffs=(id:string):HandoffView[]=>db.query<StoredHandoff,[string,string]>(HANDOFF_SELECT+' WHERE source_task_id=? OR target_task_id=? ORDER BY created_at,rowid').all(id,id).map(({packetJson:_packet,tokenHash:_token,artifactRefsJson,quoteJson,...h})=>{
    const a=get(h.sourceTaskId),b=get(h.targetTaskId)
    return{...h,artifacts:JSON.parse(artifactRefsJson),quote:quoteJson?JSON.parse(quoteJson):null,sourceTitle:a.title,targetTitle:b.title,sourceProviderId:a.providerId,targetProviderId:b.providerId,sourceStatus:a.status,targetStatus:b.status}
  })
  return {
    /** 这件事「变了」的信号(P1a):只有 MatterLog 发;长轮询与订阅从这里等。 */
    feed:matterFeed(db),
    addProject,
    projects:()=>db.query<WorkbenchProject,[]>(PROJECT_SELECT+' ORDER BY created_at,id').all().map(projectName),
    /** 还有没归档任务的文件夹 —— 这些项目即使文件夹没了也要留在列表里(任务行挂在它下面)。 */
    activeTaskPaths:()=>new Set(db.query<{path:string},[]>('SELECT DISTINCT path FROM workbench_tasks WHERE archived_at IS NULL').all().map(r=>r.path)),
    recordConversationEntry:(owner:string,id:string,text:string,source:string)=>makeMessagesStore(db).appendSync!({id,chatId:owner,ts:new Date().toISOString(),direction:'in',kind:'text',text,source}),
    atomic:<T>(operation:()=>T,immediate=false):T=>{const transaction=db.transaction(operation);return immediate?transaction.immediate():transaction()},
    attachments:makeTaskAttachmentStore(db),
    uploadRequestExists:(id:string)=>!!db.query('SELECT id FROM workbench_attachment_uploads WHERE id=?').get(id),
    attachmentUploads:(options:Omit<Parameters<typeof createAttachmentUploads>[0],'db'|'attachments'>)=>createAttachmentUploads({...options,db,attachments:makeTaskAttachmentStore(db)}),
    execution,
    liveInputs:makeLiveInputStore(db),
    controlReceipts:makeControlReceiptStore(db),
    creationReceipts:makeCreationReceiptStore(db),
    entryRequests:createEntryStore(db),
    ledger:makeMatterLedger(db),
    shares:makeMatterShares(db),
    switchExecutor(id:string,providerId:string){
      get(id)
      db.query("UPDATE workbench_tasks SET provider_id=?,session_id=NULL,execution_choice_json=? WHERE id=?").run(providerId,JSON.stringify({defaults:'provider',model:null,reasoningEffort:null}),id)
    },
    taskMatterId:(id:string)=>db.query<{id:string|null},[string]>('SELECT matter_id AS id FROM workbench_tasks WHERE id=?').get(id)?.id??null,
    wechatNotifications:makeWechatNotificationStore(db),
    artifactDeliveries:makeArtifactDeliveryStore(db),
    reviewMarks:{
      list:marks.list,
      set:(input:Parameters<typeof marks.set>[0])=>db.transaction(()=>{
        const row=marks.set(input)
        bump(input.taskId)
        return row
      })(),
    },
    /** 按块撤回留痕(v83);每次写都在同一事务里 bump。 */
    reviewHunks:makeReviewHunkLog(db,bump),
    /**
     * 「答完了、闲着」落成这件事上的一步(M6e 前半,domain/matters/ready-step.ts):最近一轮已经收了 ⇒ 在它上面写
     * `system` / `ready:<turnId>` / `{ready:true}`;已经有了 ⇒ 什么都不写(不推进游标)。最近一轮还在跑 / 没收成 / 一轮都没有 ⇒ 不写。
     * 不 bump 版本号:这一步主人看不见,详情的 version 与 `?since=` 不该因为它变。返回这次是不是新写的。
     */
    markReady:(id:string):boolean=>db.transaction(()=>{
      const turn=db.query<{id:string;status:string},[string]>('SELECT id,status FROM matter_turns WHERE matter_id=? ORDER BY seq DESC LIMIT 1').get(id)
      if(!turn||turn.status!=='completed')return false
      const key=readyStepKey(turn.id)
      if(matterLog.item(id,key))return false
      matterLog.writeItem({matterId:id,turnId:turn.id,kind:'system',status:'completed',key,payload:{...READY_STEP_PAYLOAD}})
      return true
    })(),
    /** 时间线上的步(src 里读时间线读这个);`events` 是它的线上投影(WorkbenchTaskEvent),只给出口与测试。 */
    steps,
    get, artifacts, events, addEvent,recordAgentEvent,finishRunActivities,source,sourceByIdentity,handoffs,bump,version,
    recordHandoffNative:(id:string,nativeId:string):{sourceTaskId:string;targetTaskId:string}|null=>db.transaction(()=>{
      const row=db.query<{sourceTaskId:string;targetTaskId:string},[string,string]>('UPDATE workbench_handoffs SET target_native_id=? WHERE id=? AND target_native_id IS NULL RETURNING source_task_id AS sourceTaskId,target_task_id AS targetTaskId').get(nativeId,id)
      if(row){bump(row.sourceTaskId);bump(row.targetTaskId)}
      return row??null
    })(),
    recordHandoffEvent:(id:string,eventId:number):{sourceTaskId:string;targetTaskId:string}|null=>db.transaction(()=>{
      const row=db.query<{sourceTaskId:string;targetTaskId:string},[number,string]>('UPDATE workbench_handoffs SET request_event_id=? WHERE id=? RETURNING source_task_id AS sourceTaskId,target_task_id AS targetTaskId').get(eventId,id)
      if(row){bump(row.sourceTaskId);bump(row.targetTaskId)}
      return row??null
    })(),
    handoffByToken:(hash:string)=>db.query<StoredHandoff,[string]>(HANDOFF_SELECT+' WHERE token_hash=?').get(hash),
    handoffRecord(taskId:string,id:string){
      const record=db.query<StoredHandoff,[string,string,string]>(HANDOFF_SELECT+' WHERE id=? AND (source_task_id=? OR target_task_id=?)').get(id,taskId,taskId)
      if(!record)throw new Error('not_found');return record
    },
    createHandoff(input:Omit<StoredHandoff,'targetTaskId'|'createdAt'|'targetNativeId'|'requestEventId'> & {targetTaskId:string|null;targetProviderId:string;path:string;title:string;ownerChatId:string|null}) {
      return db.transaction(()=>{
        const old=this.handoffByToken(input.tokenHash);if(old)return old
        const task=input.targetTaskId?get(input.targetTaskId):this.create({title:input.title,path:input.path,providerId:input.targetProviderId,ownerChatId:input.ownerChatId})
        if(!input.targetTaskId)this.update(task.id,'interrupted')
        db.query('INSERT INTO workbench_handoffs(id,source_task_id,target_task_id,purpose,request,packet_sha256,artifact_refs_json,quote_json,created_at,source_native_id,target_native_id,packet_json,token_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(input.id,input.sourceTaskId,task.id,input.purpose,input.request,input.packetSha256,input.artifactRefsJson,input.quoteJson,Date.now(),input.sourceNativeId,null,input.packetJson,input.tokenHash)
        return this.handoffRecord(task.id,input.id)
      })()
    },
    taskByNativeIdentity:(providerId:string,nativeId:string)=>db.query<StoredTask,[string,string]>(TASK_SELECT+' WHERE provider_id=? AND session_id=? ORDER BY updated_at DESC,id DESC LIMIT 1').get(providerId,nativeId),
    /** 话题列表只要“尚未执行”，不能逐个读会话原文和分页快照。 */
    undispatchedSources(ids:string[]) {
      if(!ids.length)return new Set<string>()
      const rows=db.query<{id:string},[string]>(`SELECT task_id AS id FROM workbench_sources
        WHERE first_dispatched_at IS NULL AND task_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids))
      return new Set(rows.map(row=>row.id))
    },
    markSourceDispatched(id:string){db.query('UPDATE workbench_sources SET first_dispatched_at=COALESCE(first_dispatched_at,?) WHERE task_id=?').run(Date.now(),id)},
    importSource(input:Omit<StoredNativeSource,'id'|'taskId'|'importedAt'|'firstDispatchedAt'|'selectedMessageCount'> & {title:string;ownerChatId:string|null;messages:NativeHistoryMessage[];/** 任务的真目录(realpath 之后);cwd 是原会话记下的原样路径。 */path:string}) {
      return db.transaction(()=>{
        const existing=sourceByIdentity(input.providerId,input.nativeId)
        if(existing)return{task:get(existing.taskId),source:publicSource(existing),created:false}
        const task=this.create({title:input.title,path:input.path,providerId:input.providerId,ownerChatId:input.ownerChatId,origin:{surface:'cli'}}),id=randomUUID(),now=Date.now()
        db.query('UPDATE workbench_tasks SET execution_choice_json=? WHERE id=?').run(JSON.stringify(NATIVE_EXECUTION_CHOICE),task.id)
        db.query('INSERT INTO workbench_sources(id,task_id,provider_id,native_id,cwd,imported_at,snapshot_sha256,observed_fingerprint,selected_message_count,truncated,snapshot_json,pages_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,task.id,input.providerId,input.nativeId,input.cwd,now,input.snapshotSha256,input.observedFingerprint,input.messages.length,input.truncated?1:0,input.snapshotJson,input.pagesJson)
        for(const message of input.messages)addEvent(task.id,message.role==='user'?'user':'text',message.text,id)
        this.session(task.id,input.nativeId);this.update(task.id,'interrupted')
        return{task:get(task.id),source:publicSource(source(task.id)!),created:true}
      })()
    },
    projectProvider: (path:string) => db.query<{providerId:string},[string]>('SELECT provider_id AS providerId FROM workbench_tasks WHERE path=? ORDER BY updated_at DESC,id DESC LIMIT 1').get(path)?.providerId ?? null,
    list: () => db.query<StoredTask, []>(`${TASK_SELECT} ORDER BY updated_at DESC,rowid DESC LIMIT 200`).all().map(publicTask),
    listOwned:(ownerChatId:string,limit=8)=>db.query<StoredTask,[string,number]>(`${TASK_SELECT} WHERE owner_chat_id=? AND archived_at IS NULL ORDER BY updated_at DESC,id DESC LIMIT ?`).all(ownerChatId,Math.max(1,Math.min(20,limit))).map(publicTask),
    ownedProjects(ownerChatId:string,providers?:readonly string[]):Array<{path:string;providerId:string}> {
      const rows=db.query<{path:string;providerId:string},[string]>("SELECT path,provider_id AS providerId FROM workbench_tasks WHERE owner_chat_id=? AND workspace_kind='project' AND id NOT IN (SELECT task_id FROM workbench_worktrees) ORDER BY updated_at DESC,id DESC").all(ownerChatId)
      const accepted=[...new Set(providers??[])]
      const available=accepted.length
        ? db.query<{path:string;providerId:string},string[]>(`SELECT path,provider_id AS providerId FROM workbench_tasks WHERE owner_chat_id=? AND workspace_kind='project' AND id NOT IN (SELECT task_id FROM workbench_worktrees) AND provider_id IN (${accepted.map(()=>'?').join(',')}) ORDER BY updated_at DESC,id DESC`).all(ownerChatId,...accepted)
        : []
      const preferred=new Map<string,string>()
      for(const row of available)if(!preferred.has(row.path))preferred.set(row.path,row.providerId)
      const seen=new Set<string>()
      return rows.filter(row=>seen.has(row.path)?false:(seen.add(row.path),true)).map(row=>({...row,providerId:preferred.get(row.path)??row.providerId}))
    },
    /** Real-time keyset paging, not a snapshot: updated tasks can move before a cursor. */
    listPage(query:WorkbenchListQuery={}):TaskPage {
      const {q,archived,limit,filterHash,cursor}=listFilters(query)
      const where:string[]=[],args:Array<string|number>=[]
      if(archived!=='all')where.push(archived==='only' ? 'archived_at IS NOT NULL' : 'archived_at IS NULL')
      if(q) {
        const pattern='%'+q.replace(/[\\%_]/g,char=>'\\'+char)+'%'
        where.push("(title LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\' OR path IN (SELECT path FROM workbench_projects WHERE name LIKE ? ESCAPE '\\'))")
        args.push(pattern,pattern,pattern,pattern)
      }
      const filter=where.length ? ' WHERE '+where.join(' AND ') : ''
      return db.transaction(()=>{
        const total=db.query<{count:number},Array<string|number>>('SELECT COUNT(*) AS count FROM workbench_tasks'+filter).get(...args)!.count
        const pageWhere=[...where],pageArgs=[...args]
        if(cursor) {
          pageWhere.push('(updated_at < ? OR (updated_at = ? AND id < ?))')
          pageArgs.push(cursor.updatedAt,cursor.updatedAt,cursor.id)
        }
        const rows=db.query<StoredTask,Array<string|number>>(TASK_SELECT+(pageWhere.length ? ' WHERE '+pageWhere.join(' AND ') : '')+' ORDER BY updated_at DESC,id DESC LIMIT ?').all(...pageArgs,limit+1)
        const hasMore=rows.length>limit,tasks=rows.slice(0,limit).map(publicTask),last=tasks.at(-1)
        const nextCursor=hasMore && last ? Buffer.from(JSON.stringify({v:1,updatedAt:last.updatedAt,id:last.id,filterHash})).toString('base64url') : null
        return {tasks,page:{limit,total,hasMore,nextCursor}}
      })()
    },
    setArchived(id:string,archived:boolean):StoredTask {
      if(typeof archived!=='boolean')throw new Error('invalid_request')
      get(id)
      if(archived) {
        const result=db.query("UPDATE workbench_tasks SET archived_at=COALESCE(archived_at,?) WHERE id=? AND status IN ('completed','failed','cancelled','interrupted') AND (error IS NULL OR error!='writer_not_closed')").run(Date.now(),id)
        if(!result.changes)throw new Error('workbench_busy')
      } else db.query('UPDATE workbench_tasks SET archived_at=NULL WHERE id=?').run(id)
      return get(id)
    },
    clearWriterError(id:string) {
      db.query("UPDATE workbench_tasks SET error=NULL,writer_groups=NULL WHERE id=? AND error='writer_not_closed'").run(id)
    },
    /** 独立工作区(v74,2026-10-07):这件事在哪个 worktree、源项目、分支;removedAt 非空 = 目录已删(分支保留)。 */
    worktrees: {
      /** scriptSha = 建工作区时的 HEAD(v79):脚本从这个提交读;git 读不出来 ⇒ null(这个工作区就没有脚本)。 */
      record(input:{taskId:string;projectPath:string;repoRoot:string;root:string;branch:string;scriptSha?:string|null;start?:WorktreeStart}) {
        db.query('INSERT OR IGNORE INTO workbench_worktrees(task_id,project_path,repo_root,root,branch,created_at,script_sha) VALUES(?,?,?,?,?,?,?)').run(input.taskId,input.projectPath,input.repoRoot,input.root,input.branch,Date.now(),input.scriptSha??null)
        if(input.start&&!matterLog.item(input.taskId,'worktree-origin')) {
          const text=`从 ${input.start.base} @ ${input.start.sha.slice(0,7)} 开始。\n起点提交：${input.start.sha}${input.start.notices.length?'\n'+input.start.notices.join('\n'):''}`
          matterLog.writeItem({matterId:input.taskId,kind:'system',status:'completed',key:'worktree-origin',payload:{text,v:bump(input.taskId),worktreeStart:input.start}})
        }
      },
      get(taskId:string):WorktreeRecord|null {
        const row = db.query<WorktreeRecord,[string]>('SELECT task_id AS taskId,project_path AS projectPath,repo_root AS repoRoot,root,branch,created_at AS createdAt,removed_at AS removedAt,merged_at AS mergedAt,script_sha AS scriptSha,port,setup_at AS setupAt FROM workbench_worktrees WHERE task_id=?').get(taskId)??null
        const start=matterLog.item(taskId,'worktree-origin')?.payload.worktreeStart as WorktreeStart|undefined
        return row&&start?{...row,start}:row
      },
      /** 端口(v79,部分唯一索引):别的工作区已经占了这个端口 ⇒ false(allocatePort 接着找下一个)。null = 放掉。 */
      setPort(taskId:string,port:number|null):boolean {
        try { return db.query('UPDATE workbench_worktrees SET port=? WHERE task_id=?').run(port,taskId).changes>0 }
        catch(error) { if(/UNIQUE/i.test(String((error as Error).message)))return false; throw error }
      },
      getPort(taskId:string):number|null {
        return db.query<{port:number|null},[string]>('SELECT port FROM workbench_worktrees WHERE task_id=?').get(taskId)?.port??null
      },
      /** 所有工作区已经拿着的端口(删了目录的也算,重新打开还用同一个)。 */
      usedPorts():Set<number> {
        return new Set(db.query<{port:number},[]>('SELECT port FROM workbench_worktrees WHERE port IS NOT NULL').all().map(row=>row.port))
      },
      /** 在跑脚本的进程组,格式同 writer_groups;starts = 各组组长的启动时刻(毫秒,与 groups 一一对应;重启后核对用)。空 ⇒ 清掉。 */
      setScriptGroups(taskId:string,groups:readonly number[],bootMs?:number,starts?:readonly number[]) {
        const value=bootMs===undefined?groups:{boot:Math.round(bootMs),groups,...(starts&&starts.length===groups.length?{starts:starts.map(Math.round)}:{})}
        db.query('UPDATE workbench_worktrees SET script_groups=? WHERE task_id=?').run(groups.length?JSON.stringify(value):null,taskId)
      },
      scriptGroups(taskId:string):{groups:number[]|null;boot:number|null;starts:number[]|null} {
        return parseScriptGroups(db.query<{g:string|null},[string]>('SELECT script_groups AS g FROM workbench_worktrees WHERE task_id=?').get(taskId)?.g??null)
      },
      /** 记着进程组的那些行(重启后核对)。 */
      scriptGroupRows():Array<{taskId:string;groups:number[]|null;boot:number|null;starts:number[]|null}> {
        return db.query<{taskId:string;g:string},[]>('SELECT task_id AS taskId,script_groups AS g FROM workbench_worktrees WHERE script_groups IS NOT NULL').all().map(row=>({taskId:row.taskId,...parseScriptGroups(row.g)}))
      },
      /** setup 跑完了(只记第一次)。 */
      markSetup(taskId:string,at=Date.now()) { db.query('UPDATE workbench_worktrees SET setup_at=COALESCE(setup_at,?) WHERE task_id=?').run(at,taskId) },
      /** 重新打开:目录是新检出的,setup 装的东西跟着旧目录没了 ⇒ setup_at 一起清掉,下次照样先跑 setup。 */
      markReopened(taskId:string) { db.query('UPDATE workbench_worktrees SET removed_at=NULL,setup_at=NULL WHERE task_id=?').run(taskId) },
      markRemoved(taskId:string) { db.query('UPDATE workbench_worktrees SET removed_at=COALESCE(removed_at,?) WHERE task_id=?').run(Date.now(),taskId) },
      clearMerged(taskId:string) { db.query('UPDATE workbench_worktrees SET merged_at=NULL WHERE task_id=?').run(taskId) },
      markMerged(taskId:string) { db.query('UPDATE workbench_worktrees SET merged_at=COALESCE(merged_at,?) WHERE task_id=?').run(Date.now(),taskId) },
      /** ref 保留期的清理用(service/checkpoint-retention.ts):每个工作区行 + 任务的归档时刻。 */
      all():Array<{taskId:string;repoRoot:string;branch:string;archivedAt:number|null}> {
        return db.query<{taskId:string;repoRoot:string;branch:string;archivedAt:number|null},[]>('SELECT w.task_id AS taskId,w.repo_root AS repoRoot,w.branch,t.archived_at AS archivedAt FROM workbench_worktrees w JOIN workbench_tasks t ON t.id=w.task_id').all()
      },
    },
    /** 每件事花了多少额度(v82 起;M2b 起记在这件事的轮上):执行者自己在一轮结束时报的,一轮一份;不报的轮不算。 */
    usage: {
      totals(taskId:string):UsageTotals {
        return sumUsage(db.query<{u:string},[string]>('SELECT usage_json AS u FROM matter_turns WHERE matter_id=? AND usage_json IS NOT NULL ORDER BY seq').all(taskId).map(x=>JSON.parse(x.u) as TurnUsage))
      },
      /** 某个时刻以来各执行者在一起做里用了多少(周报用)。 */
      sinceByProvider(at:number):Array<{providerId:string;turns:number;input:number|null;output:number|null}> {
        return db.query<{providerId:string;turns:number;input:number|null;output:number|null},[number]>(`SELECT t.executor AS providerId,COUNT(*) AS turns,SUM(json_extract(t.usage_json,'$.input')) AS input,SUM(json_extract(t.usage_json,'$.output')) AS output
          FROM matter_turns t JOIN matters m ON m.id=t.matter_id WHERE m.kind='task' AND t.usage_json IS NOT NULL AND t.ended_at>=? GROUP BY t.executor ORDER BY t.executor`).all(at)
      },
    },
    /** 做到条件成立为止(v80):命令只在建任务时写一次 —— 这里没有、也不许有改命令的方法。 */
    goals: {
      create(taskId:string,input:{command:string;maxRounds:number}) {
        db.query("INSERT INTO workbench_goals(task_id,command,max_rounds,status,updated_at) VALUES(?,?,?,'active',?)").run(taskId,input.command,input.maxRounds,Date.now())
        bump(taskId)
      },
      get(taskId:string):GoalRecord|null {
        return db.query<GoalRecord,[string]>('SELECT task_id AS taskId,command,max_rounds AS maxRounds,rounds,status,last_exit AS lastExit,stop_reason AS stopReason,checked_turn AS checkedTurn,updated_at AS updatedAt FROM workbench_goals WHERE task_id=?').get(taskId)??null
      },
      /** 只投影本轮的结果，不带命令、输出。turnSeq 不是 matter_turns.seq。
       * 运行时精确比对去重键；收工后还要最后一轮来自同一次 run，且在检查之前结束。 */
      forRoster(ids:string[], liveTurn:(id:string)=>string|undefined) {
        const out=new Map<string,'passed'|'exhausted'|'active'>()
        if(!ids.length)return out
        const goals=db.query<Pick<GoalRecord,'taskId'|'status'|'checkedTurn'|'lastExit'|'updatedAt'> & {run:string|null;ended:number|null},[string]>(`
          SELECT g.task_id AS taskId,g.status,g.checked_turn AS checkedTurn,g.last_exit AS lastExit,g.updated_at AS updatedAt,
            t.run_id AS run,CASE WHEN t.status='completed' THEN t.ended_at END AS ended
          FROM workbench_goals g LEFT JOIN matter_turns t ON t.id=(
            SELECT id FROM matter_turns WHERE matter_id=g.task_id ORDER BY seq DESC LIMIT 1)
          WHERE g.task_id IN (SELECT value FROM json_each(?)) AND g.status!='stopped'`).all(JSON.stringify(ids))
        for(const g of goals){
          if(g.status==='active'){out.set(g.taskId,'active');continue}
          if(!g.checkedTurn||!g.run||g.ended===null||!g.checkedTurn.startsWith(g.run+':'))continue
          const live=liveTurn(g.taskId)
          if(live!==undefined?live!==g.checkedTurn:g.ended>=g.updatedAt)continue
          if(g.status==='passed'&&g.lastExit===0)out.set(g.taskId,'passed')
          if(g.status==='exhausted')out.set(g.taskId,'exhausted')
        }
        return out
      },
      /** 一次检查跑完:记退出码、这是第几轮、检查的是哪一轮(去重用)。只改还在进行的。 */
      recordCheck(taskId:string,input:{checkedTurn:string;exit:number|null;rounds:number}) {
        db.query("UPDATE workbench_goals SET checked_turn=?,last_exit=?,rounds=?,updated_at=? WHERE task_id=? AND status='active'").run(input.checkedTurn,input.exit,input.rounds,Date.now(),taskId)
        bump(taskId)
      },
      /** 结束(passed / exhausted / stopped + 原因)。结束过的不再变。 */
      finish(taskId:string,status:'passed'|'exhausted'|'stopped',reason?:string) {
        db.query("UPDATE workbench_goals SET status=?,stop_reason=?,updated_at=? WHERE task_id=? AND status='active'").run(status,reason??null,Date.now(),taskId)
        bump(taskId)
      },
    },
    /** 主人批过的工作区脚本(v79):按 (仓库键, 脚本内容哈希),内容一变就不算批过。 */
    scriptApprovals: {
      has(repoKey:string,hash:string):boolean {
        return db.query('SELECT 1 FROM workbench_script_approvals WHERE repo_key=? AND config_hash=?').get(repoKey,hash)!=null
      },
      add(repoKey:string,hash:string,at=Date.now()) {
        db.query('INSERT OR IGNORE INTO workbench_script_approvals(repo_key,config_hash,approved_at) VALUES(?,?,?)').run(repoKey,hash,at)
      },
    },
    /** 关不掉的执行程序的进程组(v73,2026-10-06):退出证据从这里查,见 lifecycle 的 writer 守望。 */
    setWriterGroups(id:string,groups:readonly number[],bootMs?:number) {
      db.query('UPDATE workbench_tasks SET writer_groups=? WHERE id=?').run(groups.length?JSON.stringify(bootMs===undefined?groups:{boot:Math.round(bootMs),groups}):null,id)
    },
    /** 所有还挂着「没确认退出」的任务;groups=null ⇒ 旧记录 / 执行者没交出进程组,没有证据可查。 */
    writerHolds():Array<{id:string;title:string;path:string;groups:number[]|null;boot:number|null}> {
      return db.query<{id:string;title:string;path:string;groups:string|null},[]>("SELECT id,title,path,writer_groups AS groups FROM workbench_tasks WHERE error='writer_not_closed'").all()
        .map(row=>({id:row.id,title:row.title,path:row.path,...parseGroups(row.groups)}))
    },
    /**
     * 建任务 = 建这件事(M2):同一个事务里先建 matter(同 id、kind=task),再建任务指着它。出生地只在这一次写(v77 之后改不了),
     * 所以由调用方在这里给,不再事后补。
     */
    create(input: { title: string; path: string; providerId: string; ownerChatId: string | null;workspaceKind?:'project'|'managed';registerProject?:boolean;origin?:{matterId?:string|null;messageId?:string|null;surface?:MatterOrigin|null} }): StoredTask {
      return db.transaction(()=>{
        let id: string
        do { id = randomBytes(4).toString('hex') } while (db.query('SELECT 1 FROM workbench_tasks WHERE id=?1 UNION ALL SELECT 1 FROM matters WHERE id=?1').get(id))
        const now = Date.now()
        if(input.registerProject!==false)addProject(input)
        matterStore.create({id,kind:'task',title:input.title,projectPath:input.path,ownerChatId:input.ownerChatId,originMatterId:input.origin?.matterId??null,originMessageId:input.origin?.messageId??null,origin:input.origin?.surface??null})
        db.query('INSERT INTO workbench_tasks(id,title,path,provider_id,owner_chat_id,status,created_at,updated_at,workspace_kind,matter_id) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,input.title,input.path,input.providerId,input.ownerChatId,'queued',now,now,input.workspaceKind??'project',id)
        return get(id)
      })()
    },
    update(id: string, status: TaskStatus, error: string | null = null) {
      db.transaction(()=>{
        db.query('UPDATE workbench_tasks SET status=?,error=?,updated_at=? WHERE id=?').run(status,error,Date.now(),id)
        bump(id)
      })()
    },
    session(id: string, sessionId: string | null) { db.transaction(()=>{db.query('UPDATE workbench_tasks SET session_id=? WHERE id=?').run(sessionId,id);bump(id)})() },
    recover() {
      this.ledger.interrupt()
      const rows = db.query<{ id: string; path: string; status: TaskStatus }, []>("SELECT id,path,status FROM workbench_tasks WHERE status IN ('queued','running','cancelling')").all()
      db.transaction(() => {
        // 轮记不上不挡开机对账(任务自己的中断照记)。
        try{execution.interruptAll(rows.map(row=>row.id))}catch{/* 只少几轮的结局 */}
        for (const { id,path,status } of rows) {
          finishRunActivities(id,null,'interrupted')
          db.query("UPDATE workbench_tasks SET status='interrupted',error='daemon_restarted',updated_at=? WHERE id=?").run(Date.now(),id)
          addEvent(id, 'system', status === 'queued'
            ? '服务重启时任务仍在等待，未自动派发。原请求已保留，请补充要求后手动继续。'
            : `服务重启，任务已中断，未自动重跑。已保存的成果版本仍可查看；中断前尚未收集的文件保留在 ${join(path,'.cc-workbench',id)}。请先确认原执行程序已退出并检查该文件夹，再补充要求继续。`)
        }
        // 「没确认退出」(writer_not_closed)要等退出证据才解除。文件夹本身已经不在了,就没有东西可保护了 ——
        // 这就是证据:解除标记、留一句说明,这件事才能归档 / 续上。文件夹还在的照旧不动(那条防线不变)。
        // 2026-10-05 主人截图:自检临时目录早删了,标记却卡了三天,一起做里永远挂着一条红字。
        const stale=db.query<{id:string;path:string},[]>("SELECT id,path FROM workbench_tasks WHERE error='writer_not_closed'").all()
        for (const { id,path } of stale) {
          if (existsSync(path)) continue
          db.query("UPDATE workbench_tasks SET error=NULL,writer_groups=NULL,updated_at=? WHERE id=? AND error='writer_not_closed'").run(Date.now(),id)
          addEvent(id,'system','执行程序当时没有确认退出；它的工作文件夹已经不在了，这条占用随之解除。')
        }
      })()
    },
    addArtifact(input: Omit<StoredArtifact, 'id' | 'createdAt' | 'approvedAt'>) {
      db.transaction(()=>{
        db.query('INSERT OR IGNORE INTO workbench_artifacts(id,task_id,name,mime,size,sha256,storage_path,created_at) VALUES(?,?,?,?,?,?,?,?)').run(randomUUID(),input.taskId,input.name,input.mime,input.size,input.sha256,input.storagePath,Date.now())
        bump(input.taskId)
      })()
    },
    artifact(taskId: string, id: string): StoredArtifact {
      const artifact = db.query<StoredArtifact, [string,string]>(`${ART_SELECT} WHERE task_id=? AND id=?`).get(taskId,id)
      if (!artifact) throw new Error('not_found')
      return artifact
    },
    approve(taskId: string, id: string, sha256: string) {
      const a = this.artifact(taskId,id)
      if (a.sha256 !== sha256) throw new Error('artifact_changed')
      db.transaction(()=>{
        db.query('UPDATE workbench_artifacts SET approved_at=? WHERE task_id=? AND id=? AND sha256=?').run(Date.now(),taskId,id,sha256)
        bump(taskId)
      })()
    },
    detail(id: string, opts: { since?: number; sinceCursor?: number } = {}) {
      // version 必须先读、events 后读:并发写夹在两次读之间时,宁可让这次的 version 落后于
      // 已经读到的 events(下一轮轮询用同一个 since 会重复看到那几行,按 id 去重即可),
      // 也不要反过来让 version 抢先报出「已追上」而漏掉刚落库、还没读到的那几行。
      // cursor(P1b)同理:先读。下一轮带 since_cursor 回来,夹在中间写的那几步会再来一次(按 id 合并),不会漏。
      const v=version(id),cursor=matterFeed(db).cursor(id),origin=source(id)
      return {handoffs:handoffs(id),...(origin?{source:publicSource(origin)}:{}), task: publicTask(get(id)), events: events(id,opts.since,opts.sinceCursor), artifacts: artifacts(id).map(publicArtifact), version: v, cursor }
    },
  }
}
export type WorkbenchStore = ReturnType<typeof makeWorkbenchStore>
