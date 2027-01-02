import { describe, it, expect } from 'vitest'
import { REQUEST_SCHEMAS, RESPONSE_SCHEMAS } from './schema'
import {
  HealthResponse,
  AtelierShareRequest, AtelierShareResponse,
  MemoryReadRequest, MemoryReadResponse,
  MemoryWriteRequest, MemoryWriteResponse,
  MemoryListQuery, MemoryListResponse,
  ProjectsListResponse,
  ProjectsSwitchRequest, ProjectsSwitchResponse,
  ProjectsAddRequest, ProjectsAddResponse,
  ProjectsRemoveRequest, ProjectsRemoveResponse,
  UserSetNameRequest, UserSetNameResponse,
  SharePageRequest, SharePageResponse,
  ShareResurfaceRequest, ShareResurfaceResponse,
  VoiceStatusResponse,
  VoiceSaveConfigRequest, VoiceSaveConfigResponse,
  CompanionStatusResponse,
  CompanionEnableResponse,
  CompanionDisableResponse,
  CompanionSnoozeRequest, CompanionSnoozeResponse,
  WechatReplyRequest, WechatReplyResponse,
  WechatReplyVoiceRequest, WechatReplyVoiceResponse,
  WechatSendFileRequest, WechatSendFileResponse,
  WechatEditMessageRequest, WechatEditMessageResponse,
  WechatBroadcastRequest, WechatBroadcastResponse,
  DelegateRequest, DelegateResponse,
  ConversationSetModeRequest, ConversationSetModeResponse,
  ReminderScheduleRequest,
} from './schema'

// ── health ──────────────────────────────────────────────────────────────────

describe('HealthResponse', () => {
  it('accepts valid response', () => {
    expect(HealthResponse.safeParse({ ok: true, daemon_pid: 12345 }).success).toBe(true)
  })
  it('rejects missing daemon_pid', () => {
    expect(HealthResponse.safeParse({ ok: true }).success).toBe(false)
  })
  it('HealthResponse accepts the outbound sibling field and stays optional', () => {
    expect(HealthResponse.safeParse({ ok: true, daemon_pid: 1 }).success).toBe(true)
    expect(HealthResponse.safeParse({ ok: true, daemon_pid: 1, outbound: {
      state: 'degraded', consecutive_failures: 3, last_ok_at: null, last_error: 'errcode=-2: prepare failed',
    } }).success).toBe(true)
    expect(HealthResponse.safeParse({ ok: true, daemon_pid: 1, outbound: { state: 'weird' } }).success).toBe(false)
  })
})

describe('AtelierShareRequest', () => {
  it('accepts reviewed copy or an explicit image-only choice', () => {
    expect(AtelierShareRequest.safeParse({ id: 'work-1', background: null }).success).toBe(true)
    expect(AtelierShareRequest.safeParse({ id: 'work-1', background: {
      title: '潮线', origin: '我想留住退潮后的安静。', approach: '用树枝画。',
    } }).success).toBe(true)
  })
  it('rejects traversal ids and incomplete included background', () => {
    expect(AtelierShareRequest.safeParse({ id: '../work', background: null }).success).toBe(false)
    expect(AtelierShareRequest.safeParse({ id: 'work-1', background: { title: '潮线', origin: '', approach: '树枝' } }).success).toBe(false)
  })
  it('accepts success with a partial-send warning', () => {
    expect(AtelierShareResponse.safeParse({ ok: true, shared_at: '2026-09-03T00:00:00Z', background_sent: false, warning: 'background_send_failed' }).success).toBe(true)
  })
})

// ── memory/read ──────────────────────────────────────────────────────────────

describe('MemoryReadRequest', () => {
  it('accepts { path }', () => {
    expect(MemoryReadRequest.safeParse({ path: 'foo/bar.md' }).success).toBe(true)
  })
  it('rejects missing path', () => {
    expect(MemoryReadRequest.safeParse({}).success).toBe(false)
  })
})

describe('MemoryReadResponse', () => {
  it('accepts exists=false', () => {
    expect(MemoryReadResponse.safeParse({ exists: false }).success).toBe(true)
  })
  it('accepts exists=true with content', () => {
    expect(MemoryReadResponse.safeParse({ exists: true, content: 'hi' }).success).toBe(true)
  })
  it('accepts error variant', () => {
    expect(MemoryReadResponse.safeParse({ error: 'ENOENT' }).success).toBe(true)
  })
})

