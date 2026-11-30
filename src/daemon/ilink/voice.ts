/**
 * Voice sub-adapter — TTS synthesis, config, and voice-reply delivery.
 *
 * Lives in its own module so when v1.2 Task 3 splits MCP servers, the
 * wechat-voice MCP can depend on this module directly instead of re-
 * importing the full ilink-glue surface.
 *
 * 架构终态 A6:这是窄口 `WechatVoice`(src/ports/wechat.ts,容器里叫 `wechat.voice`)的实现。留在 ilink 里,
 * 因为 replyVoice 要 ilink 的 context_token、账号路由和媒体上传;别的模块只经那一口拿它。
 */
import { assertCallAllowed, decideCall, unprotectedMessage, type CallTarget, type NetworkGate } from '../../lib/network-gate'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import type { WechatVoice } from '../../ports/wechat'
import { buildMediaItemFromFile } from '../media'
import { ilinkSendMessage } from '../../lib/ilink'
import { log } from '../../lib/log'
// 合成器(通义 / 自建网关)和语音配置是语音功能的(src/features/voice);这里只管把合成好的那段经 ilink 发出去。
import { loadVoiceConfig, saveVoiceConfig, makeHttpTTSProvider, makeQwenProvider, type VoiceConfig, type TTSProvider } from '../../features/voice'
import { loadSTTConfig, saveSTTConfig, type STTConfig } from '../stt/stt-config'
import { makeHttpSTTProvider } from '../stt/http-stt'
import type { STTProvider } from '../stt/types'
import type { IlinkContext } from './context'

function providerFromConfig(cfg: VoiceConfig): TTSProvider {
  if (cfg.provider === 'http_tts') {
    return makeHttpTTSProvider({
      baseUrl: cfg.base_url,
      model: cfg.model,
      apiKey: cfg.api_key,
      defaultVoice: cfg.default_voice,
    })
  }
  return makeQwenProvider({ apiKey: cfg.api_key })
}

function sttProviderFromConfig(cfg: STTConfig): STTProvider {
  return makeHttpSTTProvider({ baseUrl: cfg.base_url, model: cfg.model, apiKey: cfg.api_key })
}

