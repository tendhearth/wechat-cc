# 会话跟到家里(「一个 CC,几台电脑」第 1 步)实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 主人在自己另一台电脑的终端里说过的话,自动跟到家里,进同一套话题、小结和搜索。

**Architecture:** 手的库就是待送队列:`matter_items.cursor` / `matter_turns.cursor` 全库递增。家里在同一个事务里落数据和记「收到第几号」(`own_computers.through`),是唯一的进度来源,所以手上不存进度,家里恢复旧备份也会自动从那里补。笔记本上的项目在家里用虚拟路径表示,家里从不打开别的电脑报来的路径。

**Tech Stack:** Bun、bun:sqlite、zod、现有的手 ↔ 主脑端到端加密流。

**Spec:** [2026-12-17-one-cc-many-computers-design.md](../specs/2026-12-17-one-cc-many-computers-design.md) §4①、§5、§10 第 1 步、§11

## Global Constraints

- 只送:双方说的话、步骤类型、改 / 读文件的文件名。不送:命令、参数、diff、工具输出、附件、真实路径、会话记录的路径。
- 送出前过 `redactSecrets`(`src/domain/cli-transcript.ts`)。
- 默认是帮手;只有家里那台能升;凭据换了要重新升。
- 一台电脑的安装行为不变。新旧两头混用照常工作。
- 单帧明文 ≤ 240 000 字节(`MAX_YI_OUTBOX_BATCH_BYTES`)。
- 测试只增不减;迁移只追加(v130)。

## Review Focus

1. 帮手电脑发来 `cli/sync` ⇒ 拒绝,一行不落(任务 3)。
2. 一只手送一个属于家里本机、或别的手的会话号 ⇒ 那条会话跳过,原来的不变(任务 3)。
3. 同一批送两次、或断在半路 ⇒ 不重复、不缺号(任务 3、4)。
4. 项目设成「只留在这台」⇒ 话、停下的通知、权限请求都不出去;名单读坏了 ⇒ 全都不送(任务 4、5)。
5. 补送几天前的会话 ⇒ 时间是当时的,不冒到最前面,也不推通知(任务 3)。

## 任务

### 任务 1:跨电脑认同一个项目
**Files:** Create `src/domain/remote-project.ts`;Modify `src/features/terminal/project-memory.ts`、`src/features/roster/project-root.ts`
**Produces:** `normalizeRemote(url): string | null`;`type ProjectRef = { repo?: string; folder: string; folderId?: string }`;`virtualProjectPath(ref, handId): string`;`parseVirtualProject(path): { repo: string; name: string } | { repo?: undefined; name: string } | null`;`ProjectIdentity.repo?: string`
- [ ] 测:ssh / https / 带账号密码 / 带端口的地址归成同一个 `host/owner/repo`,本机路径和 `file:` ⇒ null;`..` 和斜杠进不了虚拟路径
- [ ] 测:虚拟路径不碰文件系统就有身份;本机克隆和虚拟路径互相认得对方的话题证据

### 任务 2:谁是「我的电脑」
**Files:** Create `src/lib/db/migrations/v130.ts`、`src/adapters/store/own-computers.ts`;Modify `src/lib/topic-provenance.ts`、`src/cli/commands/hand.ts`
**Produces:** `makeOwnComputers(db)` ⇒ `{ add(handId, token, name), remove(handId): boolean, active(handId, token): { name, through } | null, list(), advance(handId, through) }`;`wechat-cc hand mine <id> [--off]`
- [ ] 测:凭据对不上 ⇒ null 并且删行;记忆判定里 `originAgent` 在表里 ⇒ 允许,不在 ⇒ 照旧拒绝

### 任务 3:家里收
**Files:** Create `src/features/terminal/follow-home.ts`;Modify `packages/protocol/src/desktop-api.ts`(`CliSyncBatch`)、`src/app/yi-hub.ts`、`src/features/terminal/wire.ts`、`src/features/roster/session-recap.ts`、`src/features/terminal/phone-actions.ts`
**Produces:** `makeFollowHome({ db, sessions, own })` ⇒ `{ apply(handId, name, raw): { ok: true; through } | { ok: false; error: 'invalid_body' | 'out_of_step'; through? } }`
- [ ] 测:Review Focus 1、2、3、5;撤掉实现时红

### 任务 4:手上送
**Files:** Create `src/features/terminal/follow-hand.ts`、`src/features/terminal/keep-local.ts`;Modify `src/domain/yi-protocol.ts`、`src/app/yi-hand.ts`(`YiCliClient.sync`)、`src/features/terminal/wire.ts`
**Produces:** `readFollowBatch(db, from, opts): Promise<CliSyncBatchT | null>`;`makeFollowHand(deps): { poke(); flush(): Promise<void>; dispose() }`
- [ ] 测:命令原文、真实路径、密钥不出现在整批 JSON 里;断线后接着送;老主脑不认 ⇒ 安静停下,不影响权限转发

### 任务 5:「只留在这台」管住另外两条路
**Files:** Modify `src/features/terminal/brain-forward.ts`、`src/cli/commands/hand.ts`
**Produces:** `wechat-cc hand keep-local [path] [--off]`;`BrainForwarderDeps.keepLocal?: (cwd) => Promise<boolean>`

### 任务 6:CC 说得出在哪台做的
**Files:** Modify `src/daemon/threads/work-results.ts`、`extractor.ts`、`extract-prompt.ts`
- [ ] 测:提取提示里带「在「笔记本」上」

### 任务 7:收尾
`bun run verify`;Codex 独立评审;文档(`deploy.md`、`roadmap.md`、`INDEX.md`、设计稿修订);PR → `ci land` → 两台更新 → 把笔记本升成「我的电脑」→ 真机验收。
