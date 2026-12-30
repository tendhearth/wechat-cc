/**
 * Config surface — the WHITELIST of daemon configuration an agent may read
 * and (for writable keys) change on the owner's behalf, backing the
 * admin-only config_get/config_set MCP tools (2026-08-23 decision:
 * conversational config instead of a WeChat settings page).
 *
 * The whitelist IS the security boundary: anything not listed here is
 * invisible to the tools — notably dangerouslySkipPermissions, every
 * path-shaped key (agyBin / knowledge_embed_script / knowledge_source_dir —
 * paths are a code-execution / data-exfil surface), access control, and
 * transport config (a2a_* / yi_* / mailbox_relays / dialogue_lock_hash).
 * Add a key ONLY with an explicit validate rule and effect annotation.
 *
 * Values are accepted as strings from the tool layer and coerced per type
 * (booleans accept on/off/true/false/开/关). `effect` tells the agent — and
 * through it the owner — when the change actually lands: models hot-reload
 * per spawn (mtime-cached readers), knowledge/social wiring happens at boot.
 */
import { loadAgentConfig, migrateLegacyModel, saveAgentConfig, type AgentConfig } from '../lib/agent-config'
import { loadCompanionConfig, saveCompanionConfig, type CompanionConfig } from '../lib/companion-config'
import { NICKNAME_RE } from './nickname'

export type ConfigEffect = 'immediate' | 'daemon-restart' | 'next-tick' | 'reinstall'

const MODEL_RE = /^[\w.\-:\/]{1,100}$/
const URL_RE = /^https?:\/\/\S{1,200}$/

interface ConfigKeySpec {
  key: string
  store: 'agent' | 'companion'
  field: keyof AgentConfig | keyof CompanionConfig
  type: 'string' | 'boolean' | 'enum' | 'number'
  values?: readonly string[]
  writable: boolean
  effect: ConfigEffect
  description: string
  /** Extra guard for string keys — runs after the type coercion. */
  validate?: (v: string) => boolean
  /** number keys only: an empty value clears the field back to its default. */
  nullable?: boolean
  /** string keys whose stored shape isn't a string (e.g. a list): how the
   *  tool-layer string maps to the stored value and back. Empty string ⇒
   *  field removed (回缺省), same as nullable. */
  toStored?: (v: string) => unknown
  fromStored?: (v: unknown) => string
  /** enum 键:写 auto = 不钉(删掉字段,回到自动挑),不是存一个叫 auto 的 provider。 */
  autoClears?: boolean
}

import { DELEGATE_PEER_IDS, JOB_PROVIDER_IDS, PROVIDER_IDS } from '../lib/provider-ids'
const parseProviderList = (v: string): string[] => v.split(/[,\s，、]+/).map(x => x.trim().toLowerCase()).filter(Boolean)

