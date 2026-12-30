import { placementPriority, renderPlacedItems } from '../../domain/place-map-prompt'
import { allowedTopicEntryIds, localTopicContext, topicMatterAccess } from '../../lib/topic-provenance'
/**
 * reader.ts —— 「地方」读写口(设计稿 docs/superpowers/specs/2026-11-18-cc-two-sides-design.md §3)。
 * 数据和名单同一份(gatherRoster),只是往回看 30 天、再按项目根目录归拢;顺序 / 名字 / 收起读写 places 表。
 */
import type { makeLabsSettings } from '../../adapters/store/labs-settings'
import type { Db } from '../../lib/db'
import { placeMapEntries, placeMapRoster, type MapTopicResolver } from './place-map'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { permissionCwd, PermissionDisplaySchema, permissionToolAction, permissionWaitingTitle, terminalStatusKey, type PlaceOpinionT, type PlaceT, type PlaceWaitingT, type RosterItemT } from '@wechat-cc/protocol'
import { CLI_SESSION_ENDED_RETAIN_MS } from '../../adapters/store/cli-session-store'
import { buildRoster } from '../../domain/roster'
import { buildPlaces } from '../../domain/places'
import { framedTooLargeFor } from '../../domain/matters/phone-scope'
import { gatherRoster, type RosterGathered, type RosterReaderDeps } from './reader'
import type { PlacesStore } from '../../adapters/store/places-store'
import { makePlaceMerges, type PlaceMerges, type PlaceMergeT } from '../../adapters/store/place-merges'
import { makeFolderTopics, TOPIC_ROOT, topicRoot, type FolderTopics } from '../../adapters/store/folder-topics'
import type { FolderlessTopicT } from '../../adapters/store/folderless-topics'
import { existsSync } from 'node:fs'
import { showTopicNotes, taskReport, topicEvidence } from './topic-evidence'
import type { PlacesReader } from '../../ports/places'
import { makePlaceOutlines, type PlaceOutlineDeps } from './place-outline'
import { readOutlineInput } from './place-outline-input'
import type { SessionRecaps } from './session-recap'
import { claudeProjectSlug, localRootOf, makeProjectRoot, makeRepoOf, SCRATCH_PREFIX } from './project-root'
import { attachQuestions, answerPlaceQuestion, type PlaceAsksDeps } from './place-questions-view'

export const PLACES_WINDOW_MS = 30 * 24 * 3_600_000

export interface PlacesReaderDeps {
  roster: RosterReaderDeps
  mapWorkbench?: RosterReaderDeps['workbench']
  firstTerminalMessage?: (matterId: string, sessionId: string, agent: string) => string | undefined
  store: PlacesStore
  labs?: ReturnType<typeof makeLabsSettings>
  outlines?: PlaceOutlineDeps
  recaps?: SessionRecaps
  noteDesktopSeen?: (id: string) => void
  mapTopics?: { db: Db; owner: () => string | null; makeResolver: MapTopicResolver }
  opinion?: (requestId: string) => PlaceOpinionT | undefined
  terminalRequestId?: (sessionId: string, ask: string | null) => string | null
  root?: (path: string | null | undefined) => string | null
  repoOf?: (root: string) => string | null
  /** 旧大脑留下的「地方」并进手送来的那一行(v132);每次读之前先合能确定的。 */
  merges?: Pick<PlaceMerges, 'adoptLegacy' | 'adoptUnlabeled' | 'active' | 'unlabeledTarget'>
  localExists?: (path: string) => boolean
  onMerged?: (merged: PlaceMergeT[]) => void
  /** 文件夹挂在哪个话题上(v133);有就按话题归行。 */
  folderTopics?: Pick<FolderTopics, 'list'>
  /** 3c:拿不准的归属挂到行上问一下、「原来叫」灰字;回答也走这里。 */
  asks?: PlaceAsksDeps
  /** 没有文件夹、最近 30 天有动静的公开话题(设计稿 2026-12-20 §5 末条):也成一行,点开是话题详情。 */
  folderless?: () => FolderlessTopicT[]
}


