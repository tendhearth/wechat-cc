# 话题当骨架 3a:账和归行 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 正面「地方」的一行从「一个文件夹」变成「一个话题」:能确定属于哪个话题的文件夹自动挂上、并成一行,名字用话题名;合并都记下来、能撤销;顺手消掉 `/.cc-computers/at/<手>/-/<名字>` 那种重复行。

**Architecture:** 复用 `places-reader` 现有的「按根归组」:给每个话题一个虚拟根 `/.cc-topics/<threadId>`,文件夹挂上话题以后,它的会话按话题根归组,`p:` key 照旧由根算出,协议不变。文件夹 → 话题的账存新表;已存的「地方」行并进话题行时走 v132 的 `place_merges`(加一列 reason),撤销照旧、并且记下「这一对别再挂」。读的时候,被合并过的根先换成合并后的根,所以合并以后新来的会话也落在同一行。

**Tech Stack:** TypeScript、bun、vitest、SQLite(`src/lib/db` 迁移)。

**Spec:** `docs/superpowers/specs/2026-12-20-topics-as-backbone-design.md`(3a 那一块;§1、§2 的「确定」、§5 的名字 / 私人 / 顺序)。

## Global Constraints

- 迁移只往 `src/lib/db/migrations/index.ts` 末尾追加;`migration-order.test.ts` 的指纹从失败输出抄,不自己算;建表只写在迁移里。
- 「地方」的 key 仍是 `p:` + 16 位十六进制(`placeKey(root)`),`PlaceT` 不改已有字段的意思。
- 归类不调模型;只用 `makeProjectTopicResolver` 已有的证据(名字 / 别名、仓库、历史 cwd)。
- 私人话题(`threads.private = 1`)的名字不上正面。
- 测试只增不减;每个修 bug 的任务带红 / 绿;本机只跑 `bun run verify`(负载 < 8)。
- 不在本块做:拿不准时问主人(3c)、话题合并的软合并(3b)、没有文件夹的话题上正面(放到 3c 之后另做,设计稿 §5 末条)。

## Review Focus

1. 话题在记忆页被改名 ⇒ 下一次挂账刷新后,正面那一行的名字跟着变(Task 3 测试)。
2. 话题被 `threads.merge` 合掉(原 id 被删)⇒ 挂在原 id 上的文件夹改挂到 `topic_merge_aliases` 里的存活 id,不是变成没名字的空行(Task 3 测试)。
3. 话题后来被设成私人 ⇒ 那几个文件夹回到各自的文件夹行,不露话题名(Task 4 测试)。
4. 主人 `places unmerge` 一次「并进话题」⇒ 文件夹行回来,下一次挂账不再把它挂回去(Task 1 + Task 3 测试)。
5. 挂账那一趟抛错(resolver、读话题失败)⇒「地方」照常能读,已有的账不被半截改动(Task 3 测试)。

---

### Task 1: 账本(迁移 v133 + folder-topics store + 合并原因)

**Files:**
- Create: `src/lib/db/migrations/v133.ts`
- Modify: `src/lib/db/migrations/index.ts`、`src/lib/migration-order.test.ts`(锁 v133)、`src/lib/state-migration.test.ts`(表清单加 `folder_topics`、`folder_topic_refusals`)
- Create: `src/adapters/store/folder-topics.ts`、`src/adapters/store/folder-topics.test.ts`
- Modify: `src/adapters/store/place-merges.ts`、`src/adapters/store/place-merges.test.ts`

**Interfaces:**
- Produces:
  - 表 `folder_topics(root TEXT PRIMARY KEY, topic_id TEXT NOT NULL, topic_title TEXT NOT NULL, topic_private INTEGER NOT NULL, how TEXT NOT NULL CHECK(how IN ('auto','owner')), at INTEGER NOT NULL) STRICT`
  - 表 `folder_topic_refusals(root TEXT NOT NULL, topic_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(root, topic_id)) STRICT`
  - `ALTER TABLE place_merges ADD COLUMN reason TEXT NOT NULL DEFAULT 'legacy'`(取值 `'legacy' | 'unlabeled' | 'topic'`)
  - `export const TOPIC_ROOT = '/.cc-topics/'`、`export const topicRoot = (topicId: string) => string`(在 `folder-topics.ts`)
  - `export interface FolderTopicLink { root: string; topicId: string; title: string; private: boolean; how: 'auto' | 'owner'; at: number }`
  - `export function makeFolderTopics(db: Db): { list(): FolderTopicLink[]; link(l: FolderTopicLink): void; unlink(root: string): void; refuse(root: string, topicId: string, at: number): void; refused(root: string, topicId: string): boolean; retitle(topicId: string, title: string, isPrivate: boolean): void; repoint(fromTopicId: string, toTopicId: string): void }`
  - `PlaceMerges` 新增 `mergeInto(fromRoot: string, intoRoot: string, reason: 'unlabeled' | 'topic', now: number): PlaceMergeT | null`(没有存这一行 ⇒ null);`PlaceMergeT` 加 `reason`;`list()` 带上 reason;新增 `active(): Map<string, string>`(未撤销的 from_root → 最终 into_root,链式合并要一路跟到底)
  - `undo` 对 reason = `'topic'` 的那条,同一事务里 `folder_topics.unlink(from_root)` + `refuse(from_root, <into_root 里的 topicId>)`