export const CONFIG_SURFACE: readonly ConfigKeySpec[] = [
  // 默认 provider(没 /cc /api 过的对话、主动关心等主人会话用谁)。改了要
  // 重启才生效(bootstrap 开机捕获);面板 / /set provider 写完会自己触发重启。
  { key: 'provider', store: 'agent', field: 'provider', type: 'enum', values: PROVIDER_IDS, writable: true,
    effect: 'daemon-restart', description: '默认 provider(单个对话临时切换用 /cc /api /agy;这里改的是全局默认。CC 空下来会自己重启,之后生效)' },
  { key: 'bot_name', store: 'agent', field: 'bot_name', type: 'string', writable: true,
    effect: 'immediate', description: '我的名字（1-24 字符，中英文/数字/空格/_-）',
    validate: (v) => v.length <= 24 && NICKNAME_RE.test(v) },
  { key: 'model', store: 'agent', field: 'model', type: 'string', writable: true,
    effect: 'immediate', description: 'Claude 模型 id', validate: (v) => MODEL_RE.test(v) },
  { key: 'openaiModel', store: 'agent', field: 'openaiModel', type: 'string', writable: true,
    effect: 'immediate', description: 'OpenAI 兼容后端的模型 id', validate: (v) => MODEL_RE.test(v) },
  { key: 'openaiEvalModel', store: 'agent', field: 'openaiEvalModel', type: 'string', writable: true, nullable: true,
    effect: 'immediate', description: 'OpenAI 兼容后端做后台评估(记忆整理/指称判断)用的模型 id;留空 = 跟 openaiModel', validate: (v) => MODEL_RE.test(v) },
  { key: 'geminiModel', store: 'agent', field: 'geminiModel', type: 'string', writable: true,
    effect: 'immediate', description: 'Gemini 模型 id', validate: (v) => MODEL_RE.test(v) },
  { key: 'grokModel', store: 'agent', field: 'grokModel', type: 'string', writable: true,
    effect: 'immediate', description: 'Grok 账号执行者模型（在 CC 专属 HOME 中独立登录）', validate: (v) => MODEL_RE.test(v) },
  { key: 'cursorModel', store: 'agent', field: 'cursorModel', type: 'string', writable: true,
    effect: 'immediate', description: 'Cursor 模型 id', validate: (v) => MODEL_RE.test(v) },
  { key: 'agyModel', store: 'agent', field: 'agyModel', type: 'string', writable: true,
    effect: 'immediate', description: 'agy (Antigravity) 模型 id', validate: (v) => MODEL_RE.test(v) },
  { key: 'openaiBaseUrl', store: 'agent', field: 'openaiBaseUrl', type: 'string', writable: true,
    effect: 'immediate', description: 'OpenAI 兼容后端地址 (http(s) URL)', validate: (v) => URL_RE.test(v) },
  // 后台一次性评估(记忆整理 / 辩论主持 / introspect)走哪家。留空 = 偏好序
  // (openai 注册即第一 —— 端点若是慢模型/特化服务,这里指定别家)。
  // 非管理员对话可切到哪些 provider(逗号分隔;空 = 全部已注册)。guest 对
  // agy 这类共享钥匙的 provider 无论如何都拒 —— 见 core/provider-policy.ts。
  { key: 'trusted_providers', store: 'agent', field: 'trusted_providers', type: 'string', writable: true, effect: 'immediate',
    description: '非管理员对话可用的 provider(逗号分隔,如 claude,openai;留空 = 全部;all 也表示全部)',
    validate: (v) => parseProviderList(v).every(id => (PROVIDER_IDS as readonly string[]).includes(id)),
    toStored: (v) => parseProviderList(v),
    fromStored: (v) => Array.isArray(v) ? v.join(',') : '' },
  { key: 'disabled_providers', store: 'agent', field: 'disabled_providers', type: 'string', writable: true, effect: 'daemon-restart',
    description: '这台电脑不用的 provider(逗号分隔,如 claude;留空或 none = 都能用)。停用后对话、后台评估、工作台都不碰它,也不自动升级它的命令行;默认 provider 停不了',
    validate: (v) => parseProviderList(v).every(id => (PROVIDER_IDS as readonly string[]).includes(id)),
    toStored: (v) => parseProviderList(v),
    fromStored: (v) => Array.isArray(v) ? v.join(',') : '' },
  { key: 'turn_judge_provider', store: 'agent', field: 'turnJudgeProvider', type: 'enum',
    values: ['auto', 'index', ...PROVIDER_IDS], writable: true, effect: 'immediate',
    description: '回合内快判;auto = OpenAI 兼容 API,没有则只用索引;index = 只用索引' },
  { key: 'cheap_eval_provider', store: 'agent', field: 'cheapEvalProvider', type: 'enum',
    values: ['auto', ...PROVIDER_IDS], autoClears: true, writable: true, effect: 'immediate',
    description: '后台评估(记忆整理/辩论主持/introspect)用哪家;auto = 偏好序' },
  { key: 'task_provider', store: 'agent', field: 'taskProvider', type: 'enum',
    values: ['auto', ...PROVIDER_IDS], autoClears: true, writable: true, effect: 'immediate',
    description: '新任务没点名时交给谁;auto = 默认 provider' },
  { key: 'job_provider', store: 'agent', field: 'jobProvider', type: 'enum',
    values: ['auto', ...JOB_PROVIDER_IDS], autoClears: true, writable: true, effect: 'immediate',
    description: '定时任务由谁来跑(只有这两家的只读档靠得住);auto = Claude,没有就 Codex' },
  { key: 'delegate_peer', store: 'agent', field: 'delegatePeer', type: 'enum',
    values: ['auto', ...DELEGATE_PEER_IDS], autoClears: true, writable: true, effect: 'daemon-restart',
    description: '要问别的 AI 时问谁;auto = 自动挑一家用得上的。CC 空下来会自己重启,之后生效' },
  { key: 'day_tz_offset_minutes', store: 'agent', field: 'day_tz_offset_minutes', type: 'number', writable: true,
    nullable: true, effect: 'daemon-restart',
    description: '「连续 N 天」的时区偏移(相对 UTC 的分钟,东为正:UTC+8=480,PDT=-420)。留空 = 跟随系统时区(默认,推荐)',
    validate: (v) => { const n = Number(v); return Number.isInteger(n) && n >= -720 && n <= 840 } },
  { key: 'knowledge_enabled', store: 'agent', field: 'knowledge_enabled', type: 'boolean', writable: true,
    effect: 'daemon-restart', description: '知识内核（微信档案向量检索/图谱/事实库）总开关' },
  { key: 'knowledge_embed_runtime', store: 'agent', field: 'knowledge_embed_runtime', type: 'enum',
    values: ['python', 'js'], writable: true, effect: 'daemon-restart',
    description: '嵌入模型运行时 (python 子进程 / js 进程内)' },
  { key: 'social_enabled', store: 'agent', field: 'social_enabled', type: 'boolean', writable: true,
    effect: 'daemon-restart', description: '社交（去邻居家串门）开关，需同时配置 disclosure policy' },
  { key: 'social_disclosure_policy', store: 'agent', field: 'social_disclosure_policy', type: 'string',
    writable: true, effect: 'daemon-restart', description: '社交披露政策（自由文本，如"兴趣可说;住址不可"）',
    validate: (v) => v.length >= 1 && v.length <= 500 },
  { key: 'autoStart', store: 'agent', field: 'autoStart', type: 'boolean', writable: true,
    effect: 'reinstall', description: '开机自启（下次 service install 时生效）' },
  { key: 'closeStopsDaemon', store: 'agent', field: 'closeStopsDaemon', type: 'boolean', writable: true,
    effect: 'immediate', description: '关闭桌面窗口是否同时停掉 daemon' },
  { key: 'companion.default_chat_id', store: 'companion', field: 'default_chat_id', type: 'string',
    writable: false, effect: 'immediate', description: '主人聊天 id（陪伴/introspect 的锚点，不在这里改）' },
  { key: 'companion.import_local_history', store: 'companion', field: 'import_local_history',
    type: 'boolean', writable: true, effect: 'next-tick',
    description: '导入本地历史 + 24h 自动整理 _overview.md 的开关' },
  { key: 'companion.memory_nightly_enabled', store: 'companion', field: 'memory_nightly_enabled',
    type: 'boolean', writable: true, effect: 'next-tick',
    description: '每晚整理长期记忆 memory.md(每次对话都读;有值得说的变化会告诉主人)' },
  { key: 'companion.project_memory_into_sessions', store: 'companion', field: 'project_memory_into_sessions',
    type: 'boolean', writable: true, effect: 'immediate', description: '新终端会话带上 CC 记下的项目近况索引' },
  { key: 'companion.memory_nightly_at', store: 'companion', field: 'memory_nightly_at',
    type: 'string', writable: true, effect: 'next-tick',
    description: '每晚整理的时间点(主人时区,HH:MM,默认 04:00)',
    validate: (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v) },
  { key: 'companion.letters_enabled', store: 'companion', field: 'letters_enabled',
    type: 'boolean', writable: true, effect: 'next-tick',
    description: 'CC 不定期给主人写一封信(信纸图片寄到微信;大约一个月一封、哪天随机;默认关)' },
  { key: 'companion.atelier_mode', store: 'companion', field: 'atelier_mode',
    type: 'enum', values: ['off', 'private', 'share'], writable: true, effect: 'next-tick',
    description: 'CC 画室模式：off 关闭；private 只保存在本机；share 允许后续分享（默认 off）' },
]

