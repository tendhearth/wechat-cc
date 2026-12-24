# 没有文件夹的话题上正面 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 没有挂文件夹、但最近 30 天有新记忆条目或新对话的公开话题(「NateGu 公司」这类)在「地方」里也成一行;点开是话题详情。

**Architecture:** 一个只读查询列出这类话题(id、名字、最近动静、最近一条记忆、挂着的对话);places-reader 把它们当话题行(根 `/.cc-topics/<id>`,key 照旧 `p:`+16 位)放进存着的行里,位置排在最后(和新文件夹一样),主人能挪、能收起。行上多一个可选字段 `opensTopic`(话题 id),新的两端点这一行走话题详情;老客户端照旧筛说话。

**Tech Stack:** SQLite 查询(adapters/store)、places-reader、协议 zod、桌面 places-strip、手机 PlacesStrip / ConversationScreen。

**Spec:** `docs/superpowers/specs/2026-12-20-topics-as-backbone-design.md` §5 末条「没有文件夹的话题,只有最近 30 天有新记忆条目或新对话才上正面;点开是话题详情」。叠在 #1270(3c)上。

## Global Constraints

- 私人话题不上正面;selftest 这类草稿话题不上。
- 30 天:`now - 30 * 24 * 3600_000`。
- 有公开文件夹挂账的话题本来就是一行,不重复。
- 行的 key 仍是 `placeKey('/.cc-topics/<id>')`;以后这个话题挂上文件夹,还是同一行。

## Review Focus

1. 话题 30 天没动静了 —— 期望:不再出现(存着的行也不露)。
2. 话题后来挂上了文件夹 —— 期望:同一行,`opensTopic` 不再带(有文件夹的行照旧筛说话)。
3. 话题设成私人 —— 期望:下一次读就不见。
4. 主人收起这一行 —— 期望:进「收起的」,不再在正面。
5. 老客户端 —— 期望:多一行,点了筛说话(matterIds 是挂着的对话),不出错。

---

### Task 1: 后端 —— 查询 + 归行

**Files:**
- Create: `src/adapters/store/folderless-topics.ts`、`src/adapters/store/folderless-topics.test.ts`
- Modify: `packages/protocol/src/places.ts`(`Place.opensTopic?: string`)、`src/features/roster/places-reader.ts`(dep `folderless?: () => FolderlessTopicT[]`)、`src/daemon/wiring/pipeline-deps.ts`
- Test: `src/features/roster/places-reader.test.ts`(或新文件 `places-topic-rows.test.ts`)

**Interfaces:**
- Produces: `listFolderlessTopics(db, owner, now): Array<{ id: string; title: string; activeAt: number; line: string | null; matterIds: string[] }>`;`PlaceT.opensTopic?: string`。

- [ ] Step 1: 查询测试:公开 + 30 天内新条目 ⇒ 在;只有挂着的对话 30 天内动过 ⇒ 在;私人 / 太旧 / 有公开文件夹挂账 / selftest ⇒ 不在;line 是最新一条没被取代的记忆。跑,红。
- [ ] Step 2: 归行测试:读出一行 name=话题名、opensTopic=id、updatedAt=activeAt、line=最近一条记忆、matterIds;存进 places 表;太旧以后不再出现;挂上文件夹以后同 key、不带 opensTopic;收起 ⇒ hidden。跑,红。
- [ ] Step 3: 实现;接进 pipeline-deps。跑,绿;tsc。提交。

### Task 2: 两端点这一行走话题详情

**Files:** `apps/desktop/src/modules/places-strip.js`(+`onOpenTopic`)、`apps/desktop/src/main.js`、`places-strip.test.ts`;`apps/app/src/ui/ConversationScreen.tsx`、`PlacesStrip.tsx`、测试

- [ ] Step 1: 测试:桌面点带 opensTopic 的行 ⇒ 调 `onOpenTopic(id)`,不调 onSelect;手机点 ⇒ 进 `/topic?id=`。跑,红。
- [ ] Step 2: 实现(桌面 main.js 用记忆话题面板的 open);跑,绿;`bun run verify`;提交。