export const placeKey = (root: string) => `p:${createHash('sha256').update(root).digest('hex').slice(0, 16)}`

function waitingOperation(waiting: PlaceWaitingT, { permissions, sessions }: Pick<RosterGathered, 'permissions' | 'sessions'>) {
  const permission = waiting.kind === 'permission' && waiting.matterId
    ? permissions.get(waiting.matterId)?.find(p => p.id === waiting.requestId) : undefined
  const terminal = waiting.kind === 'terminal' && waiting.sessionId ? sessions.get(waiting.sessionId)?.pending : undefined
  const operation = permission ?? terminal
  if (!operation) return
  const display = PermissionDisplaySchema.safeParse(operation.display).data
  const cwd = permissionCwd(operation.cwd)
  const hasScriptPreview = !!permission?.scripts?.length
  return {
    tool: operation.tool,
    ...(display ? { display } : {}),
    ...(cwd ? { cwd } : {}),
    ...(terminal?.truncated !== undefined ? { truncated: terminal.truncated } : {}),
    ...(permission?.showSnapshotNotice !== undefined ? { showSnapshotNotice: permission.showSnapshotNotice } : {}),
    ...(permission && (permission.showSnapshotNotice || hasScriptPreview) ? { hasScriptPreview } : {}),
  }
}

