import { expect, it } from 'vitest'
import { openSqlite } from './runtime/sqlite'
import { createHash } from 'node:crypto'
import { migrations } from './db'

// Why this test exists — issue #79.
//
// PRAGMA user_version is just a count. It records how many migrations ran,
// never which ones, so position IS the contract: v21 means whatever the array's
// 21st entry was when that database last upgraded. db.ts says so at the top
// ("NEVER reorder; NEVER edit a published migration in place"), but nothing
// enforced it.
//
// The customer-review branch (45a52114) was cut from a tree ending at v18 and
// numbered its three migrations v19/v20/v21, unaware mainline had already
// published v19-v25. Merging renumbered them to v26-v28 — a reorder from the
// perspective of any database that had run the branch build, which then read
// its own "21" against the new meaning and crashed on boot with
// `no such table: social_relay`. Nobody noticed until a user upgraded.
//
// This guard pins the schema each released version produces. A branch cut from
// a stale base, an insertion, a swap, or an in-place edit of a published
// migration all change one of these fingerprints and fail here — in CI, on the
// branch, instead of on a user's machine after release.
//
// It fingerprints the RESULTING SCHEMA rather than the function source on
// purpose: rewording a comment inside a migration is harmless and must not
// trip the guard (v1-v21 genuinely differ that way between desktop-v1.3.2 and
// today), while any change to what a migration builds is exactly what we want
// to catch.

/**
 * Canonical text of the schema produced by applying migrations 1..n.
 *
 * `PRAGMA foreign_keys = ON` is load-bearing, not decoration: it is what
 * `openDb` sets before running migrations, and SQLite only rewrites foreign
 * keys in OTHER tables during `ALTER TABLE ... RENAME TO` when it is on. v27
 * rebuilds the customer-review tables through exactly such a rename, so a bare
 * in-memory database ends up with customer_review_evidence still pointing at
 * customer_review_items_v27 — a table that no longer exists — which is not the
 * schema production builds. Getting this wrong is what made the first version
 * of this test disagree between macOS and CI, and it looked like a
 * platform-specific SQLite difference right up until the pragma was tested
 * directly.
 *
 * Quote stripping and whitespace collapsing then cover the rest: re-indenting
 * a CREATE TABLE must not be a false alarm, while columns, types, CHECK
 * constraints and indexes stay fully compared.
 */
