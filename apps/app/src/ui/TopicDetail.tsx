import { sessionAgentName } from '../view/agents'
import { t } from '../i18n'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Pressable, ScrollView, View } from 'react-native'
import { BackendError, type TopicDetailT } from '../backend/types'
import { useBackendCtx } from '../state/backend-context'
import { isFresh } from '../state/store'
import { useConnection, useQuery } from '../state/hooks'
import { useTopicsRevision } from '../state/useTopics'
import { useLang } from '../i18n/useLang'
import { uuid } from '../net/uuid'
import { appendTopicPage, retainTopicMatters, topicStatus } from '../view/topic-bubble'
import { rememberReference } from '../state/conversation-references'
import { LinkRow } from './Rows'
import { Button } from './Button'
import { relAgo } from '../view/ago'
import { Sheet, Expansion } from './Sheet'
import { Txt } from './Txt'
import { TextField } from './TextField'
import { componentAppearance, space } from './tokens'
import { AgentAvatar } from './AgentAvatars'
import { BusyIndicator } from './motion'

/** 同名的文件夹带上上一级(client/app),分得清是哪个。 */
function folderLabel(f: { root: string; name: string }, all: Array<{ root: string; name: string }>): string {
  if (all.filter(x => x.name === f.name).length < 2) return f.name
  const parts = f.root.split(/[\\/]/).filter(Boolean)
  return parts.slice(-2).join('/') || f.name
}

/** 从话题里点出去的几处,由各端自己接:手机是换页,桌面是在旁边打开。 */
export type TopicNav = {
  back(): void
  /** 这个话题已经并进了另一个。 */
  merged(into: string): void
  openMatter(id: string): void
  respond(id: string, session: { kind: 'task' | 'terminal'; requestId: string | null }): void
  locate(messageId: string): void
  /** 这一条是在哪条会话里聊的;打不开结束了的会话的那一端不给。 */
  openSource?(matterId: string): void
  memory?(): void
}

/**
 * 一个话题:会话、CC 记得的、最近聊到,和管理(改名、合并、拆开、挪文件夹、删)。手机和桌面是同一份。
 * opened:主人刚点开的(读一次不算点开);onSlept:点开以后它又睡了(手机回到这一页时收起)。
 */
