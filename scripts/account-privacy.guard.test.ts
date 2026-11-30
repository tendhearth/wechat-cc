import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { openSqlite } from '../src/lib/runtime/sqlite'

it('中英文隐私页都说明账号服务 D1 的每张表、每一列', () => {
  const migrations = new URL('../apps/account/migrations/', import.meta.url)
  const db = openSqlite(':memory:')
  let columns: string[]
  try {
    for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
      db.exec(readFileSync(new URL(file, migrations), 'utf8'))
    }
    columns = db.query<{ field: string }, []>(`
      SELECT s.name || '.' || c.name AS field
      FROM sqlite_schema AS s, pragma_table_xinfo(s.name) AS c
      WHERE s.type = 'table' AND s.name NOT GLOB 'sqlite_*'
    `).all().map(row => row.field).sort()
  } finally {
    db.close()
  }
  expect(columns.length).toBeGreaterThan(0)

  const privacy = readFileSync(new URL('../apps/app/web/privacy/index.html', import.meta.url), 'utf8')
  for (const lang of ['zh-Hans', 'en']) {
    const entries = [...privacy.matchAll(/<li lang="([^"]+)" data-d1-fields="([^"]+)">([^<]+)<\/li>/g)]
      .filter(([, language]) => language === lang)
    for (const [, , fields, description] of entries) expect(description!.trim(), fields).not.toBe('')
    const disclosed = entries.flatMap(([, , fields]) => fields!.split(/\s+/)).sort()
    expect(disclosed, `${lang} 的账号存储说明须覆盖迁移后的 D1 列`).toEqual(columns)
  }
})
