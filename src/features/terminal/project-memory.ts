import { performance } from 'node:perf_hooks'
import { placedPastEntryIds, renderPlacedItems } from '../../domain/place-map-prompt'
import type { PlaceMapPromptReader, PlacesReader } from '../../ports/places'
import { allowedTopicEntryIds, localTopicContext, sameTopicMachine, readableTopicMetadata } from '../../lib/topic-provenance'
/** SessionStart memory: local evidence only, no model calls or production-state reads in the hook. */
import { open, readFile, realpath, stat, readdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Db } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { pickEntries, renderTopicsBlock, renderTopicsWithinBudget, type MatchTopic } from '../../domain/topic-match'
import { toMatchTopic } from '../../daemon/threads/recall'
import { normalizeRemote, originUrl, parseVirtualProject } from '../../domain/remote-project'

/** repo:origin 归一后的地址。只用来和别的电脑上的会话对上,本机两份独立的克隆仍然各算各的。 */
export interface ProjectIdentity { key: string; roots: string[]; names: string[]; repo?: string; remote?: boolean }
/** One unreadable/mounted path cannot hold every project row hostage. */
export async function boundedProjectIdentity(identify:typeof projectIdentity,path:string):Promise<ProjectIdentity|null> {
  let timer:ReturnType<typeof setTimeout>|undefined
  try{return await Promise.race([Promise.resolve().then(()=>identify(path)).catch(()=>null),new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),250)})])}
  finally{clearTimeout(timer)}
}
interface History { topicId: string; cwd: string }
export interface ProjectMemoryRequest { source: 'claude' | 'codex'; session_id: string; cwd: string; terminal?: import('@wechat-cc/protocol').TerminalLocation | undefined }
const norm = (s: string) => s.normalize('NFKC').trim().toLowerCase()
const within = (path: string, root: string) => { const r = relative(root, path); return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) }

/** Bounded regular-file reads: don't hang on a repository's FIFO or read a huge config. */
async function smallFile(path: string): Promise<string> {
  const s = await stat(path)
  if (!s.isFile() || s.size > 65536) throw new Error('not_small_file')
  return readFile(path, 'utf8')
}

/**
 * 文件的开头一段。.git/config 会因为记了几百个分支长到几百 KB,origin 一般在最前面:
 * 只读前 64 KB,读不完时丢掉最后那半行,免得把截断的地址当成真的。
 */
async function headOf(path: string, max = 65536): Promise<string> {
  const file = await open(path, 'r')
  try {
    if (!(await file.stat()).isFile()) throw new Error('not_a_file')
    const buf = Buffer.alloc(max + 1), { bytesRead } = await file.read(buf, 0, max + 1, 0)
    if (bytesRead <= max) return buf.subarray(0, bytesRead).toString('utf8')
    const text = buf.subarray(0, max).toString('utf8')
    return text.slice(0, text.lastIndexOf('\n') + 1)
  } finally { await file.close() }
}

