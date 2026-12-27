import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Db } from '../../lib/db'
import type { RouteTable } from '../../daemon/internal-api/types'
import { readMemoryProfileFile } from '../../lib/memory'
import { getMemoryProfileStatus } from '../../lib/memory-synthesis'
import { readJsonFile } from '../../lib/read-json-file'
import { safeSvg } from '../../lib/svg-sanitize'
import { makeLifeStoresReader } from '../../daemon/life-stores'
import { makeMemoryFactsStore } from '../../adapters/store/memory-facts'
import type { MemoryLlmOps } from './llm-ops'
import { synthesisMemoryFor } from './memory-export'

/** 画像里的三组卡片,按这个顺序给。 */
const GROUPS = ['traits', 'preferences', 'rememberedEvents'] as const

export interface PortraitRoutesDeps {
  stateDir: string
  db: Db
  memoryLlm: () => Pick<MemoryLlmOps, 'generateProfile' | 'generatePortrait'> | null
  resolveAdminChatId?: () => string | null
  log: (tag: string, line: string) => void
  /** 测试用:缺省是这台电脑的 ~/.claude/projects。 */
  projectsRoot?: string
}

const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.trim() !== '') : []
const text = (v: unknown): string => typeof v === 'string' ? v.trim() : ''

/**
 * CC 眼中的主人:小像 + 写下来的几段,和「更新画像」。
 * 不收 chat_id(只有主人这一份):主人另一台电脑转过来时不知道家里的 chat_id。更新在后台跑、立刻回,进度从读的那条看 ——
 * 模型要想一两分钟,隔着中继等会超时。
 */
export function portraitRoutes(d: PortraitRoutesDeps): RouteTable {
  let updating = false
  let failed: 'not_enough' | 'failed' | null = null

  const words = (chatId: string) => {
    let doc: Record<string, unknown>
    try { doc = JSON.parse(readMemoryProfileFile(d.stateDir, chatId, makeMemoryFactsStore(d.db).fence(chatId))) as Record<string, unknown> }
    catch { return null } // 还没写过
    const groups = GROUPS.map(kind => ({
      kind,
      cards: (Array.isArray(doc[kind]) ? doc[kind] as Array<Record<string, unknown> | null> : [])
        .map(c => ({ title: text(c?.title), body: text(c?.body), sources: strings(c?.sources) })).filter(c => c.title && c.body),
    })).filter(g => g.cards.length)
    const insight = text(doc.insight), summary = text(doc.summary)
    return insight || summary || groups.length ? { at: text(doc.generatedAt) || null, stale: doc.needsRefresh === true, insight, summary, tags: strings(doc.tags), groups } : null
  }
  const drawing = (chatId: string) => {
    const dir = join(d.stateDir, 'memory', chatId), path = join(dir, 'portrait.svg')
    if (!existsSync(path)) return { svg: null, drawn_at: null }
    let drawn_at: string | null = null
    try { drawn_at = (readJsonFile(join(dir, 'portrait.json')) as { generated_at?: string }).generated_at ?? null } catch { /* 没有也行 */ }
    return { svg: safeSvg(readFileSync(path, 'utf8')), drawn_at }
  }
  async function update(chatId: string, llm: NonNullable<ReturnType<PortraitRoutesDeps['memoryLlm']>>): Promise<void> {
    const status = await getMemoryProfileStatus({ memory: synthesisMemoryFor(d.db, d.stateDir, chatId), stateDir: d.stateDir, adminChatId: chatId, lifeStores: makeLifeStoresReader(d.db, d.stateDir), projectsRoot: d.projectsRoot })
    if (!status.canGenerate) { failed = 'not_enough'; return }
    const written = await llm.generateProfile(chatId)
    if (!written.written) { failed = 'failed'; d.log('MEMORY_PORTRAIT', 'words not written (unreadable answer or memory changed meanwhile)'); return }
    // 小像是顺手的:画坏了就留着上一张,写的那几段照样算更新了
    const drawn = await llm.generatePortrait(chatId).catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
    if (!drawn.ok) d.log('MEMORY_PORTRAIT', `drawing kept as it was: ${drawn.error}`)
  }

  return {
    'GET /v1/memory/portrait/view': () => {
      const chatId = d.resolveAdminChatId?.() ?? null
      if (!chatId) return { status: 400, body: { error: 'no_admin_chat_id' } }
      return { status: 200, body: { ok: true, ...drawing(chatId), words: words(chatId), updating, failed } }
    },
    'POST /v1/memory/portrait/update': () => {
      const llm = d.memoryLlm(), chatId = d.resolveAdminChatId?.() ?? null
      if (!llm) return { status: 503, body: { error: 'memory_not_wired' } }
      if (!chatId) return { status: 400, body: { error: 'no_admin_chat_id' } }
      if (!updating) {
        updating = true; failed = null
        void update(chatId, llm)
          .catch((e: unknown) => { failed = 'failed'; d.log('MEMORY_PORTRAIT', `update failed: ${e instanceof Error ? e.message : String(e)}`) })
          .finally(() => { updating = false })
      }
      return { status: 200, body: { ok: true } }
    },
  }
}