- [ ] **Step 1: 写失败的测试**
  - `folder-topics.test.ts`:「挂、改名刷新、改挂、拒绝」——`link` 后 `list()` 有一条;`retitle('t1','lifelot',false)` 后 title 变;`repoint('t1','t2')` 后 topicId = t2;`refuse(root,'t2',5)` 后 `refused(root,'t2') === true`。
  - `place-merges.test.ts`:「并进话题的那次撤销:文件夹行回来,挂账解除并拒绝」——`mergeInto('/x', topicRoot('t1'), 'topic', 10)`;`undo(id, 20)` 后 `places.list()` 里有 `/x`、`folderTopics.list()` 没有 `/x`、`refused('/x','t1')`。
  - `place-merges.test.ts`:「active() 跟着链走」——a→b、b→c 两次合并 ⇒ `active().get('a') === 'c'`;撤销 b→c 后 `active().get('a') === 'b'`。
- [ ] **Step 2:** `bunx vitest run src/adapters/store/folder-topics.test.ts src/adapters/store/place-merges.test.ts`,预期 FAIL(模块不存在 / `mergeInto` 不是函数)。
- [ ] **Step 3:** 写 v133、`folder-topics.ts`,改 `place-merges.ts`(`merge` 内部函数加 reason 参数;`adoptLegacy` 记 `'legacy'`)。
- [ ] **Step 4:** 再跑,PASS;跑 `src/lib/migration-order.test.ts`,从失败输出抄 v133 指纹进锁;跑 `state-migration.test.ts`、`cli.test.ts` 绿。
- [ ] **Step 5:** commit `feat(地方): 文件夹挂话题的账(v133)+ 合并记原因,撤销「并进话题」时不再挂回`

### Task 2: 读的时候跟着合并走 + 消掉 `/-/` 重复行