export function TopicDetail({ id, opened: clicked, nav, header, surface = 'phone', onSlept }: {
  id: string; opened: boolean; nav: TopicNav; header(title: string): ReactNode; surface?: 'phone' | 'desktop'; onSlept?(slept: boolean): void
}) {
  const lang = useLang(), zh = lang === 'zh-Hans', phone = surface === 'phone'
  const row = phone ? undefined : { minHeight: componentAppearance.identity.headerTarget }
  const { backend, store } = useBackendCtx(), conn = useConnection()
  const go = useRef(nav)
  go.current = nav
  const revoked=conn.state==='revoked'
  const enabled = conn.topics === 'v1' && conn.state === 'online'
  const matterRange=useRef({backend,id,target:0})
  if(matterRange.current.backend!==backend||matterRange.current.id!==id)matterRange.current={backend,id,target:0}
  // 还在不在这一个话题上:换话题、离开才变。内容刷新不算 —— 读到一半来了一次刷新,读到的照样要用
  // (2026-12-29:以前拿刷新次数当这个用,「并到…」的话题清单会被丢掉,只剩一句「没有别的话题」)。
  const page = useRef(0)
  const query = useQuery(`topic:${id}`, () => backend.topicDetail({ id }), { enabled, refreshOnMount: true })
  useTopicsRevision(enabled, query.refresh)
  const [stored, setData] = useState<TopicDetailT>()
  const dataBackend = useRef(backend)
  const data = !revoked && conn.topics === 'v1' && query.error !== 'not_found' && stored?.topic.id === id && dataBackend.current === backend ? stored : undefined
  useEffect(() => { const into=query.data?.topic.mergedInto; if(into && into!==id){page.current++;go.current.merged(into)} },[query.data?.topic.mergedInto,id])
  const [opened, setOpened] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [rangeError, setRangeError] = useState(false)
  const [editing, setEditing] = useState(false), [name, setName] = useState(''), [targets, setTargets] = useState<Array<{id:string;title:string}> | null>(null), [deleting, setDeleting] = useState(false)
  const edit = async (action: 'rename'|'merge'|'delete'|'wrong', input: {id:string;title?:string;into?:string}) => {
    if (!enabled || lock.current) return
    const at=page.current
    lock.current=true;setBusy(true)
    try { await backend.topicEdit(action,input);if(at!==page.current)return;if(action==='delete'||action==='merge')go.current.back();else { await query.refresh();setNote(zh?'记下了。':'Updated.') } }
    catch { setNote(zh?'结果待核对，请刷新查看。':'Check the result by refreshing.') }
    finally {lock.current=false;setBusy(false)}
  }
  /** 拆开 / 挪文件夹:和改名同一把锁;拆不开时说为什么。 */
  const correct = async (run: () => Promise<void>) => {
    if (!enabled || lock.current) return
    const at=page.current
    lock.current=true;setBusy(true)
    try { await run();if(at!==page.current)return;setMoving(null);await query.refresh();void loadTargets().catch(()=>{});setNote(zh?'记下了。':'Updated.') }
    catch (e) {
      if(at!==page.current)return
      const code=e instanceof BackendError?e.code:''
      const why:Record<string,[string,string]>={topic_later_merge:['后来又合过一次，先拆开后来那次。','It was merged again later; split that one first.'],topic_gone:['这个话题已经不在了。','That topic is gone.'],topic_private:['那是私人话题，文件夹挂不上去。','That topic is private; folders can\'t go there.']}
      const said=why[code]
      if(code==='stale')void query.refresh()
      setNote(said?said[zh?0:1]:(zh?'结果待核对，请刷新查看。':'Check the result by refreshing.'))
    }
    finally {lock.current=false;setBusy(false)}
  }
  const [moving, setMoving] = useState<string | null>(null), [merging, setMerging] = useState(false)
  const loadTargets = async () => { const at=page.current;const result:Array<{id:string;title:string}>=[];let cursor:string|undefined;do{const page=await backend.topics({view:'all',limit:50,cursor});result.push(...page.topics.filter(t=>t.id!==id));cursor=page.nextCursor??undefined}while(cursor);if(at===page.current)setTargets(result) }
  const [busy, setBusy] = useState(false)
  const generation = useRef(0), lock = useRef(false)
  useEffect(()=>{setEditing(false);setMerging(false);setTargets(null);setDeleting(false);setName('');return()=>{page.current++}},[backend,id])
  const request = useRef({ id, requestId: uuid() })
  useEffect(() => {
    const gen=++generation.current, range=matterRange.current
    setRangeError(false)
    const sameBackend=dataBackend.current===backend
    dataBackend.current=backend
    if(!sameBackend)setData(undefined)
    if(revoked||['not_found','forbidden','unauthorized','revoked'].includes(query.error??'')){range.target=0;setData(undefined);return}
    if(query.error){setData(old=>sameBackend&&old?.topic.id===id?old:undefined);return}
    const initial=query.data
    if(!initial){setData(undefined);return}
    if(initial.topic.id!==id||initial.topic.mergedInto){range.target=0;setData(initial);return}
    let active=true
    void retainTopicMatters(initial,p=>backend.topicDetail(p),range.target,()=>active&&gen===generation.current&&matterRange.current===range).then(next=>{
      if(!next)return
      range.target=Math.max(range.target,next.matters.length);setData(next);setRangeError(false);setNote(null)
    }).catch(error=>{
      if(!active||gen!==generation.current)return
      if(error instanceof BackendError&&['not_found','forbidden','unauthorized','revoked'].includes(error.code)){range.target=0;setData(undefined)}
      setRangeError(true);setNote(zh?'尚未同步 · 暂时读不到，重试':'Not synced. Retry')
    })
    return()=>{active=false}
  }, [backend,id,query.data,query.error,zh,revoked])
  useEffect(() => {
    if (!enabled || !clicked) return
    let active = true
    // Same click retries with the same request id; reading and closing never writes closed.
    if (request.current.id !== id) request.current = { id, requestId: uuid() }
    setOpened(false)
    void (async () => {
      try {
        await backend.topicOpen(id, request.current.requestId)
        // An older read may still be in flight. Only a read issued after the click's
        // receipt can establish the open state we later fold after successful sleep.
        const since = store.clock(), current = store.query(`topic:${id}`, () => backend.topicDetail({ id }))
        await current.revalidate(since)
        const read = current.get()
        if (active && isFresh(read, since) && !read.error && read.data?.topic.bubbleState === 'open') setOpened(true)
      } catch { if (active) setNote(zh ? '尚未同步' : 'Not synced') }
    })()
    return () => { active = false }
  }, [backend, store, id, clicked, enabled, zh])
  const more = async (section: 'entries' | 'matters' | 'messages') => {
    const cursor = data?.pages[section].nextCursor
    if (!enabled || !cursor || lock.current) return
    lock.current = true; setBusy(true); setNote(null)
    const gen = generation.current
    try {
      const next = await backend.topicDetail({ id, section, cursor, limit:20 })
      if (gen !== generation.current) return
      if (next.revision !== data?.revision) { await query.refresh(); return }
      setData(old => {
        const merged=old?appendTopicPage(old,next,section):next
        if(!merged)return old
        if(section==='matters')matterRange.current.target=Math.max(matterRange.current.target,merged.matters.length)
        return merged
      })
    } catch { setNote(zh ? '暂时读不到，重试' : 'Cannot read right now. Retry') }
    finally { lock.current = false; setBusy(false) }
  }
  const slept = opened && !query.error && data?.topic.bubbleState === 'closed'
  useEffect(() => { onSlept?.(slept) }, [slept, onSlept])
  const sessions=data?.matters.filter(m=>m.session)??[]
  const active=sessions.filter(m=>m.session!.activity==='waiting'||m.session!.activity==='running').sort((a,b)=>Number(a.session!.activity!=='waiting')-Number(b.session!.activity!=='waiting'))
  const rest=sessions.filter(m=>!active.includes(m))
  const sessionSection=(items:TopicDetailT['matters'],title:string)=>(
    <View><Txt accessibilityRole="header">{title}</Txt>
          {!items.length?<Txt role="small" tone="inkSoft">{zh?'这个项目还没有会话':'No sessions in this project yet'}</Txt>:null}
          {items.map(m=>{const s=m.session!,name=sessionAgentName(s.executor, s.displayName),time=relAgo(s.updatedAt,Date.now(),lang);return <View key={m.id} testID={`topic-matter-${m.id}`}>
            <Pressable testID={`topic-session-${m.id}`} accessibilityRole="button" accessibilityLabel={[s.title,name,s.latestStep,time].filter(Boolean).join(', ')} onPress={()=>{rememberReference(backend,m.id);nav.openMatter(m.id)}} style={({pressed})=>({flexDirection:'row',alignItems:'center',gap:space.m,minHeight:componentAppearance.matterRow.minHeight.phone,paddingVertical:phone?space.m:space.s,opacity:pressed?0.7:1})}>
              <AgentAvatar id={s.executor} names={{[s.executor]:name}} size={componentAppearance.identity.agentSize.phone} />
              <View style={{flex:1,gap:space.xs}}><Txt role="body" content="user">{s.title}</Txt><Txt role="small" tone="inkSoft" content="user">{name} · {s.latestStep}</Txt><Txt role="caption" tone="inkSoft">{time}</Txt></View>
            </Pressable>
            {s.activity==='waiting'?<Button surface={surface} testID={`topic-session-respond-${m.id}`} kind="secondary" label={s.requestId?(zh?'回应':'Respond'):(zh?'查看回应':'View response')} disabled={!enabled} onPress={()=>nav.respond(m.id,s)} />:null}
          </View>})}
        </View>
  )
  return <View style={{ flex: 1 }}>
    {header(data?.topic.title ?? (zh ? '话题' : 'Topic'))}
    <ScrollView testID="topic-sheet" contentContainerStyle={{ padding: space.xl, gap: space.l }}>
      {!data && query.loading ? <BusyIndicator testID="topic-loading" label={zh ? '正在读取' : 'Loading'} /> : null}
      {!enabled || query.error || note ? <Txt testID="topic-note" role="meta" tone="inkSoft">{query.error === 'not_found' ? (zh ? '这个话题已不可用' : 'This topic is unavailable') : note ?? (zh ? '尚未同步' : 'Not synced')}</Txt> : null}
      {query.error || rangeError ? <Button surface={surface} testID="topic-retry" kind="secondary" label={zh ? '暂时读不到，重试' : 'Cannot read right now. Retry'} onPress={() => void query.refresh()} /> : null}
      {data && conn.topics === 'v1' ? <>
        {active.length?sessionSection(active,zh?'这个项目的会话':'Sessions in this project'):null}
        {data.topic.description ? <Txt content="user">{data.topic.description}</Txt> : null}
        {data.topic.summary ? <Txt content="user">{data.topic.summary}</Txt> : null}
        {!active.length||rest.length?sessionSection(rest,active.length?(zh?'其他会话':'Other sessions'):(zh?'这个项目的会话':'Sessions in this project')):null}
        {data.matters.some(m=>!m.session) ? <View><Txt accessibilityRole="header">{zh ? '相关事项' : 'Related work'}</Txt>
          {data.matters.filter(m=>!m.session).map(m => <LinkRow key={m.id} testID={`topic-matter-${m.id}`} label={m.title} detail={topicStatus(m.state) ? t(lang, `status.${topicStatus(m.state)!}`) : (zh ? '尚未同步' : 'Not synced')} style={row} onPress={() => { rememberReference(backend, m.id); nav.openMatter(m.id) }} />)}
        </View> : null}
        {data.entries.length ? <View><Txt accessibilityRole="header">{zh ? 'CC 记得' : 'CC remembers'}</Txt>
          {data.entries.map(e => <Sheet key={e.id} testID={`topic-entry-${e.id}`} title={`${e.line}${e.status==='superseded'?(zh?' · 不再采用':' · No longer used'):''}${e.recalled ? (zh ? ' · 这次想起' : ' · Recalled this time') : ''}`}><Txt content="user">{e.body}</Txt><Txt role="caption" tone="inkSoft">{e.source} · {relAgo(Date.parse(e.createdTs),Date.now(),lang)}</Txt>
            <View style={{flexDirection:phone?'column':'row',flexWrap:'wrap',gap:space.s,marginTop:space.s}}>
              {nav.openSource&&e.matterId?<Button testID={`topic-source-${e.id}`} kind="secondary" surface={surface} label={zh?'看当时的对话':'Open that conversation'} onPress={()=>nav.openSource!(e.matterId!)} />:null}
              {e.status==='live'?<Button testID={`topic-wrong-${e.id}`} kind="secondary" surface={surface} label={zh?'这条不对':'This is wrong'} disabled={!enabled||busy} onPress={()=>void edit('wrong',{id:e.id})} />:null}
            </View></Sheet>)}
        </View> : null}
        {data.messages.length ? <View><Txt accessibilityRole="header">{zh ? '最近聊到' : 'Recently discussed'}</Txt>
          {data.messages.map(m => <LinkRow key={m.id} testID={`topic-message-${m.id}`} label={`${m.speaker === 'owner' ? (zh ? '你' : 'You') : 'CC'} · ${m.excerpt}`} detail={`${relAgo(Date.parse(m.ts),Date.now(),lang)}${m.source === 'episode' ? (zh ? ' · 相关记录' : ' · Related record') : ''}`} style={row} onPress={() => nav.locate(m.id)} />)}
        </View> : null}
        {!data.entries.length && !data.matters.length && !data.messages.length ? <Txt>{zh ? '还没有记下内容' : 'Nothing recorded yet'}</Txt> : null}
        {(['matters', 'entries', 'messages'] as const).map(s => data.pages[s].nextCursor ? <Button surface={surface} key={s} testID={`topic-more-${s}`} kind="secondary" busy={busy} label={`${zh ? '更多' : 'More'} · ${s === 'matters' ? (zh ? '相关事项' : 'Work') : s === 'entries' ? (zh ? '记忆' : 'Memories') : (zh ? '对话' : 'Messages')} (${data.pages[s].total})`} onPress={() => void more(s)} /> : null)}
        <Pressable testID="topic-manage" accessibilityRole="button" accessibilityLabel={zh?'管理话题':'Manage topic'} accessibilityState={{expanded:editing}} disabled={!enabled||busy} onPress={() => {setEditing(!editing);setName(data.topic.title);if(!editing)void loadTargets().catch(()=>setNote(zh?'暂时读不到，重试':'Cannot read right now'))}} style={{minHeight:48,justifyContent:'center'}}><Txt role="small" tone="inkSoft">{zh?'管理话题':'Manage topic'}</Txt></Pressable>
        <Expansion open={editing}><View style={{gap:space.m}}>
          <TextField accessibilityLabel={zh?'话题名称':'Topic name'} value={name} onChangeText={setName} maxLength={120} variant={phone?'plain':'search'} />
          <Button surface={surface} kind="secondary" label={zh?'改名':'Rename'} disabled={!enabled||busy||!name.trim()} onPress={()=>void edit('rename',{id,title:name.trim()})} />
          <Pressable testID="topic-merge-into" accessibilityRole="button" accessibilityLabel={zh?'并到…':'Merge into…'} accessibilityState={{expanded:merging}} disabled={!enabled||busy} onPress={()=>setMerging(!merging)} style={{minHeight:44,justifyContent:'center'}}><Txt role="small">{zh?'并到…':'Merge into…'}</Txt></Pressable>
          {merging&&!targets?.length?<Txt role="small" tone="inkSoft">{targets?(zh?'没有别的话题':'No other topics'):(zh?'正在读取':'Loading')}</Txt>:null}
          {merging?targets?.map(t=><Button surface={surface} key={t.id} testID={`topic-merge-to-${t.id}`} kind="secondary" label={t.title} disabled={!enabled||busy} onPress={()=>void edit('merge',{id,into:t.id})} />):null}
          {data.merges?.length?<Txt>{zh?'合并过的':'Merged in'}</Txt>:null}
          {data.merges?.map(m=><View key={m.id} testID={`topic-merge-${m.id}`} style={{gap:space.s}}><Txt role="small">{m.title} · {relAgo(m.at,Date.now(),lang)}</Txt><Button surface={surface} testID={`topic-unmerge-${m.id}`} kind="secondary" label={zh?'拆开':'Split'} disabled={!enabled||busy} onPress={()=>void correct(()=>backend.topicUnmerge(m.id))} /></View>)}
          {data.folders?.length?<Txt>{zh?'文件夹':'Folders'}</Txt>:null}
          {data.folders?.map((f,i,all)=>{const label=folderLabel(f,all);return <View key={f.root} style={{gap:space.s}}>
            <Pressable testID={`topic-folder-${i}`} accessibilityRole="button" accessibilityLabel={`${label} · ${zh?'挪到…':'Move to…'}`} accessibilityState={{expanded:moving===f.root}} disabled={!enabled||busy} onPress={()=>setMoving(moving===f.root?null:f.root)} style={{minHeight:44,justifyContent:'center'}}><Txt role="small">{label} · {zh?'挪到…':'Move to…'}</Txt></Pressable>
            {moving===f.root&&!targets?.length?<Txt role="small" tone="inkSoft">{targets?(zh?'没有别的话题':'No other topics'):(zh?'正在读取':'Loading')}</Txt>:null}
            {moving===f.root?targets?.map(t=><Button surface={surface} key={t.id} testID={`topic-move-${t.id}`} kind="secondary" label={t.title} disabled={!enabled||busy} onPress={()=>void correct(()=>backend.topicMoveFolder({id,root:f.root,to:t.id}))} />):null}
          </View>})}
          <Button surface={surface} kind="secondary" label={zh?'删话题':'Delete topic'} onPress={()=>setDeleting(!deleting)} />
          {deleting?<><Txt>{zh?'删除这个话题和记下的内容？':'Delete this topic and its memories?'}</Txt><Button surface={surface} kind="secondary" label={zh?'确认删除':'Confirm deletion'} disabled={!enabled||busy} onPress={()=>void edit('delete',{id})} /></>:null}
        </View></Expansion>
        {nav.memory ? <LinkRow testID="topic-memory" label={zh ? '更多 · 管理记忆' : 'More · Manage memory'} onPress={nav.memory} /> : null}
      </> : null}
    </ScrollView>
  </View>
}