export function makeVoice(ctx: IlinkContext): WechatVoice {
  const { stateDir, ctxStore, resolveAccount, assertChatRoutable } = ctx

  return {
    async synthesizeSpeech(text) {
      const cfg = loadVoiceConfig(stateDir)
      if (!cfg) throw new Error('no_voice_config')
      const provider = providerFromConfig(cfg)
      const { audio, mimeType } = await provider.synth(
        text,
        cfg.default_voice ?? (cfg.provider === 'qwen' ? 'Cherry' : 'default'),
      )
      return { audio, mime: mimeType }
    },

    async replyVoice(chatId, text) {
      const cfg = loadVoiceConfig(stateDir)
      if (!cfg) return { ok: false as const, reason: 'not_configured' }
      // Fail fast before spending TTS synthesis time / CDN upload bandwidth
      // on a chat we won't be able to deliver to.
      try { assertChatRoutable(chatId) } catch (err) {
        const errmsg = err instanceof Error ? err.message : String(err)
        log('VOICE', `replyVoice REJECTED chat=${chatId}: ${errmsg}`)
        return { ok: false as const, reason: errmsg }
      }
      try {
        const provider = providerFromConfig(cfg)
        const { audio, mimeType } = await provider.synth(
          text,
          cfg.default_voice ?? (cfg.provider === 'qwen' ? 'Cherry' : 'default'),
        )
        const tmpDir = join(stateDir, 'tts-tmp')
        mkdirSync(tmpDir, { recursive: true })
        const ext = /wav/i.test(mimeType) ? '.wav' : '.mp3'
        // 带随机后缀:两个 chat 同一毫秒合成完会撞同名,后一个覆盖前一个、先结束的 finally 又把它删了
        // —— 一边发送失败,另一边可能收到别人的语音。
        const tmpPath = join(tmpDir, `reply-${Date.now()}-${process.pid}-${randomBytes(4).toString('hex')}${ext}`)
        writeFileSync(tmpPath, audio)
        try {
          const acct = resolveAccount(chatId)
          // Voice bubble path (voice_item, encode_type=7) is silently dropped
          // by the WeChat client — confirmed 2026-04-23 Spike 4 4-config
          // sweep; openclaw-weixin has VoiceItem types but no sendVoice;
          // openclaw/#56225 open. Until Tencent ships sendVoice, always send
          // as a file attachment so the user at least receives a playable
          // WAV/MP3. buildVoiceItemFromWav kept in media.ts for forward-
          // enablement.
          const ctxToken = ctxStore.get(chatId)
          if (!ctxToken) {
            // Mirror the send-reply.ts guard added in PR B — voice's
            // ilink/sendmessage will fail server-side without
            // context_token, but with a generic "errcode" the user
            // can't decode. Surface the actionable hint instead, AND
            // skip the CDN upload (~50-100ms wasted otherwise).
            log('VOICE', `replyVoice REJECTED chat=${chatId}: no context_token cached — user must send a fresh message`)
            return { ok: false as const, reason: 'error' }
          }
          const item = await buildMediaItemFromFile(tmpPath, chatId, acct.baseUrl, acct.token, stateDir)
          await ilinkSendMessage(acct.baseUrl, acct.token, {
            to_user_id: chatId,
            message_type: 2,
            message_state: 2,
            item_list: [item],
            context_token: ctxToken,
          })
          const msgId = `v-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
          log('VOICE', `replyVoice sent chat=${chatId} chars=${text.length} bytes=${audio.length}`)
          return { ok: true as const, msgId }
        } finally {
          try { unlinkSync(tmpPath) } catch { /* best-effort */ }
        }
      } catch (err) {
        const errmsg = err instanceof Error ? err.message : String(err)
        log('VOICE', `replyVoice FAILED chat=${chatId}: ${errmsg}`)
        const reason = /5\d\d/.test(errmsg) ? 'transient' : 'error'
        return { ok: false as const, reason }
      }
    },

    async saveConfig(input) {
      if (input.provider === 'http_tts') {
        if (!input.base_url || !input.model) {
          return { ok: false as const, reason: 'invalid', detail: 'http_tts needs base_url + model' }
        }
      } else {
        if (!input.api_key) {
          return { ok: false as const, reason: 'invalid', detail: 'qwen needs api_key' }
        }
      }
      const cfg: VoiceConfig = input.provider === 'http_tts'
        ? {
            provider: 'http_tts',
            base_url: input.base_url!,
            model: input.model!,
            api_key: input.api_key,
            default_voice: input.default_voice,
            saved_at: new Date().toISOString(),
          }
        : {
            provider: 'qwen',
            api_key: input.api_key!,
            default_voice: input.default_voice,
            saved_at: new Date().toISOString(),
          }
      const provider = providerFromConfig(cfg)
      const started = Date.now()
      const test = await provider.test()
      if (!test.ok) {
        return { ok: false as const, reason: test.reason, detail: test.detail }
      }
      await saveVoiceConfig(stateDir, cfg)
      return {
        ok: true as const,
        tested_ms: Date.now() - started,
        provider: input.provider,
        default_voice: input.default_voice ?? (input.provider === 'qwen' ? 'Cherry' : 'default'),
      }
    },

    configStatus() {
      const cfg = loadVoiceConfig(stateDir)
      if (!cfg) return { configured: false as const }
      return {
        configured: true as const,
        provider: cfg.provider,
        default_voice: cfg.default_voice ?? (cfg.provider === 'qwen' ? 'Cherry' : 'default'),
        base_url: cfg.provider === 'http_tts' ? cfg.base_url : undefined,
        model: cfg.provider === 'http_tts' ? cfg.model : undefined,
        saved_at: cfg.saved_at,
      }
    },

    async transcribe(audio, mime) {
      const cfg = loadSTTConfig(stateDir)
      if (!cfg) throw new Error('no_stt_config')
      return sttProviderFromConfig(cfg).transcribe(audio, mime)
    },

    async saveSTTConfig(input) {
      const base_url = typeof input.base_url === 'string' ? input.base_url.trim() : ''
      const model = typeof input.model === 'string' ? input.model.trim() : ''
      if (base_url.length < 5) return { ok: false as const, reason: 'base_url required' }
      if (model.length === 0) return { ok: false as const, reason: 'model required' }
      const provider = makeHttpSTTProvider({ baseUrl: base_url, model, apiKey: input.api_key })
      const started = Date.now()
      const t = await provider.test()
      if (!t.ok) return { ok: false as const, reason: t.reason, detail: t.detail }
      saveSTTConfig(stateDir, {
        provider: 'http_stt', base_url, model,
        api_key: typeof input.api_key === 'string' && input.api_key.length > 0 ? input.api_key : undefined,
        saved_at: new Date().toISOString(),
      })
      log('STT', `config saved base_url=${base_url} model=${model}`)
      return { ok: true as const, tested_ms: Date.now() - started, base_url, model }
    },

    sttStatus() {
      const cfg = loadSTTConfig(stateDir)
      if (!cfg) return { configured: false as const }
      return { configured: true as const, provider: 'http_stt' as const, base_url: cfg.base_url, model: cfg.model, saved_at: cfg.saved_at }
    },
  }
}

/** 通义 TTS(qwen provider)走的端点 —— 国内 DashScope。 */
const QWEN_TTS_BASE_URL = 'https://dashscope.aliyuncs.com'

/**
 * 网络闸门包装(守护 v2)。语音合成 / 识别要把内容送出本机,按**这一次连到哪**分类:通义
 * DashScope(国内)、主人自建网关、局域网都不需要保护,照常;只有连到需要保护的端点(海外官方、
 * 或 guard.json 纳入的自定义网关)且网络不安全时才不出门。只读的 configStatus / sttStatus 不拦。
 */
export function gateVoice(inner: WechatVoice, gate: NetworkGate | undefined): WechatVoice {
  if (!gate) return inner
  const ttsTarget = (provider: string | undefined, baseUrl: string | undefined): CallTarget =>
    ({ provider: 'voice', baseUrl: provider === 'http_tts' ? (baseUrl ?? null) : QWEN_TTS_BASE_URL, purpose: 'voice' })
  // 没配置 ⇒ null:什么都不会出门,交给 inner 自己报 not_configured / no_stt_config。
  const currentTts = (): CallTarget | null => {
    const st = inner.configStatus() as { configured: boolean; provider?: string; base_url?: string }
    return st.configured ? ttsTarget(st.provider, st.base_url) : null
  }
  const currentStt = (): CallTarget | null => {
    const st = (inner.sttStatus?.() ?? { configured: false }) as { configured: boolean; base_url?: string }
    return st.configured ? { provider: 'voice', baseUrl: st.base_url ?? null, purpose: 'voice' } : null
  }
  const refused = async (t: CallTarget | null): Promise<string | null> => {
    if (!t) return null
    const d = await decideCall(gate, t)
    return d.allowed ? null : unprotectedMessage(d.verdict!, `语音(${d.cls.label})`)
  }
  return {
    ...inner,
    async replyVoice(chatId, text) {
      const why = await refused(currentTts())
      if (why) { log('VOICE', `replyVoice skipped chat=${chatId}: network unprotected`); return { ok: false as const, reason: why } }
      return inner.replyVoice(chatId, text)
    },
    async synthesizeSpeech(text) {
      const t = currentTts()
      if (t) await assertCallAllowed(gate, t)
      return inner.synthesizeSpeech(text)
    },
    async saveConfig(input) {
      const why = await refused(ttsTarget(input.provider, input.base_url))
      if (why) return { ok: false as const, reason: 'network_unprotected', detail: why }
      return inner.saveConfig(input)
    },
    ...(inner.transcribe ? { async transcribe(audio: Buffer, mime: string) { const t = currentStt(); if (t) await assertCallAllowed(gate, t); return inner.transcribe!(audio, mime) } } : {}),
    ...(inner.saveSTTConfig ? { async saveSTTConfig(input: Parameters<NonNullable<WechatVoice['saveSTTConfig']>>[0]) {
      const why = await refused({ provider: 'voice', baseUrl: input.base_url ?? null, purpose: 'voice' })
      if (why) return { ok: false as const, reason: 'network_unprotected', detail: why }
      return inner.saveSTTConfig!(input)
    } } : {}),
  }
}
