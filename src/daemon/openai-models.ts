/**
 * `/api list` 的模型发现:打 OpenAI 兼容网关的 GET {base}/models,拿回它
 * 现在挂着的模型名。主人那份 llm-public-key.txt 一周一改(上架/下架/改名/
 * 大小写陷阱),靠记是记不住的 —— 问网关本人。
 *
 * 只在主人发 `/api list`、或打开模型菜单时拨(用户主动触发,不是后台外呼 —— 与 llm-health
 * 的「绝不自动外呼」同一条纪律);60s 内重复问走缓存。拨不通不抛,返回
 * error 字符串,列表照样把别名和当前钉的显示出来。
 */

import type { AgentModelCatalog } from '../ports/agent-provider'

export interface OpenaiModelsResult {
  models: string[]
  /** 人话错误(网关不通 / 401 / 返回形状不对);有它时 models 为 []。 */
  error?: string
  fromCache?: boolean
}

export interface OpenaiModelsDeps {
  baseUrl: () => string | undefined
  apiKey: () => string | undefined
  fetchFn?: typeof fetch
  now?: () => number
  timeoutMs?: number
  cacheMs?: number
}

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_CACHE_MS = 60_000

/** 网关的 /models 形状:OpenAI 标准是 {data:[{id}]};LiteLLM 也是;个别
 *  网关直接给 {models:[...]} 或 string[]。三种都认,其他算「形状不对」。 */
export function parseModelsBody(body: unknown): string[] | null {
  const pick = (arr: unknown): string[] | null => {
    if (!Array.isArray(arr)) return null
    const out: string[] = []
    for (const it of arr) {
      if (typeof it === 'string') out.push(it)
      else if (it && typeof it === 'object' && typeof (it as { id?: unknown }).id === 'string') out.push((it as { id: string }).id)
    }
    return out
  }
  if (Array.isArray(body)) return pick(body)
  if (body && typeof body === 'object') {
    const o = body as { data?: unknown; models?: unknown }
    return pick(o.data) ?? pick(o.models)
  }
  return null
}

export function makeOpenaiModels(deps: OpenaiModelsDeps): { list(): Promise<OpenaiModelsResult> } {
  const fetchFn = deps.fetchFn ?? fetch
  const now = deps.now ?? Date.now
  let cache: { at: number; base: string; models: string[] } | null = null

  return {
    async list() {
      const base = deps.baseUrl()
      const key = deps.apiKey()
      if (!base) return { models: [], error: '还没配 openaiBaseUrl' }
      if (!key) return { models: [], error: 'WECHAT_OPENAI_API_KEY 没配(daemon.env),配完要重启' }
      if (cache && cache.base === base && now() - cache.at < (deps.cacheMs ?? DEFAULT_CACHE_MS)) {
        return { models: cache.models, fromCache: true }
      }
      const url = base.replace(/\/+$/, '') + '/models'
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      try {
        const res = await fetchFn(url, { headers: { authorization: `Bearer ${key}` }, signal: ctrl.signal })
        if (!res.ok) {
          return { models: [], error: res.status === 401 || res.status === 403 ? `网关拒绝了这把 key(HTTP ${res.status})` : `网关 HTTP ${res.status}` }
        }
        const parsed = parseModelsBody(await res.json().catch(() => null))
        if (!parsed) return { models: [], error: '网关返回的不是模型列表' }
        const models = Array.from(new Set(parsed)).sort((a, b) => a.localeCompare(b))
        cache = { at: now(), base, models }
        return { models }
      } catch (err) {
        // key 里混进了非法字符时,fetch 的报错会把整个请求头念出来 —— 先抹掉再往外给。
        const msg = (err instanceof Error ? err.message : String(err)).split(key).join('***')
        return { models: [], error: ctrl.signal.aborted ? '网关没在 5 秒内回话' : `连不上网关:${msg}` }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/** 对话能钉的模型名(同 routes-owner-chat-model.ts);网关报出来却钉不上的不列。 */
const PINNABLE = /^[A-Za-z0-9._/:[\]-]{1,120}$/
/** 经中继的一帧装得下、菜单也翻得完。 */
const MAX_MODELS = 500

/**
 * 网关的模型目录(执行者的 `modelCatalog`):网关自己报的 + 主人配过别名的。设置、手机、桌面聊天框读的都是它。
 * 网关不通时还有别名就给别名;一个都没有 ⇒ 抛固定的码 —— 原因可能带着地址,不往界面和日志里带。
 */
export async function openaiModelCatalog(d: {
  list: () => Promise<OpenaiModelsResult>
  config: () => { openaiModel?: string; openaiAliases?: Record<string, string> }
}): Promise<AgentModelCatalog> {
  const { openaiModel, openaiAliases = {} } = d.config()
  const aliases = new Map<string, string[]>()
  for (const [alias, id] of Object.entries(openaiAliases)) aliases.set(id, [...(aliases.get(id) ?? []), alias])
  const offered = (await d.list()).models
  const ids = [...new Set([...aliases.keys(), ...offered])].filter(id => PINNABLE.test(id)).slice(0, MAX_MODELS)
  if (!ids.length) throw new Error('model_catalog_unavailable')
  return {
    source: 'native',
    models: ids.map(id => ({ id, displayName: id, reasoningEfforts: [], ...(aliases.has(id) ? { description: `别名 ${aliases.get(id)!.join('、')}` } : {}) })),
    ...(openaiModel ? { defaultModel: openaiModel } : {}),
  }
}