/** Resolve .git/commondir, including linked worktrees. No wt-* heuristics or git subprocesses. */
export async function projectIdentity(cwd: string): Promise<ProjectIdentity | null> {
  try {
    if (!isAbsolute(cwd)) return null
    const elsewhere = parseVirtualProject(cwd)
    if (elsewhere) return { key: elsewhere.repo ? `repo:${elsewhere.repo}` : cwd, roots: [cwd], names: elsewhere.repo ? [norm(elsewhere.name)] : [], remote: true, ...(elsewhere.repo ? { repo: elsewhere.repo } : {}) }
    let root = await realpath(cwd)
    for (let depth = 0; depth < 64; depth++) {
      const marker = join(root, '.git')
      let gitDir: string | null = null
      try {
        if ((await stat(marker)).isDirectory()) gitDir = marker
        else {
          const match = (await smallFile(marker)).trim().match(/^gitdir: (.+)$/)
          if (match) gitDir = resolve(root, match[1]!)
        }
      } catch { /* no repository at this level */ }
      if (gitDir) {
        let common = gitDir
        try { common = resolve(gitDir, (await smallFile(join(gitDir, 'commondir'))).trim()) } catch { /* main checkout */ }
        common = await realpath(common)
        const roots = new Set([root])
        const names = new Set<string>()
        let repo: string | null = null
        if (basename(common) === '.git') { roots.add(dirname(common)); names.add(basename(dirname(common))) }
        // Linked worktrees' folder names are arbitrary; only the main repository and remote name identify a project.
        if (gitDir === marker) names.add(basename(root))
        try {
          const cfg = await headOf(join(common, 'config'))
          const url = originUrl(cfg)
          repo = url ? normalizeRemote(url) : null
          const remote = url?.replace(/[?#].*$/, '').replace(/\/+$/, '').split(/[/:\\]/).pop()?.replace(/\.git$/, '')
          if (remote) names.add(remote)
        } catch { /* a repository name can stand alone */ }
        try {
          for (const w of (await readdir(join(common, 'worktrees'))).slice(0, 128)) {
            try { roots.add(await realpath(dirname((await smallFile(join(common, 'worktrees', w, 'gitdir'))).trim()))) } catch { /* removed worktree */ }
          }
        } catch { /* no linked worktrees */ }
        return { key: common, roots: [...roots], names: [...names].map(norm).filter(Boolean), ...(repo ? { repo } : {}) }
      }
      const parent = dirname(root)
      if (parent === root) break
      root = parent
    }
  } catch { /* cwd missing or unreadable */ }
  return null
}

/** Exactly one candidate across BOTH kinds of evidence, otherwise abstain. */
export function resolveProjectTopic(cwd: string, identity: ProjectIdentity | null, topics: readonly MatchTopic[], history: readonly History[]): { topicId: string | null; reason: string } {
  if (!isAbsolute(cwd)) return { topicId: null, reason: 'invalid_cwd' }
  const names = new Set(identity?.names.map(norm) ?? [])
  const named = topics.filter(t => [t.title, ...t.aliases].some(k => names.has(norm(k)))).map(t => t.id)
  const historical = history.filter(h => isAbsolute(h.cwd) && (identity ? identity.roots.some(r => within(h.cwd, r)) : resolve(cwd) === resolve(h.cwd))).map(h => h.topicId)
  const available = new Set(topics.map(t => t.id))
  const ids = [...new Set([...named, ...historical])].filter(id => available.has(id))
  return ids.length === 1
    ? { topicId: ids[0]!, reason: named.includes(ids[0]!) ? (historical.includes(ids[0]!) ? 'name+history' : 'name') : 'history' }
    : { topicId: null, reason: ids.length > 1 ? 'ambiguous' : 'no_match' }
}

const memoryHeader = 'CC 记下的这个项目的近况,可能过时,以仓库为准。\n'
const memoryMax = 1200

const HERE_DAYS = 14, HERE_SHARE = 0.4, HERE_PER_TOPIC = 4

/**
 * 几个话题都沾这个项目时用(entries 已经只剩出处就在这个项目的)。带错不如不带(主人 2026-12-26):
 * 只看最近两周动过的;一个话题要占到其中四成以上才算这个项目的事 —— 什么都干的杂事文件夹没有哪个话题占得到,就什么都不带。
 */
export function pickHere(topics: readonly MatchTopic[], now = Date.now()): MatchTopic[] {
  const recent = topics.map(t => ({ ...t, entries: t.entries.filter(e => now - Date.parse(e.updatedTs) <= HERE_DAYS * 86_400_000) }))
  const total = recent.reduce((n, t) => n + t.entries.length, 0)
  return recent.filter(t => t.entries.length >= Math.max(2, total * HERE_SHARE))
    .sort((a, b) => b.entries.length - a.entries.length)
    .map(t => ({ ...t, entries: pickEntries('', t, HERE_PER_TOPIC, undefined, true) }))
}

export function renderProjectMemory(topic: MatchTopic | readonly MatchTopic[], suffix = ''): string {
  const max = memoryMax - [...memoryHeader].length - 1 - (suffix ? [...suffix].length + 2 : 0)
  const list = (Array.isArray(topic) ? topic as readonly MatchTopic[] : [topic as MatchTopic]).map(t => ({ ...t, summary: '' }))
  const block = list.length === 1 ? renderTopicsBlock('', list, max, { bodies: false, ongoingFirst: true })
    : renderTopicsWithinBudget('', list, max, { bodies: false, ongoingFirst: true }).block
  return memoryHeader + block + (suffix ? '\n\n' + suffix : '')
}

async function withPlacedMemory(
  places: PlaceMapPromptReader & Pick<PlacesReader, 'placeForPath'>,
  request: ProjectMemoryRequest, topics: readonly MatchTopic[], deadline: number,
  allowed: () => boolean, log: (line: string) => void,
): Promise<string | null> {
  const started = performance.now()
  if (started >= deadline) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (!places.placeMapEnabled() || performance.now() >= deadline) return null
    return await Promise.race([
      Promise.resolve().then(async () => {
        const key = places.placeForPath(request.cwd)
        if (!key || performance.now() >= deadline) return null
        const items = await places.placedItems(key)
        if (performance.now() >= deadline || !places.placeMapEnabled() || !allowed()) return null
        const suffix = renderPlacedItems(items)
        if (!suffix) return null
        const hidden = placedPastEntryIds(items)
        const rest = topics.map(t => ({ ...t, entries: t.entries.filter(entry => !hidden.has(entry.id)) })).filter(t => t.entries.length)
        const context = rest.length ? renderProjectMemory(rest, suffix) : memoryHeader + suffix
        const finished = performance.now()
        if (finished >= deadline) return null
        log(`place=${key} count=${items.length} elapsedMs=${Math.round(finished - started)}`)
        return context
      }),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), deadline - performance.now()) }),
    ])
  } catch { return null }
  finally { clearTimeout(timer) }
}

