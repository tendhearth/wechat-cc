# 话题当骨架 3c:拿不准时在那一行上问一下;改过名的灰字「原来叫 …」

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 「地方」里拿不准归属的那一行挂一个一键问题(「这是 1in8b 吗?」是 / 不是 / 先不管;挂过去时可一起改名);改过名的话题行下面灰字「原来叫 X」30 天。桌面和手机都一样。

**Architecture:** 新表记问题和改名;`places-linker` 每轮挂账 / 自动合之后由 `makePlaceAsker` 生成问题;`places-reader` 读时给行挂上可选字段 `question` / `formerly`(问题的选项和文案由服务端给,两端照着画);新接口 `POST /v1/places/answer` 执行回答。

**Tech Stack:** Bun + bun:sqlite + zod(protocol 包);桌面原生 JS;手机 Expo/React Native。

**Spec:** `docs/superpowers/specs/2026-12-20-topics-as-backbone-design.md` §2「拿不准 ⇒ 问主人」、§3、§5 第一条。

## Global Constraints

- 只用名字、别名、话题标题 / 摘要 / 描述、文件夹最近动静这些已有字段;不调模型、不扫对话正文。
- 一次只问一件:整份列表最多一行挂问题,挑最近有动静的那一行。
- 不在微信里问。私人话题不出现在问题里。
- 「不是」记下这一对,之后不再问;「先不管」收起,30 天后才可能再问。
- 协议只加可选字段;老客户端照常。
- 测试只增不减。

## Review Focus

1. 回答「是」以后那一行马上并进话题行(不用等下一轮挂账),问题消失;「是,以后叫 X」同时改名、旧名进别名。
2. 「不是」之后同一对永不再问;「先不管」30 天内不再问。
3. 名字同时对上两个以上话题时只问最近有动静的那一个,问题文案用话题现在的名字。
4. 「原来叫」只在当前名字仍是那次改名的结果时显示(合并被拆开、名字改回后不显示)。
5. 回答接口:只有主人(桌面 operator、配对的手机)能答;问题已答过 / 不存在 ⇒ 404,不重复执行。

---

### Task 1: 问题和改名的账 + 生成问题(v135、makePlaceAsker)

**Files:** Create `src/lib/db/migrations/v135.ts`、`src/adapters/store/place-questions.ts`、`src/features/roster/place-asker.ts` + tests;Modify migrations index、`src/lib/threads-store.ts`(标题变了就记 `topic_renames`)、`src/daemon/places-linker/module.ts`、两份迁移锁测试。

**Interfaces — Produces:**
- `place_questions(id, root, kind 'link'|'rename', topic_id, proposed_title, state 'open'|'later'|'no'|'yes', asked_at, answered_at)`,唯一 (root, kind, topic_id)。`topic_renames(topic_id, old_title, new_title, at)`。
- `makePlaceQuestions(db)`:`open(now)`(state=open,或 later 且已过 30 天)、`ask(q)`、`answer(id, state, now)`、`get(id)`。
- `makePlaceAsker({ db, owner, folderTopics, roots, identify, now }).run(): Promise<{ asked: number }>`:
  - **挂过去?**(kind link):没挂上、没并进别的行的文件夹;① 名字对上 2 个以上非私人话题 ⇒ 问最近有动静那个;② 名字对不上,但某个非私人话题的标题 / 别名包含文件夹名、文件夹名包含话题标题(都至少 3 个字符),或话题摘要 / 描述里出现文件夹名 ⇒ 问那个(多个取最近有动静)。`folder_topic_refusals` 里有、或这一对答过「不是」⇒ 不问。
  - **改名?**(kind rename):一个话题下最近 30 天有动静(事项 `updated_at`)的文件夹只剩一个,且文件夹名和话题标题、别名都不同 ⇒ 问「改叫 <文件夹名> 吗?」。
- `threads.update` / `merge(title)` 改了标题 ⇒ 写一条 `topic_renames`。

- [ ] 写失败测试(asker:两个话题同名 ⇒ 问最近那个;别名包含 / 摘要提到 ⇒ 问;拒绝过 ⇒ 不问;私人 ⇒ 不问;只剩一个文件夹在动且名字不同 ⇒ 问改名;rename 记账)→ 跑红 → 实现 → 跑绿 → commit。

### Task 2: 读时挂到行上 + 回答接口

**Files:** Modify `packages/protocol/src/places.ts`(`Place.question?`、`Place.formerly?`、`PlaceAnswerRequest`、`PlaceAnswerResponse`)、`routes.ts`、`desktop-calls.ts`、`phone-calls.ts`、`desktop-api.ts`、`api.ts`、`src/features/roster/places-reader.ts`、`places-routes.ts`、`src/ports/places.ts`、wiring;跑 `bun run gen:routes`;更新列路由的守卫测试。

**Interfaces — Produces:**
- `question?: { id: number; text: string; choices: { answer: 'yes'|'yes_rename'|'no'|'later'; label: string }[] }`
  - link:`这是 <话题> 吗?`,选项「是,以后叫 <文件夹名>」(yes_rename,只在名字不同时)、「是,还叫 <话题>」(yes)、「不是」、「先不管」。
  - rename:`改叫 <文件夹名> 吗?`,选项「改」(yes)、「不改」(no)、「先不管」(later)。
- `formerly?: string`:话题行,30 天内改过名且当前名字仍是那次改名的结果。
- `POST /v1/places/answer {id, answer}` → `{ ok: true }`;operator 和配对手机可答。
- 回答:link yes/yes_rename ⇒ `folderTopics.link(how:'owner')` + `merges.mergeInto(root, 话题根, 'topic')`(+ 改名);rename yes ⇒ 改名;no ⇒ link 记 `folderTopics.refuse`、两种都记 state=no;later ⇒ state=later。

- [ ] 写失败测试(reader:只有最近那一行挂问题、私人不挂、formerly 规则;路由:403 / 400 / 404 / 各答案的效果)→ 红 → 实现 → 绿 → commit。

### Task 3: 桌面

**Files:** Modify `apps/desktop/src/modules/places-strip.js`(行下一行问题 + 选项按钮,复用 `.place-ask` 样式;名字下灰字 formerly)、对应 css、`places-strip.test.ts`、`playwright/roster-fixture.ts` + 一个 spec。

- [ ] 失败测试(有 question ⇒ 画出文字和按钮;点按钮 ⇒ POST answer {id, answer},按钮禁用直到刷新;formerly 灰字)→ 红 → 实现 → 绿 → commit。

### Task 4: 手机

**Files:** Modify `apps/app/src/ui/PlacesStrip.tsx`、`src/state/places.ts`(`answer`)、`src/backend/{types,live,demo}.ts`、jest 测试。

- [ ] 失败测试(同 Task 3 的三条)→ 红 → 实现 → 绿 → `bun run verify` → commit。

## 不在 3c(之后另做)

话题详情里「合并过的 / 拆开」「挪到别的话题」;「在这个文件夹里聊过某个话题」的历史证据(3a 预演里杂事文件夹全是这种,问了只会烦);没有文件夹的话题上正面。
