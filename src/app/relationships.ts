/**
 * relationships.ts — 「关系」:一条记录 = 一个对方(架构重构 §2.2)。
 *
 * 此前"我认识谁、认识多深、怎么认识的"没有地方存:邻居的记忆在 neighbors.json,
 * 配对过的在 registry,人类朋友的名字在
 * conversations。registry 是**可达性 + 授权**(url / token / may_exec),不是关系。
 *
 * 这一步先做**派生视图**:从三个来源拼出来,不落表。跑一段再决定物化什么。
 * 手(capabilities 含 exec)不在这里 —— 它是设备。
 */

export type RelationshipKind = 'peer' | 'neighbor' | 'human'

export interface Relationship {
  /** 稳定键:peer:<agentId> | neighbor:<id> | human:<chatId> */
  id: string
  kind: RelationshipKind
  /** 怎么称呼:名字 / 邻居「阿柚」/ 小王 */
  label: string
  /** 以前是笔友信道的 id;笔友删了(2026-12-25),恒为 null,字段留着给没升级的桌面。 */
  channel: null
  familiarity: { visits: number; lastAt: string | null; note: string | null }
  /** 怎么认识的(给人读的一句)。 */
  origin: string
  /** 会不会自己去串门(只有邻居家)。 */
  autoVisit: boolean
}

export interface RelationshipInputs {
  /** registry 里的对端(已去掉手)。 */
  peers: ReadonlyArray<{ id: string; name: string; transport: string; paused: boolean }>
  neighbors: ReadonlyArray<{ id: string; name: string }>
  neighborMemory: { lastId: string | null; notes: Record<string, { at: string; note: string; visits?: number }> }
  /** 非主人的 chat:有名字就带上,以及来过几次(guest-visits 计数)。 */
  humans: ReadonlyArray<{ chatId: string; name: string | null; visits: number; lastAt: string | null }>
}

export function buildRelationships(i: RelationshipInputs): Relationship[] {
  const out: Relationship[] = []
  // 1) 配对过的
  for (const p of i.peers) {
    out.push({
      id: `peer:${p.id}`, kind: 'peer', label: p.name, channel: null,
      familiarity: { visits: 0, lastAt: null, note: null },
      origin: p.paused ? '配对(已暂停)' : '配对',
      autoVisit: false,
    })
  }
  // 2) 邻居
  for (const nb of i.neighbors) {
    const m = i.neighborMemory.notes[nb.id]
    out.push({
      id: `neighbor:${nb.id}`, kind: 'neighbor', label: `邻居「${nb.name}」`, channel: null,
      familiarity: { visits: m?.visits ?? (m ? 1 : 0), lastAt: m?.at ?? null, note: m?.note ?? null },
      origin: '公共伙伴(tendhearth)',
      autoVisit: true,
    })
  }
  // 3) 人类朋友
  for (const h of i.humans) {
    out.push({
      id: `human:${h.chatId}`, kind: 'human', label: h.name?.trim() || `「${h.chatId.split('@')[0]?.slice(0, 6)}…」那位`, channel: null,
      familiarity: { visits: h.visits, lastAt: h.lastAt, note: null },
      origin: '来找我聊过',
      autoVisit: false,
    })
  }
  // 最近有往来的在前;从没往来的按 kind 稳定排
  const rank: Record<RelationshipKind, number> = { peer: 0, human: 1, neighbor: 2 }
  return out.sort((a, b) => {
    const la = a.familiarity.lastAt ?? '', lb = b.familiarity.lastAt ?? ''
    if (la !== lb) return lb.localeCompare(la)
    return rank[a.kind] - rank[b.kind] || a.label.localeCompare(b.label)
  })
}