**Files:**
- Modify: `src/adapters/store/place-merges.ts`(新增 `adoptUnlabeled`)
- Modify: `src/features/roster/places-reader.ts`(`collect` 里每个 item 的根先过一遍 `active()`)
- Test: `src/adapters/store/place-merges.test.ts`、`src/features/roster/places.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `mergeInto`、`active()`。
- Produces: `PlaceMerges.adoptUnlabeled(now: number): PlaceMergeT[]`——每个已存的 `/.cc-computers/at/<hand>/-/<name>` 行:`project_fingerprints` 里同一 `hand_id`、根的最后一段等于 `<name>` 的根**正好一个** ⇒ `mergeInto(那行, 它, 'unlabeled', now)`;零个或多个 ⇒ 不动。`PlacesReaderDeps.merges` 的类型改成 `Pick<PlaceMerges, 'adoptLegacy' | 'adoptUnlabeled' | 'active'>`。

- [ ] **Step 1: 写失败的测试**
  - `place-merges.test.ts`「`/-/` 行并进同一台、同名、唯一的那一行」:存 `/.cc-computers/at/mbp/-/now-dint`(位置 21)和 `/.cc-computers/at/mbp/aaaaaaaaaaaa/now-dint`(位置 3),指纹 hand=mbp ⇒ 剩一行,根是带哈希的那个,位置 3;同名但 hand=us1 的另一条指纹在场时不动。
  - `places.test.ts`「合并以后才来的会话也进同一行(红/绿 用例)」:存 `/.cc-computers/at/mbp/-/x` 行,事项的 projectPath 也是 `/-/x`,指纹唯一 ⇒ `read('operator').places` 只有一行 `x`,`matterIds` 含这个事项。这条在只做合并、不做读时别名的代码上必须红(主人那台 12-21 演练里「AI自主整机…」就是这样出现两行的)。
- [ ] **Step 2:** 跑这两个文件,预期 FAIL。
- [ ] **Step 3:** 实现 `adoptUnlabeled`;`places-reader.read()` 在 `adoptLegacy` 之后调 `adoptUnlabeled`;`collect` 里 `raw` 那张表的值先查 `deps.merges?.active().get(root) ?? root`(每次 `collect` 只取一次 `active()`)。
- [ ] **Step 4:** 再跑,PASS;把 Step 3 读时别名那一行撤掉再跑一次,确认 `places.test.ts` 那条红,记下来写进 PR 的「红/绿」。
- [ ] **Step 5:** commit `fix(地方): 合并过的根读的时候也换过去;/-/ 那种行并进同名唯一的那行`

### Task 3: 挂账(把能确定的文件夹挂到话题上)

**Files:**
- Create: `src/features/roster/folder-topic-linker.ts`、`src/features/roster/folder-topic-linker.test.ts`
- Modify: `src/domain/remote-project.ts`(新增 `virtualIdentity`)
- Test: `src/domain/remote-project.test.ts`(若不存在就建)

**Interfaces:**
- Consumes: Task 1 的 `makeFolderTopics`、`topicRoot`、`PlaceMerges.mergeInto`;已有的 `makeProjectTopicResolver(db, owner, topics, identify?, knownPaths?, options?)`(`src/features/terminal/project-memory.ts:154`,对一个路径返回 `{ topicId: string | null; reason: string }`);`makeThreadsStore(db, { filterSources: true })` 的 `list(owner)`、`entriesByThread(owner, { live: true })`;`toMatchTopic`(同文件 project-memory.ts 里现有用法)。
- Produces:
  - `export function virtualIdentity(root: string): ProjectIdentity | null`——`parseVirtualProject` 认得的根 ⇒ `{ key: 'virtual:' + root, roots: [root], names: [name], repo }`;否则 null。
  - `export function makeFolderTopicLinker(deps: { db: Db; owner: () => string | null; folderTopics: ReturnType<typeof makeFolderTopics>; merges: Pick<PlaceMerges, 'mergeInto' | 'active'>; roots: () => string[]; identify?: (path: string) => Promise<ProjectIdentity | null>; now?: () => number; log?: (line: string) => void }): { run(): Promise<{ linked: number; merged: number }> }`

`run()` 的规则(设计稿 §2「确定」):
1. 读主人的全部话题(含私人、含 done),对每条已有的账:话题 id 不在了 ⇒ 查 `topic_merge_aliases`(`chat_id = owner`、`old_id`)改挂到存活 id,查不到 ⇒ `unlink`;否则 `retitle` 成当前标题和私人标记。
2. 对 `roots()` 里每个还没挂账、且不以 `/.cc-topics/` 开头的根:用非私人、非 done 的话题建 resolver(`identify` 缺省 = 虚拟根走 `virtualIdentity`、真路径走 resolver 自己的默认);结果有 `topicId`、且没被 `refused` ⇒ `link(how: 'auto')`。
3. 对每条非私人的账:如果 `places` 表存着这个文件夹根的行 ⇒ `mergeInto(根, topicRoot(topicId), 'topic', now)`。
4. 1–3 在 resolver 都算完以后一个事务里写;中途抛错 ⇒ 什么都不写,`log` 一行,返回 `{ linked: 0, merged: 0 }`。

- [ ] **Step 1: 写失败的测试**(`folder-topic-linker.test.ts`,用 `openTestDb`,话题直接插 `threads` 表,`identify` 注入假的)
  - 「名字唯一对上 ⇒ 挂上并把已存的文件夹行并进话题行」:话题 `ranu`(id t1),根 `/.cc-computers/repo/github.com/me/ranu` 已存在位置 2 ⇒ `run()` 返回 `{ linked: 1, merged: 1 }`,`places` 只剩根 `/.cc-topics/t1`、位置 2。
  - 「两个话题都对得上 ⇒ 不挂」:话题 `ranu` 和别名含 `ranu` 的 `手帐` ⇒ `linked: 0`。
  - 「私人话题不挂」:唯一对上的是 private=1 ⇒ `linked: 0`。
  - 「改名跟着走」(Review Focus 1):挂上以后把 `threads.title` 改成 `随身手帐`,再 `run()` ⇒ `folderTopics.list()[0].title === '随身手帐'`。
  - 「话题被合掉 ⇒ 改挂存活的」(Review Focus 2):删 t1,`topic_merge_aliases` 写 t1→t2 ⇒ 账的 topicId = t2。
  - 「主人撤销过 ⇒ 不再挂」(Review Focus 4):`refuse(root,'t1')` 后 `run()` ⇒ `linked: 0`。
  - 「中途抛错 ⇒ 不写」(Review Focus 5):`identify` 第二个根抛错 ⇒ 账和 `places` 都和之前一样。
  - `remote-project.test.ts`:`virtualIdentity('/.cc-computers/repo/github.com/me/ranu')` = `{ key: 'virtual:/.cc-computers/repo/github.com/me/ranu', roots: [同], names: ['ranu'], repo: 'github.com/me/ranu' }`;`virtualIdentity('/Users/x')` = null。
- [ ] **Step 2:** 跑,预期 FAIL(模块不存在)。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 跑,PASS。
- [ ] **Step 5:** commit `feat(地方): 能确定的文件夹自动挂到话题上(不调模型,撤销过的不再挂)`

### Task 4: 正面按话题归行

**Files:**
- Modify: `src/features/roster/places-reader.ts`
- Test: `src/features/roster/places.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `FolderTopicLink`、`topicRoot`、`TOPIC_ROOT`。
- Produces: `PlacesReaderDeps.folderTopics?: Pick<ReturnType<typeof makeFolderTopics>, 'list'>`。`collect` 里一个项的根(已过 Task 2 的合并别名)若有**非私人**的账 ⇒ 换成 `topicRoot(topicId)`;`nameOf` 对 `/.cc-topics/` 根返回账里的 `title`。