// ── memory/write ─────────────────────────────────────────────────────────────

describe('MemoryWriteRequest', () => {
  it('accepts { path, content }', () => {
    expect(MemoryWriteRequest.safeParse({ path: 'a.md', content: 'b' }).success).toBe(true)
  })
  it('rejects missing content', () => {
    expect(MemoryWriteRequest.safeParse({ path: 'a.md' }).success).toBe(false)
  })
})

describe('MemoryWriteResponse', () => {
  it('accepts ok=true', () => {
    expect(MemoryWriteResponse.safeParse({ ok: true }).success).toBe(true)
  })
  it('accepts ok=false with error', () => {
    expect(MemoryWriteResponse.safeParse({ ok: false, error: 'EACCES' }).success).toBe(true)
  })
})

// ── memory/list ──────────────────────────────────────────────────────────────

describe('MemoryListQuery', () => {
  it('accepts empty query', () => {
    expect(MemoryListQuery.safeParse({}).success).toBe(true)
  })
  it('accepts { dir }', () => {
    expect(MemoryListQuery.safeParse({ dir: 'sub' }).success).toBe(true)
  })
})

describe('MemoryListResponse', () => {
  it('accepts file array', () => {
    expect(MemoryListResponse.safeParse({ files: ['a.md', 'b.md'] }).success).toBe(true)
  })
  it('accepts error variant', () => {
    expect(MemoryListResponse.safeParse({ error: 'EBADF' }).success).toBe(true)
  })
})

// ── GET /v1/projects/list ────────────────────────────────────────────────────

describe('ProjectsListResponse', () => {
  it('accepts an empty array', () => {
    expect(ProjectsListResponse.safeParse([]).success).toBe(true)
  })
  it('accepts an array with items', () => {
    expect(ProjectsListResponse.safeParse([{ alias: 'foo', path: '/tmp', current: false }]).success).toBe(true)
  })
})

// ── POST /v1/projects/switch ─────────────────────────────────────────────────

describe('ProjectsSwitchRequest', () => {
  it('accepts { alias }', () => {
    expect(ProjectsSwitchRequest.safeParse({ alias: 'foo' }).success).toBe(true)
  })
  it('rejects missing alias', () => {
    expect(ProjectsSwitchRequest.safeParse({}).success).toBe(false)
  })
})

describe('ProjectsSwitchResponse', () => {
  it('accepts ok=true with path', () => {
    expect(ProjectsSwitchResponse.safeParse({ ok: true, path: '/tmp/proj' }).success).toBe(true)
  })
  it('accepts ok=false with reason', () => {
    expect(ProjectsSwitchResponse.safeParse({ ok: false, reason: 'not found' }).success).toBe(true)
  })
})

// ── POST /v1/projects/add ────────────────────────────────────────────────────

describe('ProjectsAddRequest', () => {
  it('accepts { alias, path }', () => {
    expect(ProjectsAddRequest.safeParse({ alias: 'foo', path: '/tmp' }).success).toBe(true)
  })
  it('rejects missing path', () => {
    expect(ProjectsAddRequest.safeParse({ alias: 'foo' }).success).toBe(false)
  })
})

describe('ProjectsAddResponse', () => {
  it('accepts ok=true', () => {
    expect(ProjectsAddResponse.safeParse({ ok: true }).success).toBe(true)
  })
  it('accepts ok=false with error', () => {
    expect(ProjectsAddResponse.safeParse({ ok: false, error: 'duplicate' }).success).toBe(true)
  })
})

// ── POST /v1/projects/remove ─────────────────────────────────────────────────

describe('ProjectsRemoveRequest', () => {
  it('accepts { alias }', () => {
    expect(ProjectsRemoveRequest.safeParse({ alias: 'foo' }).success).toBe(true)
  })
  it('rejects missing alias', () => {
    expect(ProjectsRemoveRequest.safeParse({}).success).toBe(false)
  })
})