function readSchema(db: ReturnType<typeof openSqlite>): string {
  const rows = db
    .query<{ type: string; name: string; sql: string | null }, []>(
      "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .all()
  return rows
    .map(r => `${r.type} ${r.name} ${(r.sql ?? '').replace(/["`\[\]]/g, '').replace(/\s+/g, ' ').trim()}`)
    .join('\n')
}

/**
 * Canonical schema after migrations 1..n for every n in `versions`, from ONE database migrated in
 * order and read after each step — the same sequence of migrations reaches the same state, so this is
 * identical to a fresh build per version. (It used to rebuild from scratch per version: O(n²)
 * migration runs, ~20s under a loaded test run.)
 */
function canonicalSchemas(versions: readonly number[]): Map<number, string> {
  const want = new Set(versions)
  const out = new Map<number, string>()
  const db = openSqlite(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON;')
    const max = Math.max(0, ...versions)
    for (let i = 0; i < max && i < migrations.length; i++) {
      migrations[i]!(db)
      if (want.has(i + 1)) out.set(i + 1, readSchema(db))
    }
  } finally {
    db.close()
  }
  return out
}

function fingerprintOf(schema: string): string {
  return createHash('sha256').update(schema).digest('hex').slice(0, 16)
}

// Locked at v1.3.8 (2026-08-13). To add a migration: append it to the array,
// append its fingerprint here, and change nothing above. If an existing line
// has to change, you are editing published history — stop, and append instead.
const RELEASED: Record<number, string> = {
  18: '6a64b74e2bfb1af9',
  19: 'a315df0189d11928',
  20: '5c628ee5656bad9a',
  21: '77a63fa40373b821',
  25: '9a92ded4cc2a112e',
  28: '686280c60efec07d',
  29: '1080cd923b01b817',
  30: '284ffada29666219',
  31: 'e433b02f7526ba58',
  32: '0c358fd49736756c',
  33: '97a41f7d8f5fd8f1',
  34: 'e4fe34c660f41349',
  35: '41022320b76d9c7d',
  36: '62ef6e7e39d23ebb',
  37: 'b900cbc3159e348d',
  38: '2ca8d77d56411c44',
  39: '6e87a230b13bc476',
  40: 'a9d29d209910cb4f',
  41: 'a9d29d209910cb4f',
  42: 'a9d29d209910cb4f',
  43: '240da1d380c83011',
  44: '7e027e727340a9f2',
  45: '22b05abd5990c130',
  46: '4b3d714cc9e7b966',
  47: '5964dab0f6b97db5',
  48: 'd574b3b302b16f53',
  49: '65095bf11cd18511',
  50: 'd3b0678876de16b4',
  51: '101cb6eb7a66af01',
  52: '1b0b0b3b469c9220',
  53: 'fc49130789047130',
  54: '77ef8307a0f3ecf4',
  55: '6b9abf19891421bb',
  56: '5c4924e14c3be87e',
  57: 'f0aadccd2dc525e0',
  58: '6c6a79e410ef7c78',
  // v59 只修存量库(给 v49 漏掉的列补 ALTER),新建库的 schema 与 v58 完全相同,
  // 所以指纹也相同 —— 这类修复本守卫结构上抓不到,靠 db.test.ts 的升级路径用例。
  59: '6c6a79e410ef7c78',
  60: '21ffa1ddd4707c6c',
  61: '52b5edeba1bb4c6b',
  62: 'dfc0a68e1b28ef98',
  63: '93b9c07f25fa3815',
  64: '41f3e614972c30f6',
  65: 'caa677c0357d76f0',
  66: 'f1b680023750791d',
  67: 'b67c76e9b7514fcc',
  68: '4806f4884fe49c02',
  69: '2df729ce442f770e',
  70: '3329ab120ae8a91c',
  71: '6ba4bd68bf0ce55e',
  72: 'c2acd5a3810d64e7',
  73: 'd71002a57d02f233',
  74: 'f61d454633d4e164',
  75: '94dee3863bb506c6',
  76: '0b7403e4eb4dbfd6',
  77: '0bf7c50e1c8dad57',
  78: '2d86857b9a9ac3c2',
  79: 'df7149fc24259717',
  80: '86441c469e4c6827',
  81: '4d35fae70f4f4c4b',
  82: '28da76760c35d5ab',
  83: 'eafbe473a9e8dc45',
  84: '5b6efb40df156dc4',
  85: 'df745cba908668da',
  86: 'ce8b0160128079b6',
  87: '7d04e93ecc19fd9a',
  88: '9668152e0da31b2a',
  89: '9c8f409a11d85d08',
  90: '2ed01c1c0955ecbf',
  91: '6f2c5ef764ec6f28',
  92: 'd9754979738ea525',
  93: '713e7ae80ccaa223',
  94: '713e7ae80ccaa223',
  95: 'c31ea21b400f15be',
  96: '050c493ab6112241',
  97: '050c493ab6112241',
  98: '130f85d3d16030f5',
  99: '965278cfe26350c3',
  100: 'b9a42cc7b57b3cb6',
  101: '51c4fb79b59f8f3a',
  102: '4be04f5c61472381',
  103: '39c35bf70577803f',
  104: 'b5a52b6743d74027',
  105: '2884f9be0fb06b27',
  106: '5bb9c7f6b6543ea4',
  107: '97871f1e4e38fd88',
  108: '30177ee93f5ecba5',
  109: 'a089fb3a6b5892f5',
  110: '77e3dd2305c7f8f4',
  111: 'eb256807fb612cfd',
  112: '214c299e8e3c3d36',
  113: '85438c0eb8d783f2',
  114: '9564e18845c5a8f3',
  115: '19a9a38adeb6307c',
  116: '2526682fb5f3fd63',
  117: 'cd772d01d0ffa04c',
  118: '1a1987665f1879e0',
  119: '361278431ab71495',
  120: '700743f30f269ce7',
  121: 'de4336057a02f53d',
  122: 'f082d0a32b3b7f06',
  123: 'a0df9fdbb03c2126',
  124: '890d271ed80f4eb7',
  125: '72412dfc0614a372',
  126: '0da9e3e6d8b02829',
  127: 'e57d0ed7d93e4cd3',
  128: 'd754ad8099ad8358',
  129: 'c0a5347b84ff8d41',
  130: '9c8f448ee97bd956',
  131: '5dde104d34e7b6f7',
  132: 'c96a8d9146a4b60c',
  133: '33326d3dad69ee04',
  134: '1a8eae84c981541e',
  135: 'd4dfdc34f02af710',
  136: 'e2503d233574fd7c',
  137: 'e2503d233574fd7c',

}

it('every released migration still produces the schema it was published with', () => {
  const drifted: string[] = []
  const schemas = canonicalSchemas(Object.keys(RELEASED).map(Number))
  for (const [version, expected] of Object.entries(RELEASED)) {
    const n = Number(version)
    if (n > migrations.length) continue
    const schema = schemas.get(n)!
    const actual = fingerprintOf(schema)
    // Dump the canonical text alongside the hash: a hash-only failure on a
    // platform you can't reproduce locally tells you nothing about WHAT moved.
    if (actual !== expected) {
      drifted.push(`v${n}: locked ${expected}, now ${actual}\n    canonical:\n      ${schema.split('\n').join('\n      ')}`)
    }
  }
  expect(
    drifted,
    drifted.length === 0
      ? ''
      : `The schema at these already-released versions changed:\n  ${drifted.join('\n  ')}\n`
        + `user_version only records a COUNT, so existing databases resolve each version by `
        + `position — changing what a published version builds silently repoints it for every `
        + `user already past it (issue #79). Append a new migration instead. If you are merging `
        + `a branch that numbered its migrations from a stale base, renumber the branch's `
        + `migrations to the end of the array.`,
  ).toEqual([])
})

it('no released version is missing from the lock (a new migration must extend it)', () => {
  const locked = Object.keys(RELEASED).map(Number)
  expect(Math.max(...locked)).toBe(migrations.length)
})
