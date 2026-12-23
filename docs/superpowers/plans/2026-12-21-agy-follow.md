# agy 跟随 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 手那台上用 agy(Antigravity / Gemini CLI)聊的对话,也像 Claude / Codex 的终端会话一样送进家里,进「地方」、按 3a 的账挂话题。

**Architecture:** agy 没有钩子。手那台每分钟读一次 `~/.gemini/antigravity-cli/conversation_summaries.db`(只读),把有真实工作目录的对话变成本机的 `cli_sessions` 行 + 一件 `kind='terminal'` 的事,主人每说一句(`last_user_input_time` 变了)记一轮、轮里一句「你说的」(= `preview`,实测 1049/1051 条出自主人的话)。之后跟 Claude / Codex 一样由 follow-hand 送家里;家里那边只是协议枚举多一个值。

**Tech Stack:** bun:sqlite(只读打开外部库)、现有 MatterLog / cli-session-store / follow-hand。

**Spec:** `docs/superpowers/specs/2026-12-20-topics-as-backbone-design.md`「分块和先后」第 4 条(第 2 块 agy 跟随)。

## Global Constraints

- 「只送和 Claude / Codex 一样的东西」:标题、项目、时间、主人说的那一句;不送 agent 的回答全文、不送 raw_summary、不读 FTS 表。
- 临时目录的(ask_gemini 那一千多条:`/tmp/`、`/var/folders/`、`/private/`)不送 —— 用现成的 `temporary()`(`src/lib/topic-provenance.ts:16`),不另写一套。
- 只看 30 天内动过的;子对话(`nesting_depth > 0`)、`killed` 的不送。
- 外部库只读打开(`readonly: true`),打不开 / 表不在 / 字段不对 ⇒ 当没有,不报错刷日志。
- 上线顺序:**先家里那台、后手**。旧的家里那台协议枚举里没有 `agy`,会把整批同步拒掉(连带 Claude / Codex)。

## Review Focus

1. agy 库被 agy 自己写着(WAL)时只读打开 —— 期望:读得到或者这一趟跳过,不锁住 agy。
2. 同一条对话每分钟都读到 —— 期望:没变(`last_user_input_time` 没变)就不写任何东西(不推 cursor,不让 follow-hand 每分钟重送)。
3. `workspace_uris` 是 `file://` URI,带百分号编码(中文路径)—— 期望:解码成本机路径,和 Claude 会话的 cwd 对得上同一个「地方」。
4. 主人在 agy 里只改了标题、没再说话 —— 期望:不新开一轮。
5. 旧时间格式 `0001-01-01 00:00:00+00:00`(从没输入过)—— 期望:当没输入过,不开轮。

---

### Task 1: 来源多一个 `agy`

**Files:**
- Modify: `packages/protocol/src/cli-sync.ts:30`、`packages/protocol/src/api.ts:643`、`src/app/cli-events.ts:23`、`src/ports/cli-session.ts:11`、`src/features/terminal/follow-hand.ts:40`
- Test: `src/features/terminal/follow-hand.test.ts`

**Interfaces:**
- Produces: `CliSource` 含 `'agy'`;`CliSyncSession.source` 接受 `'agy'`;follow-hand 送 `source: 'agy'` 的终端事。

- [ ] Step 1: follow-hand 测试加一条:一件 source=agy 的终端事(有一轮、一句 user_message)⇒ 批里有它,`source: 'agy'`;`CliSyncSession.parse` 接受。跑,红。
- [ ] Step 2: 四处枚举加 `'agy'`,`SOURCES` 加 `'agy'`。跑,绿;`bunx tsc --noEmit`。
- [ ] Step 3: 提交。

### Task 2: 手那台读 agy 的库

**Files:**
- Create: `src/features/terminal/agy-follow.ts`、`src/features/terminal/agy-follow.test.ts`
- Modify: `src/features/terminal/index.ts`(每分钟一趟)、`src/features/terminal/wire.ts`(组装)

**Interfaces:**
- Consumes: Task 1 的 `'agy'`;`CliSessionStore.touch`;`TerminalTurnLog.ensure`;`MatterLog.startTurn / writeItem / finishTurn`。
- Produces: `readAgyConversations(dbPath: string, now: number): AgyConversation[]`(`{ id, title, preview, cwd, modifiedAt, inputAt }`,只含要送的);`makeAgyFollow(deps).run(): { recorded: number }`。

- [ ] Step 1: 测试(在临时目录建一份同结构的 `conversation_summaries.db`):
  - 真实目录的读到,`file:///Users/x/%E9%A1%B9%E7%9B%AE` ⇒ `/Users/x/项目`;临时目录、空目录、30 天前、`nesting_depth>0`、`killed` 的读不到。
  - 库不存在 / 表不在 ⇒ `[]`。
  - `run()` 第一次:一行 `cli_sessions`(source agy、cwd、transcript_path 空)、一件终端事、一轮(executor agy,completed)、一句 user_message = preview,key `t:agy:<id>:<inputAt>`。
  - 再跑一次没变 ⇒ `recorded: 0`,`matter_log_cursor` 不动。
  - `last_user_input_time` 变了 ⇒ 第二轮;只改标题 ⇒ 不开轮。
  - `0001-01-01` ⇒ 不开轮(会话行和事照建,标题照送)。
  跑,红。
- [ ] Step 2: 写 `agy-follow.ts`。路径默认 `~/.gemini/antigravity-cli/conversation_summaries.db`;一趟最多 200 条,按 `last_modified_time` 倒序。时间字段是 `YYYY-MM-DD HH:MM:SS.ffffff+00:00`,转毫秒。跑,绿。
- [ ] Step 3: 接进 terminal 模块:`ctx.interval('agy-follow', 60_000, …)`,启动时跑一趟;只在库文件存在时做事。
- [ ] Step 4: `bun run verify`;提交。
