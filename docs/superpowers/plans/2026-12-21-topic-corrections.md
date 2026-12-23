# 话题详情里改错(拆开 / 挪到别的话题)Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 主人在话题详情里就能改 CC 自动做错的归属:看到「合并过的」每一次合并,点「拆开」撤销;每个挂着的文件夹点「挪到别的话题」。

**Architecture:** 话题详情响应多两个可选字段(老客户端忽略);两条新写路由,走和改名 / 合并同一套主人校验(`edit` 那一路)。拆开直接用 3b 的 `unmergeTopic`;挪文件夹是新的 `moveFolderTopic`(撤掉它并进旧话题行的那条「地方」合并、改挂、把旧那一对记成「不再挂」、马上并进新话题行)。桌面在「管理话题」里加两段;手机在话题页底部加两段。

**Tech Stack:** 现有 bubble-routes / topic-merge-service / folder-topics / place-merges;桌面原生 DOM;手机 React Native。

**Spec:** `docs/superpowers/specs/2026-12-20-topics-as-backbone-design.md` §4「改错的入口在话题详情里」。叠在 #1269(3b)上。

## Global Constraints

- 文案少:「合并过的」「拆开」「挪到…」;一句说明都不加(主人 12-21:文字不要多)。
- 私人话题:详情本来只有主人自己看得到;挪到私人话题可以(那个文件夹就不上正面了,和 3a 一致)。
- 撤销失败要说人话:`later_merge`「后来又合过一次,先拆开后来那次」、`into_gone`「这个话题已经不在了」。

## Review Focus

1. 拆开以后详情页的话题 id 还在(拆出来的是另一个)—— 期望:详情刷新,「合并过的」少一条,被拆出的话题回到列表。
2. 挪文件夹时那个文件夹在「地方」里已经并进旧话题那一行 —— 期望:挪完那一行跟到新话题行,旧话题行不再有它。
3. 挪到自己(同一个话题)—— 期望:400。
4. 别人的话题 / 不存在的 merge id —— 期望:404。
5. 老手机(不认新字段)—— 期望:详情照常读。

---

### Task 1: 后端 —— 详情带合并记录和文件夹;拆开、挪文件夹两条路由

**Files:**
- Modify: `packages/protocol/src/topic-bubbles.ts`(`TopicDetailResponse` 加 `merges?`、`folders?`;`TopicUnmergeRequest`、`TopicFolderMoveRequest`)、`routes.ts`、`desktop-api.ts`、`desktop-calls.ts`、`phone-calls.ts`;`bun run gen:routes`;路由名单守卫。
- Modify: `src/features/memory/bubble-routes.ts`;`src/features/roster/topic-merge-service.ts`(`moveFolderTopic`)
- Test: `src/features/memory/topic-corrections.test.ts`

**Interfaces:**
- Produces: 详情 `merges?: Array<{ id: number; title: string; at: number; how: 'auto' | 'owner' }>`(并进这个话题、还没拆开的;title = 被并进来那个话题当时的名字),`folders?: Array<{ root: string; name: string }>`;
  `POST /v1/memory/topics/unmerge { id: number }`、`POST /v1/memory/topics/folder/move { id: string; root: string; to: string }` ⇒ `TopicEditResponse`;
  `moveFolderTopic(d: { db, owner, folderTopics, merges, root, from, to, now }): { ok: true } | { ok: false; error: 'not_found' | 'same' }`。

- [ ] Step 1: 测试:详情带 merges / folders;拆开 ⇒ 被并的话题回来、merges 少一条;挪 ⇒ folder_topics 改挂、旧那对 refused、「地方」那一行跟到新话题行;同一个 400;别人的 404;later_merge ⇒ 409 + 中文。跑,红。
- [ ] Step 2: 实现;注册路由、gen:routes、守卫名单。跑,绿;tsc。
- [ ] Step 3: 提交。

### Task 2: 桌面 —— 「管理话题」里两段

**Files:** `apps/desktop/src/modules/conversation-topics.js`、`conversation-topics.test.ts`

- [ ] Step 1: 测试:有 merges ⇒「合并过的」下每条一个「拆开」,点了送 `{id}`、刷新;有 folders ⇒ 每个一行 + 话题下拉 +「挪过去」,送 `{id, root, to}`。跑,红。
- [ ] Step 2: 实现(复用 `editTopic` 与「并到…」那份话题下拉)。跑,绿。提交。

### Task 3: 手机 —— 话题页底部两段

**Files:** `apps/app/src/app/topic.tsx`(或其拆出的组件)、`src/backend/{types,live,demo}.ts`、测试

- [ ] Step 1: 测试:有 merges 显示「合并过的」+「拆开」;点了调 `topicUnmerge(id)`、刷新;folders 显示「挪到…」进话题选择。跑,红。
- [ ] Step 2: 实现;`bun run verify`;提交。