describe('ProjectsRemoveResponse', () => {
  it('accepts ok=true', () => {
    expect(ProjectsRemoveResponse.safeParse({ ok: true }).success).toBe(true)
  })
  it('accepts ok=false with error', () => {
    expect(ProjectsRemoveResponse.safeParse({ ok: false, error: 'not found' }).success).toBe(true)
  })
})

// ── POST /v1/user/set_name ───────────────────────────────────────────────────

describe('UserSetNameRequest', () => {
  it('accepts snake_case chat_id', () => {
    expect(UserSetNameRequest.safeParse({ chat_id: 'abc', name: 'Alice' }).success).toBe(true)
  })
  it('rejects camelCase chatId (missing chat_id)', () => {
    expect(UserSetNameRequest.safeParse({ chatId: 'abc', name: 'Alice' }).success).toBe(false)
  })
})

describe('UserSetNameResponse', () => {
  it('accepts ok=true', () => {
    expect(UserSetNameResponse.safeParse({ ok: true }).success).toBe(true)
  })
  it('accepts ok=false with error', () => {
    expect(UserSetNameResponse.safeParse({ ok: false, error: 'failed' }).success).toBe(true)
  })
})

// ── POST /v1/share/page ──────────────────────────────────────────────────────

describe('SharePageRequest', () => {
  it('accepts title + content only', () => {
    expect(SharePageRequest.safeParse({ title: 'T', content: 'C' }).success).toBe(true)
  })
  it('accepts all optional fields', () => {
    expect(SharePageRequest.safeParse({
      title: 'T', content: 'C',
      needs_approval: true, chat_id: 'abc', account_id: 'acct',
    }).success).toBe(true)
  })
  it('rejects missing title', () => {
    expect(SharePageRequest.safeParse({ content: 'C' }).success).toBe(false)
  })
})

describe('SharePageResponse', () => {
  it('accepts url + slug on success', () => {
    expect(SharePageResponse.safeParse({ url: 'https://x.com/s/abc', slug: 'abc' }).success).toBe(true)
  })
  it('accepts ok=false with error', () => {
    expect(SharePageResponse.safeParse({ ok: false, error: 'share failed' }).success).toBe(true)
  })
})

// ── POST /v1/share/resurface ─────────────────────────────────────────────────

describe('ShareResurfaceRequest', () => {
  it('accepts slug', () => {
    expect(ShareResurfaceRequest.safeParse({ slug: 'foo' }).success).toBe(true)
  })
  it('accepts title_fragment', () => {
    expect(ShareResurfaceRequest.safeParse({ title_fragment: 'foo' }).success).toBe(true)
  })
  it('accepts empty object (server returns not-found)', () => {
    expect(ShareResurfaceRequest.safeParse({}).success).toBe(true)
  })
})

describe('ShareResurfaceResponse', () => {
  it('accepts url + slug on success', () => {
    expect(ShareResurfaceResponse.safeParse({ url: 'https://x.com/s/abc', slug: 'abc' }).success).toBe(true)
  })
  it('accepts ok=false reason=not found', () => {
    expect(ShareResurfaceResponse.safeParse({ ok: false, reason: 'not found' }).success).toBe(true)
  })
  it('accepts ok=false with generic error', () => {
    expect(ShareResurfaceResponse.safeParse({ ok: false, error: 'db error' }).success).toBe(true)
  })
})

// ── GET /v1/voice/status ─────────────────────────────────────────────────────

describe('VoiceStatusResponse', () => {
  it('accepts configured=false', () => {
    expect(VoiceStatusResponse.safeParse({ configured: false }).success).toBe(true)
  })
  it('accepts configured=true with full fields', () => {
    expect(VoiceStatusResponse.safeParse({
      configured: true,
      provider: 'http_tts',
      default_voice: 'zh-CN-XiaoxiaoNeural',
      saved_at: '2026-05-07T10:00:00Z',
    }).success).toBe(true)
  })
  it('accepts configured=true with optional base_url + model', () => {
    expect(VoiceStatusResponse.safeParse({
      configured: true,
      provider: 'qwen',
      default_voice: 'qwen-voice',
      base_url: 'https://api.qwen.com',
      model: 'qwen-tts-v1',
      saved_at: '2026-05-07T10:00:00Z',
    }).success).toBe(true)
  })
})

// ── POST /v1/voice/save_config ───────────────────────────────────────────────