export function makePlacesReader(deps: PlacesReaderDeps) {
  const placeMapEnabled = () => deps.labs?.placeMapEnabled() ?? false
  const root = deps.root ?? makeProjectRoot()
  const repoOf = deps.repoOf ?? makeRepoOf()
  const titles = new Map<string, string>()
  function sessionTitle(matterId: string, sessionId: string, agent: string) {
    const key = JSON.stringify([matterId, sessionId, agent])
    const cached = titles.get(key)
    if (cached) return cached
    const text = deps.firstTerminalMessage?.(matterId, sessionId, agent)?.trim().replace(/\s+/gu, ' ')
    if (!text) return undefined
    const title = Array.from(text).slice(0, 60).join('')
    titles.set(key, title)
    if (titles.size > 500) {
      const oldest = titles.keys().next()
      if (!oldest.done) titles.delete(oldest.value)
    }
    return title
  }

  function collect(scope: 'operator' | 'device', roster = deps.roster, onHead?: (key: string, item: RosterItemT) => void, includeEnded = false, includeSessions = includeEnded) {
    const now = roster.now?.() ?? Date.now()
    const g = gatherRoster(roster, scope, now, PLACES_WINDOW_MS, includeEnded)
    const terminals = includeEnded ? g.input.terminals.filter(t => t.status !== 'ended'
      || t.last_event_at >= now - CLI_SESSION_ENDED_RETAIN_MS) : g.input.terminals
    const items = buildRoster({ ...g.input, terminals, seen: roster.seen, now, backWindowMs: PLACES_WINDOW_MS, includeEnded })
    // 终端登记把长时间无事件折算为 idle；没有真实的停止事件，不能声称收到了回报。
    for (const item of items) {
      if (item.terminal && item.status === 'replied' && g.sessions.get(item.terminal.sessionId)?.stale) item.quiet = true
    }
    const pathOf = (item: RosterItemT): string | null => {
      if (item.kind === 'terminal') return g.sessions.get(item.id)?.project ?? null
      const m = g.matters.get(item.id)
      if (m?.projectPath) return m.projectPath
      return item.terminal ? g.sessions.get(item.terminal.sessionId)?.project ?? null : null
    }
    // 合并过的根换成合并后的根:合并以后新来的会话也落在同一行
    const aliases = deps.merges?.active() ?? new Map<string, string>()
    // 没存过的 /-/ 根(会话都结束了的那种)也归到同一台、同名、唯一的那一行
    const unlabeled = new Map<string, string | null>()
    const viaUnlabeled = (r: string) => {
      if (!r.includes('/-/') || !deps.merges) return null
      if (!unlabeled.has(r)) unlabeled.set(r, deps.merges.unlabeledTarget(r))
      const t = unlabeled.get(r)
      return t ? aliases.get(t) ?? t : null
    }
    const aliased = (r: string | null) => r ? aliases.get(r) ?? viaUnlabeled(r) ?? r : r
    // 挂在非私人话题上的文件夹 ⇒ 归到话题那一行(/.cc-topics/<话题>),名字用话题名(设计稿 2026-12-20 §5)
    const links = new Map((deps.folderTopics?.list() ?? []).filter(l => !l.private).map(l => [l.root, l]))
    const titles = new Map([...links.values()].map(l => [topicRoot(l.topicId), l.title]))
    const toTopic = (r: string | null) => { const l = r ? links.get(r) : undefined; return l ? topicRoot(l.topicId) : r }
    // 先认出真实的项目根(临时目录对回项目、本机克隆对回仓库),最后再换成合并后的根、话题行
    const settle = (r: string | null) => toTopic(aliased(r))
    // 存着的话题行,话题已经没有公开挂账(设成私人、撤销了)⇒ 不上正面,不露缓存的话题名
    const folderless = new Map((deps.folderless?.() ?? []).filter(t => !titles.has(topicRoot(t.id))).map(t => [topicRoot(t.id), t]))
    for (const [r, t] of folderless) titles.set(r, t.title)
    const all = deps.store.list()
    const stored = all.filter(row => !row.root.startsWith(TOPIC_ROOT) || titles.has(row.root))
    // 没存过的话题行排在最后(和新文件夹一样),之后主人能挪、能收起
    const storedRoots = new Set(stored.map(r => r.root))
    // 位置按全部存着的行算:暂时不露的旧话题行也占着位置,回来时不和新行撞
    let last = all.reduce((max, r) => Math.max(max, r.position + 1), 0)
    const topicRows = [...folderless.values()].filter(t => !storedRoots.has(topicRoot(t.id)))
      .map(t => ({ key: placeKey(topicRoot(t.id)), root: topicRoot(t.id), name: t.title, position: last++, hidden: false }))
    const saved = [...stored, ...topicRows]
    const raw = new Map(items.map(item => [item.key, root(pathOf(item))]))
    const sessionOf = (item: RosterItemT) => item.terminal && g.sessions.get(item.terminal.sessionId)
    // Claude Code 临时目录的名字编码了原项目,只对回已经认出的项目根。
    const resolver = (rows: RosterItemT[]) => {
      const bySlug = new Map<string, string>()
      // 并走的 / 挂进话题的原文件夹也算候选:它们已经不在存着的行里了
      const roots = new Set([...saved.map(x => x.root), ...aliases.keys(), ...links.keys(), ...rows.map(item => raw.get(item.key))].filter((r): r is string => !!r && !r.startsWith(TOPIC_ROOT)))
      for (const r of roots) if (!r.startsWith(SCRATCH_PREFIX)) bySlug.set(claudeProjectSlug(r), r)
      return (r: string | null | undefined) => r?.startsWith(SCRATCH_PREFIX)
        ? bySlug.get(r.slice(SCRATCH_PREFIX.length)) ?? null : r ? localRootOf(r, roots, repoOf) : null
    }
    const resolved = resolver(items)
    const placeInput = {
      items, onHead, saved,
      taskOf: (id: string) => g.input.tasks.get(id) ?? null,
      rootOf: (item: RosterItemT) => settle(resolved(raw.get(item.key))),
      originOf: (id: string) => g.matters.get(id)?.originMessageId ?? null,
      keyOf: placeKey,
      nameOf: (r: string) => titles.get(r) ?? (basename(r) || r),
    }
    // Shared settings keep the original discovery order and roots, including on a phone's first read.
    const sharedItems = includeEnded ? items.filter(item => sessionOf(item)?.status !== 'ended') : items
    const hasHistory = sharedItems.length !== items.length
    const sharedRoot = hasHistory ? resolver(sharedItems) : resolved
    const shared = hasHistory ? buildPlaces({ ...placeInput, items: sharedItems,
      rootOf: item => settle(sharedRoot(raw.get(item.key))), onHead: undefined }).added : []
    const result = buildPlaces({ ...placeInput, saved: [...saved, ...shared], fillOpenPositions: hasHistory })
    // 存着的话题行名字可能还是并进来时的文件夹名;话题改名以后也跟着变
    const titleByKey = new Map([...titles].map(([r, title]) => [placeKey(r), title]))
    for (const place of result.places) { const title = titleByKey.get(place.key); if (title) place.name = title }
    // 没有文件夹的话题行:一句用最近一条记忆,时间用最近动静,筛说话用挂着的对话;点开走话题详情
    const folderlessByKey = new Map([...folderless].map(([r, t]) => [placeKey(r), t]))
    for (const place of result.places) {
      const t = folderlessByKey.get(place.key)
      if (!t) continue
      place.opensTopic = t.id
      if (!deps.mapTopics && place.line == null && t.line) place.line = t.line
      place.updatedAt = Math.max(place.updatedAt ?? 0, t.activeAt)
      if (!place.matterIds.length) place.matterIds = t.matterIds
    }
    const owner = deps.mapTopics?.owner()
    if (owner && deps.mapTopics && titles.size) {
      const ids = new Map([...titles.keys()].map(r => [placeKey(r), r.slice(TOPIC_ROOT.length)]))
      const notes = new Map<string, PlaceT>()
      for (const place of result.places) {
        const id = ids.get(place.key)
        if (id && !place.progress) notes.set(id, place)
      }
      showTopicNotes(deps.mapTopics.db, owner, notes)
    }
    if (includeSessions) {
      type Tab = NonNullable<PlaceT['sessions']>[number] & { createdAt: number }
      const sessionsByPlace = new Map<string, Tab[]>()
      for (const item of items) {
        const r = settle(resolved(raw.get(item.key)))
        if (!r) continue
        const key = placeKey(r)
        const s = sessionOf(item)
        if (!s || s.last_event_at < now - PLACES_WINDOW_MS) continue
        const status = terminalStatusKey(s.status) as NonNullable<PlaceT['sessions']>[number]['status']
        const list = sessionsByPlace.get(key) ?? []
        list.push({ sessionId: s.session_id, ...(item.kind === 'matter' ? { matterId: item.id } : {}),
          agent: s.source, status, updatedAt: s.last_event_at, endedAt: s.status === 'ended' ? s.last_event_at : null, createdAt: s.created_at })
        sessionsByPlace.set(key, list)
      }
      const order = { waiting: 0, working: 1, replied: 2, done: 3 }
      const byId = (a: Tab, b: Tab) => a.sessionId.localeCompare(b.sessionId)
      for (const place of result.places) {
        // Which thirty: the ones that need the owner or are moving first, then by recent activity.
        const kept = (sessionsByPlace.get(place.key) ?? [])
          .sort((a, b) => order[a.status] - order[b.status] || b.updatedAt - a.updatedAt || byId(a, b))
          .slice(0, 30)
        // Where each sits: tabs keep their place while a session works and rests, so live ones go
        // newest session first; only one waiting for the owner comes to the front. Ended ones follow.
        const rank = (tab: Tab) => tab.status === 'waiting' ? 0 : tab.endedAt == null ? 1 : 2
        place.sessions = kept
          .sort((a, b) => rank(a) - rank(b)
            || (rank(a) === 1 ? b.createdAt - a.createdAt : b.updatedAt - a.updatedAt) || byId(a, b))
          .map(({ createdAt: _createdAt, ...session }) => {
            const title = session.matterId && sessionTitle(session.matterId, session.sessionId, session.agent)
            return title ? { ...session, title } : session
          })
      }
    }
    return { ...result, added: [...topicRows, ...(hasHistory ? shared : result.added)], records: [...saved, ...shared, ...result.added], saved, now, items,
      waitingSources: g, rootOf: (path: string | null) => settle(resolved(root(path))) }
  }

  const collectMapPlaces = (includeEnded = false) =>
    collect('operator', { ...deps.roster, workbench: deps.mapWorkbench }, undefined, includeEnded, false)
  async function mapProjection(key: string) {
    const { places, records, items, rootOf } = collectMapPlaces(true)
    const place = places.find(place => place.key === key)
    const record = records.find(record => record.key === key)
    if (!place || !record) return null
    const owner = deps.mapTopics?.owner()
    const entries = owner && deps.mapTopics
      ? await placeMapEntries(deps.mapTopics.db, owner, record.root, records.map(record => record.root), rootOf, deps.mapTopics.makeResolver)
      : { items: [], truncated: false }
    if (owner !== deps.mapTopics?.owner()) return null
    const data = { place: { key, name: place.name }, items: [...entries.items, ...placeMapRoster(place, items)], truncated: entries.truncated }
    const pins = deps.store.mapPins(key, data.items.map(item => item.id))
    for (const item of data.items) {
      const pin = pins.get(item.id)
      if (pin && !item.id.startsWith('a:')) item.pin = pin
    }
    return { data, pins, owner, location: { root: record.root, rootOf } }
  }

  type Projection = NonNullable<Awaited<ReturnType<typeof mapProjection>>>
  function placedIn({ data, pins }: Projection) {
    const byId = new Map(data.items.map(item => [item.id, item]))
    return [...pins.keys()].flatMap(id => {
      const item = byId.get(id)
      return item?.pin ? [{ id, kind: item.kind, branch: item.pin, line: item.line }] : []
    }).sort((a, b) => placementPriority(a.branch) - placementPriority(b.branch))
  }

  function outlineSnapshot(projection: Projection) {
    const { data, owner, location } = projection
    if (!owner || !deps.mapTopics || deps.mapTopics.owner() !== owner) return null
    const { db } = deps.mapTopics
    const matterIds = new Map(data.items.map(item => [item.id, item.from.matterId]))
    const pinned = placedIn(projection)
    const allowed = topicMatterAccess(db, localTopicContext(owner), pinned.flatMap(item => matterIds.get(item.id) ?? [])).entryAllowed
    const visible = pinned.filter(item => {
      const matterId = matterIds.get(item.id)
      return item.id.startsWith('e:') || (matterId && allowed.has(matterId))
    }).slice(0, 8)
    const placed = renderPlacedItems(visible)
    const placements = placed ? visible.slice(0, placed.split('\n').length - 1) : []
    const pinnedEntries = placements.flatMap(item => item.id.startsWith('e:') ? [item.id.slice(2)] : [])
    const pinnedMatters = placements.flatMap(item => {
      const matterId = matterIds.get(item.id)
      return !item.id.startsWith('e:') && matterId ? [{ id: item.id, matterId }] : []
    })
    return { owner, location, items: data.items, pinnedEntries, pinnedMatters,
      input: readOutlineInput(db, owner, data.items, placed, deps.roster.executorName ?? (id => id), location) }
  }

  const outlines = deps.outlines && deps.mapTopics ? makePlaceOutlines({
    ...deps.outlines, db: deps.mapTopics.db, owner: deps.mapTopics.owner,
    now: deps.roster.now ?? Date.now, enabled: placeMapEnabled,
    async load(key) {
      const projection = await mapProjection(key)
      return projection && outlineSnapshot(projection)
    },
  }) : undefined

  async function map(key: string, includeOutline = false): ReturnType<PlacesReader['map']> {
    const projection = await mapProjection(key)
    if (!projection) return null
    const { data } = projection
    const revision = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16)
    const response = { ok: true as const, ...data, revision }
    if (!includeOutline || !placeMapEnabled()) return response
    return { ...response, outline: outlines?.read(key, outlineSnapshot(projection)) ?? { state: 'none', canRun: false } }
  }

  return {
    forConversation(name) {
      // 探针只读。沿用配对设备可见范围，不触发发现、合并、补小结或已读。
      const { places, records, waitingSources } = collect('device')
      const owner = deps.mapTopics?.owner()
      return places.filter(p => p.name.trim().toLowerCase() === name.trim().toLowerCase()).flatMap(place => {
        const r = records.find(row => row.key === place.key)?.root
        const id = r?.startsWith(TOPIC_ROOT) ? r.slice(TOPIC_ROOT.length) : null
        const evidence = id && owner && deps.mapTopics ? topicEvidence(deps.mapTopics.db, owner, id) : null
        if (id && evidence?.title !== place.name) return []
        const target = place.progress?.target
        const s = target?.kind === 'terminal' ? waitingSources.sessions.get(target.id) : undefined
        const terminal = s ? { code: s.code, canResume: s.status === 'idle' && !s.stale && !s.origin_agent && s.source !== 'agy' } : undefined
        const report = target?.kind === 'matter' && owner && deps.mapTopics && ['checked', 'reported', 'checkFailed'].includes(place.progress!.state)
          ? taskReport(deps.mapTopics.db, owner, target.id) : undefined
        return [{ place, terminal, report, decision: evidence?.decision, commitment: evidence?.commitment }]
      })
    },
    recapEnabled: () => deps.recaps?.enabled() ?? false,
    setRecapEnabled: deps.recaps?.setEnabled,
    openRecap: (id: string) => deps.recaps?.open(id) ?? { writing: false },
    recap: (id: string) => deps.recaps?.enabled() ? deps.recaps.read(id) : undefined,
    read(scope, frameBudget?: number) {
      if (deps.merges) {
        const at = deps.roster.now?.() ?? Date.now()
        const merged = [...deps.merges.adoptLegacy({ localExists: deps.localExists ?? existsSync, now: at }), ...deps.merges.adoptUnlabeled(at)]
        if (merged.length) deps.onMerged?.(merged)
      }
      const heads = new Map<string, string>()
      const recaps = scope === 'operator' && deps.recaps?.enabled() ? deps.recaps : undefined
      const { places, hidden, added, now, waitingSources } = collect(scope, deps.roster, recaps && ((key, item) => {
        if (item.terminal) heads.set(key, item.terminal.sessionId)
      }), scope === 'operator')
      if (added.length) deps.store.add(added, now)
      const withOperations = []
      for (const place of places) {
        const id = heads.get(place.key)
        const recap = id && recaps?.read(id)
        if (recap) place.recap = { ...recap, sessionId: id }
        const waiting = place.waiting
        if (waiting?.requestId) Object.assign(waiting, deps.opinion?.(waiting.requestId))
        if (!waiting) continue
        const pending = waiting.kind === 'terminal' && waiting.sessionId ? waitingSources.sessions.get(waiting.sessionId)?.pending : undefined
        const terminalRequestId = scope === 'operator' && pending && waiting.sessionId
          ? deps.terminalRequestId?.(waiting.sessionId, pending.ask ?? null) : null
        if (terminalRequestId) waiting.requestId = terminalRequestId
        if (typeof pending?.tool === 'string' && permissionToolAction(pending.tool, 'zh-Hans')) {
          place.line = waiting.summary = permissionWaitingTitle(PermissionDisplaySchema.safeParse(pending.display).data, pending.tool, pending.summary, 'zh-Hans')
        }
        const operation = waitingOperation(waiting, waitingSources)
        if (operation) {
          withOperations.push({ place, waiting })
          place.waiting = { ...waiting, ...operation }
        }
      }
      if (deps.asks) attachQuestions(places, deps.asks, placeKey)
      const data = { places, hidden, ...(placeMapEnabled() ? { labs: { placeMap: true as const } } : {}) }
      // Count the ETag's fixed-length body field and the phone tunnel's escaping.
      if (frameBudget !== undefined) {
        const fits = () => !framedTooLargeFor(JSON.stringify({ ...data, version: '0'.repeat(16) }), frameBudget)
        // 先让出次要动态的空间，尽量留下原请求全文。不能让手机改投第一件。
        const extra = places.filter(p => p.progress?.other)
        if ((extra.length || withOperations.length) && !fits()) {
          for (const p of extra) delete p.progress!.other
          if (!extra.length || (withOperations.length && !fits())) {
            for (const { place, waiting } of withOperations) place.waiting = waiting
          }
        }
      }
      const version = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16)
      return { ...data, version }
    },
    answer(id, answer) {
      if (!deps.asks) return false
      const folderTopics = makeFolderTopics(deps.asks.db)
      return answerPlaceQuestion({ ...deps.asks, folderTopics, merges: makePlaceMerges(deps.asks.db, placeKey) }, id, answer)
    },
    placeMapEnabled,
    setPlaceMap(enabled) {
      if (!deps.labs) return false
      deps.labs.setPlaceMap(enabled)
      if (!enabled) outlines?.invalidate()
      return true
    },
    placeForPath(path) {
      const { rootOf, places } = collectMapPlaces()
      const root = rootOf(path)
      const key = root && placeKey(root)
      return key && places.some(place => place.key === key) ? key : null
    },
    placeForEntries(owner, entryIds) {
      if (!deps.mapTopics || deps.mapTopics.owner() !== owner || entryIds.length === 0) return null
      const { db } = deps.mapTopics
      const rows = db.query<{ id: string; path: string | null; private: number }, [string, string]>(`
        SELECT e.id, m.project_path AS path, t.private
        FROM topic_entries e JOIN threads t ON t.id=e.thread_id
        LEFT JOIN matters m ON m.id=e.matter_id
        WHERE e.id IN (SELECT value FROM json_each(?)) AND t.chat_id=?
          AND e.status='live' AND e.matter_id IS NOT NULL
      `).all(JSON.stringify(entryIds), owner)
      if (!rows.length) return null
      const allowed = allowedTopicEntryIds(db, localTopicContext(owner), rows.map(row => row.id))
      if (rows.some(row => row.private || !allowed.has(row.id))) return null
      const { rootOf, places } = collectMapPlaces()
      const roots = new Set(rows.map(row => rootOf(row.path)))
      if (roots.size !== 1) return null
      const [root] = roots
      const key = root && placeKey(root)
      return key && places.some(place => place.key === key) ? key : null
    },
    async placedItems(key) {
      const projection = await mapProjection(key)
      return projection ? placedIn(projection) : []
    },
    map,
    startOutline: key => outlines?.start(key) ?? Promise.resolve('unavailable' as const),
    async pin({ key, itemId, branch }) {
      if (!placeMapEnabled()) return 'lab_off'
      const current = await map(key)
      if (!placeMapEnabled()) return 'lab_off'
      if (!current) return 'place_not_found'
      if (!current.items.some(item => item.id === itemId)) return 'place_map_item_not_found'
      if (itemId.startsWith('a:')) return 'place_map_item_fixed'
      deps.store.setMapPin(key, itemId, branch)
      return null
    },
    planPlaces() {
      // Planning reads saved roots using the operator view without persisting newly discovered places.
      const { places, saved } = collect('operator')
      const visible = new Set(places.map(place => place.key))
      return saved.filter(place => visible.has(place.key))
    },
    move(key, to) {
      const { places, records, now } = collect('operator', deps.roster, undefined, true, false)
      return deps.store.move(key, to, {
        rows: records.sort((a, b) => a.position - b.position || a.key.localeCompare(b.key)),
        visible: new Set(places.map(place => place.key)),
        now,
      })
    },
    hide(key, hidden) {
      if (deps.store.setHidden(key, hidden)) return true
      if (!hidden) return false
      const { records, now } = collect('operator', deps.roster, undefined, true, false)
      const record = records.find(record => record.key === key)
      if (!record) return false
      deps.store.add([{ ...record, hidden }], now)
      return deps.store.setHidden(key, hidden)
    },
    seen(key, desktop = false) {
      if (!deps.store.markSeen(key, deps.roster.now?.() ?? Date.now())) {
        // 历史地方可以临时出现在桌面，打开它不创建共享设置。
        if (!desktop) return false
        const { places, added } = collect('operator', deps.roster, undefined, true, false)
        return places.some(place => place.key === key) && !added.some(place => place.key === key)
      }
      if (desktop && deps.recaps?.enabled() && deps.noteDesktopSeen) {
        const place = collect('operator').places.find(place => place.key === key)
        for (const id of place?.matterIds ?? []) deps.noteDesktopSeen(id)
      }
      return true
    },
  } satisfies PlacesReader & { planPlaces(): ReturnType<PlacesStore['list']> }
}
