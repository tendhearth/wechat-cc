# 话题当骨架 3b:合并有记录、能拆开;同一仓库的两个话题自动合

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 话题每一次合并都留下记录并能原样拆开;挂着同一个仓库的两个话题自动合;CLI 能看、能拆。

**Architecture:** 合并仍在 `threads-store.merge` 一个事务里做(条目搬到留下的话题、旧 id 走 `topic_merge_aliases`),但动手前把被合话题的整行、会被级联删掉的行(`matter_topics` / `topic_bubbles` / `topic_recall_refs`)、留下那个话题合并前的样子、搬过去的条目 id 全记进新表 `topic_merges`。拆开 = 按记录还原。自动合在 `places-linker` 每轮挂账之后跑。

**Tech Stack:** Bun + bun:sqlite,TypeScript,citty(CLI),vitest。

**Spec:** `docs/superpowers/specs/2026-12-20-topics-as-backbone-design.md`(§1「谁当留下的那个」、§2 确定的第二条、§4、§「分块和先后」第 2 条)。

## Global Constraints

- 只用本地数据,不调模型、不扫对话正文。
- 私人话题(`threads.private = 1`)不参加自动合。
- 主人拆开过的一对不再自动合(记 `topic_merge_refusals`)。
- 每一次合并都能撤销;撤销不让任何会话看到它原来看不到的条目(条目按 `topic-provenance` 逐条判,拆回不改条目来源;话题私人标记只在能证明是合并带来的时候才去掉)。
- 迁移可重放(`CREATE TABLE IF NOT EXISTS`)。
- 测试只增不减。

## Review Focus

1. 拆开后:被合话题的条目、`matter_topics`、气泡、召回记录、别名链都回来;留下的话题去掉合并带来的别名 / 标签 / 情节,改过的名字改回来。
2. 合并之后才产生的东西:有文件夹(条目或事项的 `project_path` 落在被合话题原来挂的文件夹上)的回到被合话题;没文件夹的留在留下的话题。
3. 链式:A 并进 B、B 再并进 C,先拆 A 不行(B 已不在)⇒ 明确失败;先拆 B→C 再拆 A→B 可以。
4. 私人标记:公开 B 吃进私人 A 后变私人;拆开后 B 只在合并后没有新条目时才回到公开,否则保持私人(宁可多藏)。
5. 自动合:同一仓库两个话题 ⇒ 留下条目多的,名字取最近有动静那边;拆开后这一对下一轮不会再合;私人话题不合;挂账跟着改(文件夹从旧话题行回到拆出来的话题行)。

---

### Task 1: 合并留记录(v134 + threads-store)

**Files:** Create `src/lib/db/migrations/v134.ts`、`src/lib/topic-merges.ts`、`src/lib/topic-merges.test.ts`;Modify `src/lib/db/migrations/index.ts`、`src/lib/threads-store.ts`(`merge` 签名加可选第 4 参)。查看 / 拆开不挂在 `ThreadsStore` 上,直接用 `topicMerges` / `undoTopicMerge`(拆开要连带挂账,上层走 `unmergeTopic`)。

**Interfaces — Produces:**
- `merge(owner, from, into, opts?: { how?: 'auto'|'owner'; reason?: string; title?: string; now?: number }): Promise<boolean>` —— `title` 给出时留下的话题改叫它,原名进别名。
- `topicMerges(db).list(owner): TopicMergeT[]`,`TopicMergeT = { id; fromId; intoId; fromTitle; intoTitle; how; reason; mergedAt; undoneAt; roots: string[] }`。
- `undoTopicMerge(db, owner, id, now): { ok: true; fromId; intoId; roots: string[] } | { ok: false; why: 'not_found'|'undone'|'into_gone'|'from_exists' }`;撤销同时写 `topic_merge_refusals(chat_id, a_id, b_id)`(a<b)。
- `mergeRefused(db, owner, a, b): boolean`。

- [ ] 写失败测试:合并后 `list` 有一条(含 `roots` = 合并时挂在 from 上的 `folder_topics.root`);撤销后 from 整行、条目、`matter_topics`、气泡、召回记录、别名链(先前并进 from 的 old_id)都还原,into 的别名 / 标签 / facets / 情节回到合并前,`title` 选项改的名字改回;合并后新加、`matter_id` 指向 `project_path ∈ roots` 的条目和 `matter_topics` 回到 from,没文件夹的留在 into;私人规则见 Review Focus 4;链式见 Review Focus 3;重复撤销 → `undone`。
- [ ] 跑:`bunx vitest run src/lib/topic-merges.test.ts` → FAIL。
- [ ] 实现 v134(`topic_merges`:id 自增、chat_id、from_id、into_id、how、reason、merged_at、undone_at、`snapshot_json`;`topic_merge_refusals`)和 `topic-merges.ts`;`threads-store.merge` 在改任何东西之前调 `snapshotMerge`,事务末尾 `recordMerge`。
- [ ] 跑同上 → PASS;再跑 `bunx vitest run src/lib src/features/memory` 不新增红。
- [ ] Commit。

### Task 2: 拆开时挂账跟着回去 + 自动合同一仓库

**Files:** Create `src/features/roster/topic-merge-service.ts` + test;Modify `src/daemon/places-linker/module.ts`、`src/features/roster/index.ts`。

**Interfaces — Produces:**
- `unmergeTopic({ db, owner, id, now, folderTopics, merges })`:一个事务里 `undoTopicMerge`,再把 `roots` 里现在挂在 into 上的文件夹改挂 from(撤掉它们并进 into 话题行的 `place_merges`,不记文件夹拒绝),返回同 `undoTopicMerge`。
- `makeTopicRepoMerger({ db, owner, folderTopics, identify, now?, log? }).run(): Promise<{ merged: number }>`:按 `folder_topics` 每个文件夹的 `identify(root).repo` 分组;一个仓库落在两个以上非私人话题上、且这一对没被拒绝 ⇒ 留下条目多的(一样多取先建的),`title` = `lastActive` 更近那边的标题,`how:'auto'`、`reason:'same-repo:<repo>'`。
- module:每轮 `linker.run()` → `merger.run()` → merged>0 时再 `linker.run()`。

- [ ] 写失败测试:两个话题各挂一个同 repo 的文件夹 ⇒ 合成一个、名字取最近有动静那边;拆开后下一轮不再合;私人不合;没 repo 的不合;`unmergeTopic` 后文件夹挂回 from、地方行回到 from 的话题行。
- [ ] 跑 → FAIL;实现;跑 → PASS。
- [ ] Commit。

### Task 3: CLI `wechat-cc topics merges | unmerge <编号>`

**Files:** Create `src/cli/commands/topics.ts` + test;Modify CLI 注册处、`src/cli/help.ts`。

- [ ] 写失败测试(照 `places.ts` 的测试写法):`merges --json` 列出记录;`unmerge <编号>` 成功文案「拆开了 #N:…以后不会再自动合这一对」,失败给 why 对应中文(已经拆过 / 后来又并进了别的话题,先拆那一次 / 没有这条)。
- [ ] 跑 → FAIL;实现(`unmerge` 走 `unmergeTopic`);跑 → PASS。
- [ ] `bun run verify`;Commit。

## 不在 3b

两端话题详情里的「合并过的 / 拆开」按钮、`/v1` 接口,和 3c 的「问一下」一起做(同一块界面)。