/** Shared evidence resolver. Provenance is anchored to the original matter project,
 * never to a terminal's later cwd. Name collisions between independent common dirs abstain. */
export function makeProjectTopicResolver(db: Db, owner: string, topics: readonly MatchTopic[], identify = projectIdentity, knownPaths: readonly string[] = [], options: { includeDoneHistory?: boolean; allowDelegate?: boolean } = {}) {
  const context={...localTopicContext(owner),allowDelegate:options.allowDelegate}
  // 分两步查:先认哪条记忆出自哪件事,再给每件事查一次去过的文件夹。合成一条查的话,每件事所有轮次的文件夹
  // 会在它的每条记忆上重复一遍 —— 2026-12-29 主脑上一次 14 MB、430 毫秒,查完就超时了,整个后台也跟着停这么久。
  const evidence = db.query<{topicId:string; seedId:string; matterId:string},[string]>(`
    WITH RECURSIVE valid_entry(seedId,id,thread_id) AS (
      SELECT id,id,thread_id FROM topic_entries WHERE status IN ('live','done')
      UNION
      SELECT v.seedId,e.id,v.thread_id FROM topic_entries e JOIN valid_entry v ON e.superseded_by=v.id
        JOIN topic_entries parent ON parent.id=v.id AND e.thread_id=parent.thread_id WHERE e.status='superseded'
      UNION
      SELECT v.seedId,s.source_id,v.thread_id FROM valid_entry v JOIN topic_entry_sources s ON s.entry_id=v.id
    )
    SELECT DISTINCT v.thread_id AS topicId,v.seedId,e.matter_id AS matterId
    FROM topic_entries e JOIN valid_entry v ON v.id=e.id JOIN threads t ON t.id=v.thread_id
    WHERE t.chat_id=? AND t.private=0 ${options.includeDoneHistory ? '' : "AND t.status!='done'"} AND e.source='work' AND e.matter_id IS NOT NULL
  `).all(owner)
  type Folders = {matterId:string; kind:string; projectPath:string|null; cwd:string|null; turnPaths:string; currentCwd:string|null; project:string|null; repo:string|null; root:string|null}
  const foldersOf = new Map<string,Folders[]>()
  for (const f of db.query<Folders,[string,string]>(`
    SELECT DISTINCT m.id AS matterId,m.kind,m.project_path AS projectPath,
      (SELECT json_extract(policy_json,'$.cwd') FROM matter_turns WHERE matter_id=m.id ORDER BY seq LIMIT 1) AS cwd,
      (SELECT json_group_array(DISTINCT json_extract(policy_json,'$.cwd')) FROM matter_turns WHERE matter_id=m.id AND json_type(policy_json,'$.cwd')='text') AS turnPaths,c.cwd AS currentCwd,
      wt.project_path AS project,wt.repo_root AS repo,wt.root
    FROM matters m
    LEFT JOIN matter_bindings b ON b.matter_id=m.id AND b.surface='cli'
    LEFT JOIN cli_sessions c ON c.session_id=b.surface_key
    LEFT JOIN workbench_worktrees wt ON wt.task_id=m.id
    WHERE m.id IN (SELECT value FROM json_each(?1)) AND ((m.kind='task' AND m.owner_chat_id=?2) OR (m.kind='terminal'
        AND (m.owner_chat_id IS NULL OR m.owner_chat_id=?2) AND b.matter_id IS NOT NULL
        AND (c.session_id IS NOT NULL OR EXISTS(SELECT 1 FROM matter_turns mt WHERE mt.matter_id=m.id AND json_type(mt.policy_json,'$.cwd')='text'))))
  `).all(JSON.stringify([...new Set(evidence.map(e=>e.matterId))]),owner)) foldersOf.set(f.matterId,[...foldersOf.get(f.matterId)??[],f])
  const rows = evidence.flatMap(e=>(foldersOf.get(e.matterId)??[]).map(f=>({...f,...e})))
  const identities = new Map<string,Promise<ProjectIdentity|null>>()
  const canonical = new Map<string,Promise<string>>()
  const identityOf = (p:string) => {
    if(!identities.has(p))identities.set(p,boundedProjectIdentity(identify,p))
    return identities.get(p)!
  }
  const pathOf = (p:string) => {
    if(!canonical.has(p))canonical.set(p,(async()=>{let timer:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([realpath(p).catch(()=>p),new Promise<string>(resolve=>{timer=setTimeout(()=>resolve(p),250)})])}finally{clearTimeout(timer)}})())
    return canonical.get(p)!
  }
  const pathsOf = (r:typeof rows[number]) => [...new Set((r.kind==='terminal'?[r.projectPath||r.cwd,r.currentCwd,...JSON.parse(r.turnPaths) as string[]]:[r.projectPath,r.project,r.repo,r.root]).filter((p):p is string=>!!p))]
  const known = [...knownPaths,...db.query<{path:string|null;machine:string|null},[string]>(`
    SELECT project_path AS path,NULL AS machine FROM matters WHERE owner_chat_id=?1 OR (kind='terminal' AND owner_chat_id IS NULL)
    UNION SELECT cwd,machine FROM cli_sessions WHERE COALESCE(origin_agent,'')=''
  `).all(owner).filter(r=>sameTopicMachine(r.machine,context.machine)).map(r=>r.path).filter((p):p is string=>!!p)]
  const names = new Map<string,Set<string>>()
  // 本机的克隆和别的电脑上的同一个仓库互相认;两份本机克隆之间照旧不认。
  const locals = new Map<string,Set<string>>()
  const register = (identity:ProjectIdentity) => {
    for(const name of identity.names){const key=norm(name),keys=names.get(key)??new Set<string>();keys.add(identity.key);names.set(key,keys)}
    if(identity.repo&&!identity.remote){const keys=locals.get(identity.repo)??new Set<string>();keys.add(identity.key);locals.set(identity.repo,keys)}
  }
  const sameProject = (identity:ProjectIdentity):Set<string> => new Set([identity.key,
    ...(identity.repo?(identity.remote?locals.get(identity.repo)??[]:[`repo:${identity.repo}`]):[])])
  type Evidence=History&{seedId:string}
  const byIdentity = new Map<string,Evidence[]>(), exact = new Map<string,Evidence[]>()
  const initialAllowed=allowedTopicEntryIds(db,context,rows.map(r=>r.seedId))
  // 一条记忆的出处都在哪些项目;认不出文件夹的、一件事跨了两个仓库的,记成 null:说不清就不算「只在这里」。
  const placesOf = new Map<string,Set<string|null>>()
  const from = (seed:string,key:string|null) => { const set=placesOf.get(seed)??new Set<string|null>();set.add(key);placesOf.set(seed,set) }
  for(const e of evidence)if(!foldersOf.has(e.matterId))from(e.seedId,null)
  const ready = (async()=>{
    await Promise.all([...new Set([...known,...rows.flatMap(pathsOf)])].map(async path=>{
      const identity=await identityOf(path)
      if(identity)register(identity)
    }))
    await Promise.all(rows.filter(r=>initialAllowed.has(r.seedId)).map(async r=>{
      const paths=pathsOf(r), ids=await Promise.all(paths.map(identityOf))
      // Worktree evidence from different repositories must never bridge them.
      if(new Set(ids.filter(i=>!!i).map(i=>i!.key)).size>1 || (r.kind==='terminal'&&paths.length>1&&ids.some(i=>!i))){from(r.seedId,null);return}
      if(!paths.length)from(r.seedId,null)
      for(let i=0;i<paths.length;i++){
        const h={topicId:r.topicId,seedId:r.seedId,cwd:await pathOf(paths[i]!)},key=ids[i]?.key
        const map=key?byIdentity:exact,bucket=key??h.cwd
        from(r.seedId,bucket)
        const list=map.get(bucket)??[];list.push(h);map.set(bucket,list)
      }
    }))
  })()
  const resolvedInputs=new Map<string,{path:string;identity:ProjectIdentity|null}>()
  const current=(cwd:string)=>{
    const input=resolvedInputs.get(cwd)
    if(!input)return null
    const {path,identity}=input
    const same=identity?sameProject(identity):new Set<string>()
    const safeIdentity=identity?{...identity,names:identity.names.filter(name=>[...names.get(norm(name))??[]].every(key=>same.has(key)))}:null
    // 另一台电脑上的证据没有本机路径可比,认定是同一个仓库以后按这一处算。
    const history=identity?[...same].flatMap(key=>(byIdentity.get(key)??[]).map(h=>key===identity.key?h:{...h,cwd:path})):exact.get(path)??[]
    const allowed=allowedTopicEntryIds(db,context,history.map(h=>h.seedId))
    const fresh=db.query<{id:string;title:string;aliases:string},[string]>(`SELECT id,title,aliases FROM threads WHERE chat_id=? AND private=0 ${options.includeDoneHistory?'':"AND status!='done'"}`).all(owner)
    const metadata=readableTopicMetadata(db,context,fresh.map(t=>({...t,summary:''})))
    const byId=new Map(metadata.map(t=>[t.id,t]))
    const visible=topics.filter(t=>byId.has(t.id)).map(t=>{
      const row=byId.get(t.id)!
      return {...t,title:row.title,aliases:JSON.parse(row.aliases) as string[]}
    })
    return resolveProjectTopic(path,safeIdentity,visible,history.filter(h=>allowed.has(h.seedId)))
  }
  /** 出处全在这个项目里的记忆(话题分不清是哪一个时用)。问过一次 cwd 之后才有。 */
  const onlyHere=(cwd:string):Set<string>=>{
    const input=resolvedInputs.get(cwd)
    if(!input)return new Set()
    const here=input.identity?sameProject(input.identity):new Set([input.path])
    return allowedTopicEntryIds(db,context,[...placesOf].filter(([,keys])=>[...keys].every(key=>key!==null&&here.has(key))).map(([seed])=>seed))
  }
  return Object.assign(async(cwd:string)=>{
    await ready
    const identity=await identityOf(cwd),path=await pathOf(cwd)
    if(identity)register(identity)
    resolvedInputs.set(cwd,{path,identity})
    return current(cwd)!
  },{current,onlyHere})
}

