// 记忆写满以后还记得住新的事(2026-12 真机:没期限的承诺占满 3000 字,近况被挤光,两周里多半整晚作废)。
// 从「整理记忆」走到桌面读到的 memory.md:第一次答超长 ⇒ 退回去合并一次 ⇒ 新近况写进去,旧承诺腾了地方。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MEMORY_CAP_CHARS, docChars, parseMemoryDoc } from '../../features/memory/curated-doc'
import { SANDBOX_OWNER, startRealShapedDaemon } from './real-shaped'

const ids = Array.from({ length: 60 }, (_, i) => (0xc000 + i).toString(16))
const RECENT = '在准备搬家,'.repeat(25)

describe('e2e: 记忆写满', () => {
  it('写满的记忆整理得动:新近况进得来,旧承诺并掉几条,总数不超', async () => {
    const asked: string[] = []
    const d = await startRealShapedDaemon({
      seedFiles: {
        [`memory/${SANDBOX_OWNER}/memory.md`]: '## 承诺\n' + ids.map((id, i) => `- ${`第${i}件旧事`.padEnd(48, '。')} <!-- m:${id} · 2026-10-20 -->`).join('\n') + '\n',
      },
      moderatorScript: { onEval: async prompt => {
        if (!prompt.includes('整理一份长期记忆')) return 'ok'
        asked.push(prompt)
        const remove = asked.length === 1 ? [] : ids.slice(0, 5).map(id => ({ id, reason: '很久没再提' }))
        return JSON.stringify({ add: [{ section: '近况', text: RECENT }], update: [], confirm: [], remove })
      } },
    })
    try {
      const info = JSON.parse(readFileSync(join(d.stateDir, 'internal-api-info.json'), 'utf8')) as { baseUrl: string; tokenFilePath: string }
      const r = await fetch(`${info.baseUrl}/v1/memory/nightly/run`, { method: 'POST', headers: { authorization: `Bearer ${readFileSync(info.tokenFilePath, 'utf8').trim()}`, 'content-type': 'application/json' }, body: '{}' })
      expect((await r.json() as { result: { status: string } }).result).toMatchObject({ status: 'written' })
      expect(asked).toHaveLength(2)
      const doc = parseMemoryDoc(readFileSync(join(d.stateDir, 'memory', d.owner, 'memory.md'), 'utf8'))
      expect(doc.sections['近况'].map(e => e.text)).toContain(RECENT)
      expect(doc.sections['承诺']).toHaveLength(55)
      expect(docChars(doc)).toBeLessThanOrEqual(MEMORY_CAP_CHARS)
    } finally { await d.stop() }
  })
})