describe('VoiceSaveConfigRequest', () => {
  it('accepts http_tts provider', () => {
    expect(VoiceSaveConfigRequest.safeParse({ provider: 'http_tts' }).success).toBe(true)
  })
  it('accepts qwen provider with api_key', () => {
    expect(VoiceSaveConfigRequest.safeParse({ provider: 'qwen', api_key: 'sk-x' }).success).toBe(true)
  })
  it('rejects unknown provider', () => {
    expect(VoiceSaveConfigRequest.safeParse({ provider: 'foo' }).success).toBe(false)
  })
})

describe('VoiceSaveConfigResponse', () => {
  it('accepts ok=true with tested_ms + provider + default_voice', () => {
    expect(VoiceSaveConfigResponse.safeParse({
      ok: true, tested_ms: 120, provider: 'http_tts', default_voice: 'zh-CN-XiaoxiaoNeural',
    }).success).toBe(true)
  })
  it('accepts ok=false with reason', () => {
    expect(VoiceSaveConfigResponse.safeParse({ ok: false, reason: 'bad_url' }).success).toBe(true)
  })
  it('accepts ok=false reason=unexpected_error with detail', () => {
    expect(VoiceSaveConfigResponse.safeParse({
      ok: false, reason: 'unexpected_error', detail: 'ECONNREFUSED',
    }).success).toBe(true)
  })
})

// ── GET /v1/companion/status ─────────────────────────────────────────────────

describe('CompanionStatusResponse', () => {
  it('accepts enabled=false with nulls', () => {
    expect(CompanionStatusResponse.safeParse({
      enabled: false,
      timezone: 'Asia/Shanghai',
      default_chat_id: null,
      snooze_until: null,
      import_local_history: false,
    }).success).toBe(true)
  })
  it('accepts enabled=true with snooze', () => {
    expect(CompanionStatusResponse.safeParse({
      enabled: true,
      timezone: 'Asia/Shanghai',
      default_chat_id: 'abc123',
      snooze_until: '2026-05-07T12:00:00Z',
      import_local_history: true,
    }).success).toBe(true)
  })
})

// ── POST /v1/companion/enable ────────────────────────────────────────────────

describe('CompanionEnableResponse', () => {
  it('accepts ok=true with new config fields', () => {
    expect(CompanionEnableResponse.safeParse({
      ok: true,
      state_dir: '/home/.companion',
      welcome_message: 'Welcome!',
      cost_estimate_note: 'costs ~$0.01/day',
    }).success).toBe(true)
  })
  it('accepts ok=true already_configured', () => {
    expect(CompanionEnableResponse.safeParse({ ok: true, already_configured: true }).success).toBe(true)
  })
  it('accepts ok=false with error (forward-compat)', () => {
    expect(CompanionEnableResponse.safeParse({ ok: false, error: 'failed' }).success).toBe(true)
  })
})

// ── POST /v1/companion/disable ───────────────────────────────────────────────

describe('CompanionDisableResponse', () => {
  it('accepts ok=true enabled=false', () => {
    expect(CompanionDisableResponse.safeParse({ ok: true, enabled: false }).success).toBe(true)
  })
  it('accepts ok=false with error (forward-compat)', () => {
    expect(CompanionDisableResponse.safeParse({ ok: false, error: 'failed' }).success).toBe(true)
  })
})

// ── POST /v1/companion/snooze ────────────────────────────────────────────────

describe('CompanionSnoozeRequest', () => {
  it('accepts 1 minute', () => {
    expect(CompanionSnoozeRequest.safeParse({ minutes: 1 }).success).toBe(true)
  })
  it('accepts 1440 minutes (24h)', () => {
    expect(CompanionSnoozeRequest.safeParse({ minutes: 1440 }).success).toBe(true)
  })
  it('rejects 0 minutes', () => {
    expect(CompanionSnoozeRequest.safeParse({ minutes: 0 }).success).toBe(false)
  })
  it('rejects > 1440 minutes', () => {
    expect(CompanionSnoozeRequest.safeParse({ minutes: 1441 }).success).toBe(false)
  })
  it('rejects non-integer', () => {
    expect(CompanionSnoozeRequest.safeParse({ minutes: 1.5 }).success).toBe(false)
  })
})

