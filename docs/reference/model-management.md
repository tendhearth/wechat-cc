# 模型与后端管理(现状)

> 2026-09-27 首版。设计依据 `superpowers/specs/2026-09-08-model-management-design.md`(SHIPPED);README 2026-09-22 搬空后这块没有任何现行文档。

## 六家后端

`src/lib/provider-ids.ts`:`claude codex cursor openai gemini agy`。微信里对应 `/cc /codex /cursor /api /gemini /agy`。加一家要碰的每份名单由 `scripts/provider-registry.guard.test.ts` 钉住。

| id | 形态 | 计费 | 备注 |
|---|---|---|---|
| `claude` | 进程内 SDK(`@anthropic-ai/claude-agent-sdk`) | 订阅(Claude Code 登录) | 工作台执行者;cheapEval 候选 |
| `codex` | 进程内 SDK / `codex app-server` | 订阅或 API key,daemon 不区分 | 工作台执行者 |
| `cursor` | 常驻 `cursor-agent acp` | 订阅 | 对话侧与工作台都走 ACP;`CURSOR_API_KEY` 的 SDK 路只剩对话侧回落。guest 不可用 |
| `openai`(`/api`) | 自跑循环,任何 OpenAI 兼容端点 | API key(`WECHAT_OPENAI_API_KEY`) | DeepSeek / Kimi / Qwen / 本地;外部 Agent 的官方接入路径;cheapEval 顺序第一 |
| `gemini` | 自跑循环,`@google/genai` | API key(`GEMINI_API_KEY`) | **deprecated**(2026-09-27):被 agy 取代,保留给已配 key 的用户,不加功能 |
| `agy` | 外挂 Antigravity CLI | 订阅(Google AI Pro) | 订阅版 Gemini;所有对话共用一把钥匙,guest 不可用;真 `--conversation` resume |

## 操作入口

1. **提示词身份行**:每轮系统提示写「你是 <provider>(当前模型 <model>)」,问「你是哪个模型」如实答,零工具零权限。
2. **微信 `/set` 与斜杠**(`src/daemon/mode-commands.ts`):
   - `/set cheap <provider|auto>`(管理员)—— 后台评估(整理记忆 / moderator / introspect)用哪家,走 config-surface 的 `cheap_eval_provider`,热改不重启;选了 openai 时,后台评估默认跟对话用同一个网关模型,另设 `openaiEvalModel`(如 `DeepSeek`)就只换后台那一路,对话不变,也是热改;
   - `/set providers a,b|all`(管理员)—— 非管理员对话能用哪些;
   - `/set provider cc|agy|api|…`(管理员)—— 全局默认大脑,改完自动重启;
   - `/api list`(拉网关 `GET {base}/models`,主人主动触发才拨,60s 缓存)、`/api <别名|模型>`(只对本对话)、`/api alias ds=DeepSeek` / `/api unalias ds`、裸 `/api` 回全局默认;
   - `/cc <model>` 等按对话钉模型,同时忘掉该对话在这家的会话存档,下一句按新模型冷启动。
3. **面板「模型与后端」**(`/set` 图形面板,`src/features/phone/settings-panel*.ts`):六家一行(注册 / 体检缓存 / 模型 / 未接入提示)、自配 API 表单(地址 / 默认模型 / key —— key 走 `llm-keys.ts`,不进日志)、短名增删、后台评估下拉。面板**绝不主动外呼体检**(封号红线)。

4. **桌面设置「谁来做」**：见下一节。「连接 AI」那一格只管接上新的账号或服务密钥。

## 哪件活由谁做

桌面设置「谁来做」(`GET|POST /v1/assignments`,`src/daemon/wiring/assignments.ts`)一件活一行:聊天、新任务、定时任务、问别的 AI、后台整理。写的是真正在做的那家和为什么,能换成某一家或「自动」。当手的电脑显示和改的都是家里那份。手机 App 的设置里也有这一格,是同一份画面(`apps/app/src/ui/Assignments.tsx`);家里的电脑太旧没有这条时会说要先更新。

最下面两行是「自动」靠的底:**默认的 AI**(`job: 'default'`,写 `provider`,CC 空下来重启一次才换,在那之前写明还是谁)和**各家用的模型**(`job: 'model'`,检查和切换全走 `POST /v1/model` 那一份,下一次就生效;列不出模型的那家手写)。

当手的电脑另有一格「这台接活用的 AI」:同样这两行,问的是它自己(`?here=1`,`hand-proxy` 见到就不转给家里),只管家里派到这台、没点名的活。

选择存在 `agent-config.json`:`taskProvider`、`jobProvider`(只收 claude / codex)、`delegatePeer`、`cheapEvalProvider`;对应 config-surface 的 `task_provider`、`job_provider`、`delegate_peer`、`cheap_eval_provider`,所以也能直接跟 CC 说。前两样和后台整理下一次就生效;「问别的 AI 时问谁」写在会话的工具里,CC 空下来会自己重启一次再生效(`self-restart/wire.ts` 的 `settingsChanged`)。选的那家用不了时按自动来,选择留着。设计稿:`superpowers/specs/2026-12-28-who-does-what-design.md`。

## bot 自己能换

- `model_get` / `model_set`(wechat MCP,`src/mcp-servers/wechat/tools-daemon.ts`):同家换版本 → `GET|POST /v1/model?provider=`(`routes-daemon-control.ts`),立即写入该执行者的配置，空闲时清续接并释放活会话，忙时等当前回合结束。Claude 和 Codex 的型号分别写入 `claudeModel`、`codexModel`。旧 `model` 在下次写模型或切换执行者时迁移。
- `provider_switch`(`tools-mode.ts`):换厂家,只动本对话 → `POST /v1/conversation/set-mode`(quiet)。ToolKind `mode_switch`,trusted 以上。
- 钉模型按对话存 `conversations.mode_model`(迁移 v44,不 COALESCE),coordinator 交给 `SessionManager.acquire`。

## 这台不用某一家

`agent-config.json` 的 `disabled_providers`(例:`["claude"]`)。三个入口写的是同一项:命令行 `wechat-cc provider off claude` / `provider on claude`,
让 CC 自己改(config 工具),或 `POST /v1/config/set`。**重启后台才生效**。

停用以后开机不注册那一家:对话(以前切到过它的改由默认那家答)、后台评估、工作台、别家转交给它的工具都没有它,也不自动升级它的命令行、不催着去接。
`/cc` 这类切换会回「在这台电脑上停用了」。二进制和登录都不动。默认 provider 停不了;停用的也设不成默认。
只管这一台:终端里直接跑那家的命令行、别的电脑,都不受影响。

## 有意不做

`/model` `/use` 新动词(别名只对 `/api`);别名跨 provider;面板主动拨号。(设计稿曾写「gemini 的模型在面板只读」,实现里 `geminiModel` 和别家一样可改 —— `settings-panel.ts` 白名单含它;gemini 已弃用,不再收口。)