const TRUE_WORDS = new Set(['on', 'true', '1', 'yes', '开', '是'])
const FALSE_WORDS = new Set(['off', 'false', '0', 'no', '关', '否'])

export interface ConfigSurfaceRow {
  key: string
  value: string | boolean | number | null
  type: 'string' | 'boolean' | 'enum' | 'number'
  values?: readonly string[]
  writable: boolean
  effect: ConfigEffect
  description: string
}

export function readConfigSurface(stateDir: string): ConfigSurfaceRow[] {
  const agent = loadAgentConfig(stateDir)
  const companion = loadCompanionConfig(stateDir)
  return CONFIG_SURFACE.map((s) => {
    const raw = s.store === 'agent'
      ? (agent as unknown as Record<string, unknown>)[s.field as string]
      : (companion as unknown as Record<string, unknown>)[s.field as string]
    const value = raw === undefined || raw === null
      ? null
      : s.fromStored ? s.fromStored(raw) : (typeof raw === 'boolean' ? raw : String(raw))
    return {
      key: s.key, value, type: s.type,
      ...(s.values ? { values: s.values } : {}),
      writable: s.writable, effect: s.effect, description: s.description,
    }
  })
}

export type WriteConfigResult =
  | { ok: true; key: string; effect: ConfigEffect; previous: string | boolean | null }
  | { ok: false; error: 'unknown_key' | 'read_only_key' | 'invalid_value'; detail?: string }