describe('CompanionSnoozeResponse', () => {
  it('accepts ok=true with until timestamp', () => {
    expect(CompanionSnoozeResponse.safeParse({ ok: true, until: '2026-05-07T12:00:00Z' }).success).toBe(true)
  })
  it('accepts ok=false with error (forward-compat)', () => {
    expect(CompanionSnoozeResponse.safeParse({ ok: false, error: 'failed' }).success).toBe(true)
  })
})

// ── POST /v1/wechat/reply ────────────────────────────────────────────────────

describe('WechatReplyRequest', () => {
  it('accepts chat_id + text', () => {
    expect(WechatReplyRequest.safeParse({ chat_id: 'abc', text: 'hi' }).success).toBe(true)
  })
  it('accepts participant_tag', () => {
    expect(WechatReplyRequest.safeParse({ chat_id: 'abc', text: 'hi', participant_tag: 'claude' }).success).toBe(true)
  })
  it('rejects missing chat_id', () => {
    expect(WechatReplyRequest.safeParse({ text: 'hi' }).success).toBe(false)
  })
})

describe('WechatReplyResponse', () => {
  it('accepts ok=true with msg_id', () => {
    expect(WechatReplyResponse.safeParse({ ok: true, msg_id: 'msg123' }).success).toBe(true)
  })
  it('accepts ok=false with error', () => {
    expect(WechatReplyResponse.safeParse({ ok: false, error: 'send failed' }).success).toBe(true)
  })
})

// ── POST /v1/wechat/reply_voice ──────────────────────────────────────────────

describe('WechatReplyVoiceRequest', () => {
  it('accepts text (no schema length cap)', () => {
    expect(WechatReplyVoiceRequest.safeParse({ chat_id: 'abc', text: 'a'.repeat(500) }).success).toBe(true)
    expect(WechatReplyVoiceRequest.safeParse({ chat_id: 'abc', text: 'a'.repeat(501) }).success).toBe(true)
  })
  it('rejects missing chat_id', () => {
    expect(WechatReplyVoiceRequest.safeParse({ text: 'hello' }).success).toBe(false)
  })
})

describe('WechatReplyVoiceResponse', () => {
  it('accepts ok=true with msgId', () => {
    expect(WechatReplyVoiceResponse.safeParse({ ok: true, msgId: 'msg456' }).success).toBe(true)
  })
  it('accepts ok=false reason=too_long', () => {
    expect(WechatReplyVoiceResponse.safeParse({ ok: false, reason: 'too_long', limit: 500 }).success).toBe(true)
  })
  it('accepts ok=false reason=unexpected_error with detail', () => {
    expect(WechatReplyVoiceResponse.safeParse({ ok: false, reason: 'unexpected_error', detail: 'tts crashed' }).success).toBe(true)
  })
})

// ── POST /v1/wechat/send_file ────────────────────────────────────────────────

describe('WechatSendFileRequest', () => {
  it('accepts chat_id + path', () => {
    expect(WechatSendFileRequest.safeParse({ chat_id: 'abc', path: '/tmp/file.pdf' }).success).toBe(true)
  })
  it('rejects missing path', () => {
    expect(WechatSendFileRequest.safeParse({ chat_id: 'abc' }).success).toBe(false)
  })
})

describe('WechatSendFileResponse', () => {
  it('accepts ok=true', () => {
    expect(WechatSendFileResponse.safeParse({ ok: true }).success).toBe(true)
  })
  it('accepts ok=false with error', () => {
    expect(WechatSendFileResponse.safeParse({ ok: false, error: 'file not found' }).success).toBe(true)
  })
})

// ── POST /v1/wechat/edit_message ─────────────────────────────────────────────

describe('WechatEditMessageRequest', () => {
  it('accepts chat_id + msg_id + text', () => {
    expect(WechatEditMessageRequest.safeParse({ chat_id: 'abc', msg_id: 'msg1', text: 'edited' }).success).toBe(true)
  })
  it('rejects missing msg_id', () => {
    expect(WechatEditMessageRequest.safeParse({ chat_id: 'abc', text: 'hi' }).success).toBe(false)
  })
})

describe('WechatEditMessageResponse', () => {
  it('accepts ok=true', () => {
    expect(WechatEditMessageResponse.safeParse({ ok: true }).success).toBe(true)
  })
  it('accepts ok=false with error', () => {
    expect(WechatEditMessageResponse.safeParse({ ok: false, error: 'not found' }).success).toBe(true)
  })
})