- [ ] **Step 1: 写失败的测试**(`places.test.ts`)
  - 「同一话题的两个文件夹并成一行,名字是话题名」:`/w/1in8b` 和 `/.cc-computers/at/mbp/aaaaaaaaaaaa/lifelot` 都挂 t1(title `lifelot`)⇒ `read('operator').places` 一行,`name === 'lifelot'`,`matterIds` 含两边的事项,`key === placeKey('/.cc-topics/t1')`。
  - 「私人话题的文件夹各回各的行」(Review Focus 3):同上但 `private: true` ⇒ 两行,名字是文件夹名,不出现 `lifelot`。
  - 「没挂账的照旧」:一个没账的文件夹 ⇒ 名字是文件夹名。
- [ ] **Step 2:** 跑,FAIL。
- [ ] **Step 3:** 实现(每次 `collect` 只调一次 `list()`,建 root → link 的 Map)。
- [ ] **Step 4:** 跑,PASS;`bunx vitest run src/features/roster` 全绿。
- [ ] **Step 5:** commit `feat(地方): 正面一行 = 一个话题;私人话题不上正面`

### Task 5: 接上 daemon + CLI + 演练

**Files:**
- Modify: `src/daemon/wiring/pipeline-deps.ts`(`makePlacesReader` 传 `folderTopics`;建 linker:daemon 起来 30 秒后跑一次,之后每 10 分钟一次,定时器 `unref`,跑完 `log('PLACES', 'linked N, merged M')`;`roots` = `places` 表的全部根 + `project_fingerprints` 的全部根)
- Modify: `src/cli/commands/places.ts`(新增 `places links`:列出每条账「文件夹 → 话题名(auto/owner)」;`places merges` 输出带 reason)、`src/cli/help.ts`、`scripts/__snapshots__/cli-help.guard.test.ts.snap`、`cli.test.ts` 若子命令清单有变
- Test: `src/cli/commands/places.test.ts`(新建:`places links --json` 在有一条账时输出 `{ ok: true, links: [{ root, topicId, title, how }] }`)

- [ ] **Step 1:** 写 `places.test.ts` 失败用例;跑,FAIL。
- [ ] **Step 2:** 实现 CLI 和接线;跑,PASS。
- [ ] **Step 3:** `bun run verify` 全绿(负载 < 8)。
- [ ] **Step 4:** 演练:从家里那台 `.backup` 一份 `wechat-cc.db` 到 scratchpad,在副本上跑迁移 + `adoptLegacy` + `adoptUnlabeled` + `linker.run()`(owner 取副本里 `threads` 的 `chat_id`,`identify` 只用 `virtualIdentity` 和「真路径 ⇒ null」,因为本机路径在家里那台不存在),列出「哪些文件夹挂到了哪个话题、哪些行并了」,贴进 PR 描述;有不对的回到 Task 3 改规则。
- [ ] **Step 5:** commit `feat(地方): 挂账接进 daemon;places links 看账`

## 收尾

- 开 PR(base `dev`),描述带「红/绿」(Task 2 那条)和演练结果;`ci land`;dev 绿后备份家里那台的库、`self ship-to homes-mac-mini --dry-run` 再真换;换完看日志 `PLACES linked`,手机上看正面。
- 设计稿 §「分块」里把「没有文件夹的话题上正面」标到 3c 之后。