export async function writeConfigKey(
  stateDir: string,
  key: string,
  value: unknown,
): Promise<WriteConfigResult> {
  const spec = CONFIG_SURFACE.find((s) => s.key === key)
  if (!spec) return { ok: false, error: 'unknown_key' }
  if (!spec.writable) return { ok: false, error: 'read_only_key' }

  const rawStr = typeof value === 'boolean' ? String(value) : String(value ?? '').trim()
  let coerced: string | boolean | number | null
  if (spec.type === 'boolean') {
    const lower = rawStr.toLowerCase()
    if (TRUE_WORDS.has(lower)) coerced = true
    else if (FALSE_WORDS.has(lower)) coerced = false
    else return { ok: false, error: 'invalid_value', detail: '布尔值请用 on/off/true/false/开/关' }
  } else if (spec.type === 'number') {
    if (rawStr.length === 0) {
      if (!spec.nullable) return { ok: false, error: 'invalid_value', detail: '不能为空' }
      coerced = null   // 清空 → 回到默认(如时区回到跟随系统)
    } else {
      const n = Number(rawStr)
      if (!Number.isInteger(n) || (spec.validate && !spec.validate(rawStr))) {
        return { ok: false, error: 'invalid_value', detail: spec.description }
      }
      coerced = n
    }
  } else if (spec.type === 'enum') {
    if (!spec.values!.includes(rawStr)) {
      return { ok: false, error: 'invalid_value', detail: `可选值: ${spec.values!.join(' | ')}` }
    }
    coerced = spec.autoClears && rawStr === 'auto' ? null : rawStr
  } else if (spec.toStored) {
    // list-shaped string keys: empty / all ⇒ 回缺省(删字段)
    if (spec.key === 'disabled_providers' && rawStr.toLowerCase() === 'all') return { ok: false, error: 'invalid_value', detail: '不能全停:至少要留默认 provider' }
    if (rawStr.length === 0 || rawStr.toLowerCase() === 'all') coerced = null
    else if (rawStr.toLowerCase() === 'none') coerced = [] as never
    else {
      if (spec.validate && !spec.validate(rawStr)) return { ok: false, error: 'invalid_value', detail: spec.description }
      coerced = spec.toStored(rawStr) as never
    }
  } else {
    if (rawStr.length === 0) return { ok: false, error: 'invalid_value', detail: '不能为空' }
    if (spec.validate && !spec.validate(rawStr)) {
      return { ok: false, error: 'invalid_value', detail: spec.description }
    }
    coerced = rawStr
  }

  if (spec.store === 'agent') {
    const cfg = loadAgentConfig(stateDir)
    // 默认 provider 和停用名单不能打架(两边都从这里写)
    if (spec.key === 'disabled_providers' && Array.isArray(coerced) && (coerced as string[]).includes(cfg.provider)) {
      return { ok: false, error: 'invalid_value', detail: `${cfg.provider} 是默认 provider,先把默认换成别家再停用它` }
    }
    if (spec.key === 'provider' && cfg.disabled_providers?.includes(String(coerced))) {
      return { ok: false, error: 'invalid_value', detail: `${String(coerced)} 在这台停用了,先从 disabled_providers 里去掉` }
    }
    const previous = (cfg as unknown as Record<string, unknown>)[spec.field as string]
    // null = 清回缺省:删掉字段而不是写 null(zod 里多数字段是 optional 不是
    // nullable,写 null 下次 load 会被丢掉,但 JSON 里留个 null 只会误导人)。
    const next = { ...(spec.key === 'provider' ? migrateLegacyModel(cfg) : cfg) } as Record<string, unknown>
    if (coerced === null) delete next[spec.field as string]
    else next[spec.field as string] = coerced
    saveAgentConfig(stateDir, next as unknown as AgentConfig)
    return { ok: true, key, effect: spec.effect, previous: spec.fromStored && previous != null ? spec.fromStored(previous) : normalizePrev(previous) }
  }
  const cfg = loadCompanionConfig(stateDir)
  const previous = (cfg as unknown as Record<string, unknown>)[spec.field as string]
  await saveCompanionConfig(stateDir, { ...cfg, [spec.field]: coerced } as CompanionConfig)
  return { ok: true, key, effect: spec.effect, previous: normalizePrev(previous) }
}

function normalizePrev(v: unknown): string | boolean | null {
  if (v === undefined || v === null) return null
  return typeof v === 'boolean' ? v : String(v)
}