// ── POST /v1/wechat/broadcast ────────────────────────────────────────────────

describe('WechatBroadcastRequest', () => {
  it('accepts text only', () => {
    expect(WechatBroadcastRequest.safeParse({ text: 'hello all' }).success).toBe(true)
  })
  it('accepts text + account_id', () => {
    expect(WechatBroadcastRequest.safeParse({ text: 'hello all', account_id: 'acct1' }).success).toBe(true)
  })
  it('rejects missing text', () => {
    expect(WechatBroadcastRequest.safeParse({}).success).toBe(false)
  })
})

describe('WechatBroadcastResponse', () => {
  it('accepts ok count + failed count', () => {
    expect(WechatBroadcastResponse.safeParse({ ok: 3, failed: 1 }).success).toBe(true)
  })
  it('accepts ok=false with error', () => {
    expect(WechatBroadcastResponse.safeParse({ ok: false, error: 'ilink down' }).success).toBe(true)
  })
})

// ── POST /v1/delegate ────────────────────────────────────────────────────────

describe('DelegateRequest', () => {
  it('accepts minimal peer + prompt', () => {
    expect(DelegateRequest.safeParse({ peer: 'codex', prompt: 'hi' }).success).toBe(true)
  })
  it('rejects missing peer', () => {
    expect(DelegateRequest.safeParse({ prompt: 'hi' }).success).toBe(false)
  })
  it('accepts cwd absolute path', () => {
    expect(DelegateRequest.safeParse({ peer: 'codex', prompt: 'hi', cwd: '/tmp' }).success).toBe(true)
  })
  it('rejects relative cwd', () => {
    expect(DelegateRequest.safeParse({ peer: 'codex', prompt: 'hi', cwd: 'relative/path' }).success).toBe(false)
  })
  it('accepts all optional fields', () => {
    expect(DelegateRequest.safeParse({
      peer: 'codex', prompt: 'hi', context_summary: 'ctx', cwd: '/home', depth: 0,
    }).success).toBe(true)
  })
})

describe('DelegateResponse', () => {
  it('accepts ok=true with response', () => {
    expect(DelegateResponse.safeParse({ ok: true, response: 'done', num_turns: 3, duration_ms: 1200 }).success).toBe(true)
  })
  it('accepts ok=false with reason', () => {
    expect(DelegateResponse.safeParse({ ok: false, reason: 'peer_unavailable' }).success).toBe(true)
  })
})

// ── POST /v1/conversation/set-mode ──────────────────────────────────────────

describe('ConversationSetModeRequest', () => {
  it('accepts solo mode with provider (chatId camelCase)', () => {
    expect(ConversationSetModeRequest.safeParse({
      chatId: 'abc',
      mode: { kind: 'solo', provider: 'claude' },
    }).success).toBe(true)
  })
  it('accepts parallel mode', () => {
    expect(ConversationSetModeRequest.safeParse({
      chatId: 'abc',
      mode: { kind: 'parallel' },
    }).success).toBe(true)
  })
  it('accepts primary_tool mode', () => {
    expect(ConversationSetModeRequest.safeParse({
      chatId: 'abc',
      mode: { kind: 'primary_tool', primary: 'claude' },
    }).success).toBe(true)
  })
  it('accepts chatroom mode', () => {
    expect(ConversationSetModeRequest.safeParse({
      chatId: 'abc',
      mode: { kind: 'chatroom' },
    }).success).toBe(true)
  })
  it('preserves explicit participants on chatroom mode', () => {
    // Pre-fix the schema omitted `participants` so zod silently stripped
    // the field before the handler saw it — the dashboard's
    // `/v1/conversation/set-mode` with `participants: ['claude','cursor']`
    // landed on the daemon as a bare chatroom and the participant choice
    // was lost.
    const r = ConversationSetModeRequest.safeParse({
      chatId: 'abc',
      mode: { kind: 'chatroom', participants: ['claude', 'cursor'] },
    })
    expect(r.success).toBe(true)
    if (r.success && r.data.mode.kind === 'chatroom') {
      expect(r.data.mode.participants).toEqual(['claude', 'cursor'])
    }
  })
  it('preserves explicit participants on parallel mode', () => {
    const r = ConversationSetModeRequest.safeParse({
      chatId: 'abc',
      mode: { kind: 'parallel', participants: ['claude', 'codex'] },
    })
    expect(r.success).toBe(true)
    if (r.success && r.data.mode.kind === 'parallel') {
      expect(r.data.mode.participants).toEqual(['claude', 'codex'])
    }
  })
  it('rejects unknown mode kind', () => {
    expect(ConversationSetModeRequest.safeParse({
      chatId: 'abc',
      mode: { kind: 'bogus' },
    }).success).toBe(false)
  })
  it('rejects snake_case chat_id (must be chatId)', () => {
    expect(ConversationSetModeRequest.safeParse({
      chat_id: 'abc',
      mode: { kind: 'parallel' },
    }).success).toBe(false)
  })
})