export function makeProjectMemory(d: { db: Db; config(): { enabled: boolean; owner: string | null }; identity?: typeof projectIdentity; timeoutMs?: number; places?: () => (PlaceMapPromptReader & Pick<PlacesReader, 'placeForPath'>) | null; log(line: string): void }) {
  const threads = makeThreadsStore(d.db, { filterSources: true })
  /** budgetMs:开会话的钩子就在这台等着 ⇒ 至多 400 毫秒;替别的电脑查的,那头自己只等一小会儿,晚到的存着下次用 ⇒ 可以更久。 */
  return async (request: ProjectMemoryRequest, budgetMs = 400): Promise<{ context: string; reason: string }> => {
    const timeoutMs = Math.min(d.timeoutMs ?? budgetMs, budgetMs)
    const started = performance.now(), deadline = started + timeoutMs
    const compute = async () => {
      let placement: { topics: readonly MatchTopic[]; allowed: () => boolean } | undefined
      let context = '', reason = 'error', topicId: string | null = null
      try {
        const cfg = d.config()
        if (!cfg.enabled) reason = 'disabled'
        else if (!cfg.owner) reason = 'no_owner'
        else {
          const list = (await threads.list(cfg.owner)).filter(t => !t.private && t.status !== 'done')
          const entries = await threads.entriesByThread(cfg.owner, { live: true })
          const topics = list.map(t => toMatchTopic(t, entries.get(t.id) ?? []))
          const resolver=makeProjectTopicResolver(d.db, cfg.owner, topics, d.identity)
          const mapped = await resolver(request.cwd)
          reason = mapped.reason; topicId = mapped.topicId
          const fresh = topicId ? await threads.get(topicId) : null
          const entriesNow = fresh ? await threads.entries(fresh.id, { live: true }) : []
          const topic = fresh && !fresh.private && fresh.chatId === cfg.owner && d.config().owner === cfg.owner && threads.contextAllowed?.(cfg.owner, [fresh], entriesNow.map(e=>e.id)) !== false ? toMatchTopic(fresh, entriesNow) : null
          if(resolver.current(request.cwd)?.topicId!==topicId){topicId=null;reason='no_match'}
          else if (topic?.entries.length) context = renderProjectMemory(topic)
          else if (topic) reason = 'no_live_entries'
          const owner = cfg.owner
          let shown: readonly MatchTopic[] = topicId && topic ? [topic] : []
          const allowed = () => {
            const current = d.config()
            return current.enabled && current.owner === owner
              && (!shown.length || threads.contextAllowed?.(owner, [...shown], shown.flatMap(t => t.entries.map(e => e.id))) !== false)
          }
          // 几个话题都沾这个项目、挑不出一个:不猜话题,只带出处就在这个项目的那几条。
          if (reason === 'ambiguous') {
            const here = resolver.onlyHere(request.cwd)
            shown = pickHere(topics.map(t => ({ ...t, entries: t.entries.filter(e => here.has(e.id)) })))
            if (shown.length && allowed()) { context = renderProjectMemory(shown); reason = 'here' }
            else shown = []
          }
          placement = { topics: shown, allowed }
        }
      } catch { reason = 'error' }
      return { context, reason, topicId, placement }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        compute(),
        new Promise<Awaited<ReturnType<typeof compute>>>(resolve => {
          timer = setTimeout(() => resolve({ context: '', reason: 'timeout', topicId: null, placement: undefined }), timeoutMs)
        }),
      ])
      clearTimeout(timer)
      const places = result.placement && d.places?.()
      if (places && result.placement) {
        const context = await withPlacedMemory(places, request, result.placement.topics, deadline, result.placement.allowed, d.log)
        if (context) result.context = context
      }
      d.log(`session=${JSON.stringify(request.session_id)} source=${request.source} topic=${result.topicId ?? '-'} chars=${[...result.context].length} reason=${result.reason} ms=${Math.round(performance.now() - started)}`)
      return { context: result.context, reason: result.reason }
    } finally { if (timer !== undefined) clearTimeout(timer) }
  }
}