describe('ConversationSetModeResponse', () => {
  it('accepts ok=true', () => {
    expect(ConversationSetModeResponse.safeParse({ ok: true }).success).toBe(true)
  })
  it('accepts error string', () => {
    expect(ConversationSetModeResponse.safeParse({ error: 'chat not found' }).success).toBe(true)
  })
})

// ── reminders ────────────────────────────────────────────────────────────────

describe('ReminderScheduleRequest', () => {
  it('accepts delay_seconds alone', () => {
    expect(ReminderScheduleRequest.safeParse({ chat_id: 'u1', text: 'hi', delay_seconds: 60 }).success).toBe(true)
  })
  it('accepts due_at alone', () => {
    expect(ReminderScheduleRequest.safeParse({ chat_id: 'u1', text: 'hi', due_at: '2026-08-20T10:00:00Z' }).success).toBe(true)
  })
  it('rejects both or neither', () => {
    expect(ReminderScheduleRequest.safeParse({ chat_id: 'u1', text: 'hi' }).success).toBe(false)
    expect(ReminderScheduleRequest.safeParse({ chat_id: 'u1', text: 'hi', due_at: '2026-08-20T10:00:00Z', delay_seconds: 60 }).success).toBe(false)
  })
})

// ── schema lookup tables ─────────────────────────────────────────────────────

describe('schema lookup tables', () => {
  it('REQUEST_SCHEMAS includes notebook writes and tool inputs', () => {
    // + 1 T4 topic open request;其余三个GET由共享query schema在handler校验。
    // 19 original + 4 a2a dashboard routes (preview, install, remove, pause)
    // + 1 a2a server-side test route (Test button) + 1 memory/delete
    // + 1 companion/import-local + 3 plugins (toggle, install, upgrade)
    // + 1 license/activate(+ 8 customer-review routes,2026-10-21 随客户回顾删掉)
    // + 3 reminders (schedule, cancel, list query) + 1 atelier/share
    // + 3 cli hook (event POST, permission POST + GET query; spec 2026-09-09-cli-hook-push)
    // + 1 cli/sessions GET query(终端会话登记处,v76)
    // + 2 cli/hooks install / uninstall(接上终端里的 Claude Code / Codex,2026-10-14)
    // + 2 memory/view、memory/edit(记忆编辑,2026-10-23)
    // + 2 cli/say POST + GET query(terminal_say,2026-10-24)
    // + 1 memory/retractions/restore(收回的话,架构终态 G6)
    // + 1 matter/seen POST (S3c,desktop acknowledgement)
    // + 1 subscribe/presence GET query(桌宠订的 presence 主题,S5)
    // (P4: social/seek's SocialSeekRequest was deleted — the propose/
    // confirm/cancel routes that replaced it are inline-validated, no
    // REQUEST_SCHEMAS entry, per the pair/inbound routes' precedent.)
    expect(Object.keys(REQUEST_SCHEMAS).filter(key => / \/v1\/notebook\//.test(key)).sort()).toEqual([
      'POST /v1/notebook/chat/jot', 'POST /v1/notebook/chat/read', 'POST /v1/notebook/delete', 'POST /v1/notebook/paper', 'POST /v1/notebook/seen',
      'POST /v1/notebook/strike', 'POST /v1/notebook/write',
    ])
    // +6:分享一件事;+2:地方挪 / 收起;+1:地方看过;+1:图上摆放;+1:按方面梳理;+1:桌面日历开关;+1:设置时请求系统权限。
    // +1:小岛订的终端会话主题(GET query,2026-12-14);+1:「这是我用的电脑」开关(POST /v1/hands/own)。
    // +1:回答地方那一行上的问题(POST /v1/places/answer,2026-12-21)。 话题拆开 / 挪文件夹两条。
    // 交给 CC 一个目标那七条随功能删掉(2026-12-25)。
    // +1:记忆逐条纠错(POST /v1/memory/correct,2026-12-25 起桌面也用)。
    // +1:主人另一台电脑报额度读数(POST /v1/quota/readings,2026-12-25)。
    expect(Object.keys(REQUEST_SCHEMAS).length).toBe(88)
  })
  it('RESPONSE_SCHEMAS has one entry per route', () => {
    // F1(架构终态):每一条 /v1 路由都有响应契约 —— 257 条(P3f 补齐手机专用与文件块的 29 条契约;G6 加了收回的话两条,S5 加了 presence 主题一条,P3e-1 / P3e-2 加了 /v1/matter/* 八条 + 七条),与路由表里 /v1 的条数相同。
    // 本机体检新增五条响应契约；记录本与原有响应契约完整保留。分享一件事(主人侧开 / 列 / 撤 / 换档,读和说那段对话)六条。地方看过(坐回来)一条。一件事的图(实验)读取、摆放和梳理各一条。设置时的系统权限(读状态 / 请求)两条。
    // 小岛订的终端会话主题一条(2026-12-14);「这是我用的电脑」开关一条(POST /v1/hands/own)。
    // 回答地方那一行上的问题一条(POST /v1/places/answer,2026-12-21)。 话题拆开 / 挪文件夹两条。
    // 2026-12-25 随功能删掉:交给 CC 一个目标七条;回到某一轮与行评论九条;笔友、心愿、介绍十三条。
    // 报额度读数一条(POST /v1/quota/readings,2026-12-25)。
    // 手机上把还没轮到的那句拿回来一条(POST /v1/matter/owner-chat/take-back,2026-12-28)。
    // 回到一条会话的小卡一条(GET /v1/cli/return,2026-12-26)。
    // 「谁来做」读和改两条(/v1/assignments,2026-12-28)。
    expect(Object.keys(RESPONSE_SCHEMAS).length).toBe(315) // +1:会话的项目开着哪些网页(cli/pages,2027-01-02);-4:旧的插件安装接口;+3:插件市场(plugins/market,2027-01-02); +3:主人开着的 PR(pulls,2027-01-02); +1:会话里贴的图(cli/session-image,2026-12-30); -4:没有调用方的记忆来源、旧小像(2026-12-29); +1:终端会话的小助手(cli/helpers,2026-12-28); +2:CC 眼中的主人与更新(memory/portrait/view · update,2026-12-27)
    expect(Object.keys(RESPONSE_SCHEMAS).filter(key => / \/v1\/account(?:\/|$)/.test(key)).sort()).toEqual([
      'GET /v1/account', 'GET /v1/account/phone-joins', 'POST /v1/account/join', 'POST /v1/account/login',
      'POST /v1/account/login/cancel', 'POST /v1/account/logout', 'POST /v1/account/phone-joins/resolve',
    ])
    expect(Object.keys(RESPONSE_SCHEMAS).filter(key => / \/v1\/notebook(?:\/|$)/.test(key)).sort()).toEqual([
      'GET /v1/notebook', 'GET /v1/notebook/deletions', 'GET /v1/notebook/unseen', 'POST /v1/notebook/chat/jot', 'POST /v1/notebook/chat/read',
      'POST /v1/notebook/delete', 'POST /v1/notebook/paper', 'POST /v1/notebook/seen', 'POST /v1/notebook/strike', 'POST /v1/notebook/write',
    ])
    expect(Object.keys(RESPONSE_SCHEMAS).filter(key => / \/v1\/checkup(?:\/|$)/.test(key)).sort()).toEqual([
      'GET /v1/checkup',
      'POST /v1/checkup/cancel',
      'POST /v1/checkup/estimate',
      'POST /v1/checkup/run',
      'POST /v1/checkup/settings',
    ])
  })
})
