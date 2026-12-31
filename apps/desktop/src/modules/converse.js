// @ts-check
/// <reference lib="dom" />
import { mountOwnerConversation } from './conversation-contracts.js'
//
// converse.js — the "跟 CC 说" pane: a minimal in-app text channel to the
// owner's CC, independent of WeChat. Calls the `agent_converse` Tauri
// command (apps/desktop/src-tauri/src/lib.rs), which drives the owner's
// session directly and returns the whole reply in one shot (no streaming /
// splitting — that's a WeChat-channel concern, not this one).
//
// Deliberately minimal, matching the "keep desktop UI simple" convention:
// a recent owner-history projection plus a current-session message list and a
// compose row. Same vanilla-JS module shape as dialogue-page.js / logs.js.

import {openOwnerChatFile,openConversationImage,openLocalConversationFile,readOwnerChatFile} from "./converse-media.js"
import {createChatPictures,isPictureName} from "./chat-pictures.js"
import { terminalReferenceHtml, paintTerminalReferences, setTerminalActionsSupported } from './conversation-sessions.js'
import { matterReferenceHtml, updateConversationMatters, mountMatterReferences } from './conversation-matters.js'
import { deskSpeakerHtml } from './desk-page.js'
import { icon } from "./icons.js"
import { escapeHtml } from "../view.js"
import { formatInvokeError } from "../ipc.js"
import { renderWorkbenchMarkdown, renderWorkbenchUserText } from "./workbench-markdown.js"
import { paintConversation, syncConversationLatest, showConversationLatest, conversationInteractionActive, rememberConversationPosition } from "./converse-reading.js"
import { V1, v1 } from '../daemon-client.js'
import { createSharedThread, threadRows } from './shared-thread.js'
import { replyAttribution, replyProvider, replyAgentName, replyAvatarHtml, loadReplyAgentNames, updateReplyAvatarNames } from './reply-avatar.js'
import { mountChatModelMenu } from './chat-model-menu.js'
import { createFollowup, recoverUnsent, rememberTyping } from './converse-followup.js'

/**
 * @typedef {{ getUserMedia: (c: MediaStreamConstraints) => Promise<MediaStream>, makeRecorder: (s: MediaStream) => MediaRecorder }} MediaDeps
 * @typedef {{ invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>, media?: MediaDeps, invokeWorkbenchApi?: (method: 'GET'|'POST', path: string, body?: Record<string, unknown>) => Promise<unknown>, onDelegate?: (draft: import('./task-entry.js').Draft) => Promise<import('./task-entry.js').EntryResult|null>, onOpenMatter?: (id:string) => unknown, onOpenTerminal?: (id:string)=>unknown, onSend?: () => void }} Deps
 * @typedef {{ kind: 'voice', text: string } | { kind: 'sticker', label: string, file?: string, image?: string } | { kind: 'file', name: string, ref?: string }} ReplyAttachment
 * @typedef {import('./reply-avatar.js').ReplyAttribution & {text:string,truncated?:boolean,attachmentIndexes:number[],narrationIndexes:number[]}} ReplyPart
 * @typedef {import('./reply-avatar.js').ReplyAttribution & {reply:string,attachments:ReplyAttachment[],attachmentSourceIndexes?:number[],narration:string[],replyParts?:ReplyPart[]}} NormalizedReply
 * @typedef {import('./reply-avatar.js').ReplyAttribution & { id: number, role: 'user'|'cc'|'error'|'system', text: string, terminalId?: string, matterId?: string, historical?: boolean, messageId?: string, legacyMedia?: boolean, pending?: boolean, at?: number, source?: string, attachments?: ReplyAttachment[], attachmentSourceIndexes?:number[], narration?: string[], replyParts?:ReplyPart[], images?: string[], files?: string[], uploadedFiles?: {name:string,mime:string,data_b64:string}[], contractKey?:string, projection?:string }} ConverseMsg
 */

// ── module state ───────────────────────────────────────────────────────
// Current-session messages are preserved across pane switches; reload reads owner history.
// (the DOM isn't torn down, just hidden; see initConversePage's
// dataset.ready guard, mirroring dialogue-page.js / a2a-agents.js).
/** @type {ConverseMsg[]} */
let messages = []
let nextId = 1
let sending = false
let delegating = false
/** CC 答的时候接着说的话,答完再发。 */
const followup = createFollowup()
/** 中文输入法正在组字:这时改输入框的内容会打断它。 */
let composing = false
let turnRunning = false
/** @type {Record<string,string>} */ let replyAgentNames = {}
/** @typedef {{key:string,name:string,messageIds:string[]}} ConversationPlace */
/** @type {Map<string,ConversationPlace>} */ let placesByMessage = new Map()
/** @type {{selectKey:(key:string)=>void}|null} */ let placeNavigation = null
/** 对话区怎么画(和手机同一份)。 @type {ReturnType<typeof createSharedThread>|null} */ let sharedThread = null
/** 对话里直接画出来的图。 @type {ReturnType<typeof createChatPictures>|null} */ let pictures = null
// 此刻里拖进 / 粘进来、还没发出去的图(2026-10-05)。url 是本页的 blob 预览,发出去时只带 mime + base64。
// 2026-10-06 起也收文档(PDF / 文本 / Markdown / CSV / JSON / Word / Excel / PPT):图显示缩略图,文档显示名字。
/** @type {{ id: number, mime: string, data_b64: string, url: string, name: string }[]} */
let pendingImages = []
let nextImageId = 1
const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/heic"]
/** @type {Record<string,string>} */
const DOC_MIMES_BY_EXT = { pdf: "application/pdf", txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv", json: "application/json",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation" }
const DOC_MIMES = new Set(Object.values(DOC_MIMES_BY_EXT))
/** 浏览器给 .md / .csv 之类常常报空 type:按扩展名补。认不出 ⇒ ""(不收)。 @param {File} file */
function attachmentMime(file) {
  if (IMAGE_MIMES.includes(file.type) || DOC_MIMES.has(file.type)) return file.type
  const ext = (/\.([A-Za-z0-9]+)$/.exec(file.name)?.[1] ?? "").toLowerCase()
  return DOC_MIMES_BY_EXT[ext] ?? ""
}
const IMAGE_MAX = 4
const IMAGE_MAX_BYTES = 10 * 1024 * 1024
// 「此刻」页的气泡要显示 CC 最近一句真话:订阅者每次渲染都拿到当前消息表。
/** @type {Set<(msgs: ConverseMsg[]) => void>} */
const listeners = new Set()
/** @type {Set<(stream:import('../generated/cc-activity.js').CCStream|null)=>void>} */ const activityListeners = new Set()
/** @type {import('../generated/cc-activity.js').CCStream|null} */ let currentActivity = null

/** @type {ReturnType<typeof mountOwnerConversation>|null} */ let ownerReader=null
/** @type {Promise<void>|undefined} */ let sharedHistoryReady
let sharedSupported=false,earlierCursor='',laterCursor='',reconcileAfter=0,reconcileUntil=0,ownerScope=''
/** @type {Map<string,any>} */const streamRows=new Map()
/** @type {Set<string>} */const latestMessageIds=new Set()

/** @param {any[]} events */
function mergeStoredEvents(events){
  if(reconcileAfter){messages=messages.filter(m=>m.id<reconcileAfter||m.id>=reconcileUntil||m.messageId||m.matterId||m.terminalId||m.contractKey||m.role==='error'||m.role==='system');reconcileAfter=0}
  for(const event of events){
    if(!event.messageId)continue
    const extras=storedReply(event)
    const existing = messages.find(m=>m.messageId===event.messageId)
    const content = {text:event.text+(event.truncated?'…':''),at:event.createdAt,source:event.source,...extras,speaker:extras.speaker,provider:extras.provider}
    if(existing)Object.assign(existing,content)
    else messages.push({id:nextId++,role:event.kind==='user'?'user':'cc',messageId:event.messageId,...content})
  }
  messages.sort((a,b)=>(a.at??Date.now())-(b.at??Date.now())||a.id-b.id)
}
/** @param {any} page @param {any} query */
function acceptWindow(page,query){
  if(!Array.isArray(page.messages))return
  if(page.scope&&page.scope!==ownerScope){messages=[];streamRows.clear();latestMessageIds.clear();earlierCursor='';laterCursor='';ownerScope=page.scope}
  const joined=page.messages.some((/** @type {any} */ event)=>latestMessageIds.has(event.messageId))
  if(!query.anchor&&!query.before&&!query.after){latestMessageIds.clear();for(const event of page.messages)latestMessageIds.add(event.messageId)}
  if(query.anchor){earlierCursor=page.earlier??'';laterCursor=joined?'':page.later??''}
  else if(query.before)earlierCursor=page.earlier??''
  else if(query.after)laterCursor=joined?'':page.later??''
  else if(!messages.some(m=>m.messageId))earlierCursor=page.earlier??''
  mergeStoredEvents(page.messages);renderMessages({prepend: !!query.before});reflectSharedControls(!!query.before)
}
/** @param {any} data */
function acceptWork(data){
  for(const ref of data.references??[]){
    const old=messages.find(m=>m.matterId===ref.matterId)
    if(old){old.at=ref.createdAt;old.contractKey=ref.id;old.historical=false;continue}
    messages.push({id:nextId++,role:'cc',text:ref.title,matterId:ref.matterId,contractKey:ref.id,at:ref.createdAt})
  }
  for(const result of data.results??[])if(!messages.some(m=>m.contractKey===result.id))messages.push({id:nextId++,role:'cc',text:result.text,contractKey:result.id,projection:result.speaker==='agent'||result.speaker==='notice'?'结果':'CC 的结果',at:result.createdAt,...storedReply(result)})
  messages.sort((a,b)=>(a.at??Date.now())-(b.at??Date.now())||a.id-b.id);renderMessages()
}
/** @param {any} data */
function acceptStream(data){
  currentActivity = data
  for (const cb of activityListeners) cb(data)
  for(const event of data.events??[]){const previous=streamRows.get(event.id);streamRows.set(event.id,{...event,localId:previous?.localId??nextId++})}
  messages=messages.filter(m=>!m.contractKey?.startsWith('stream:'))
  for(const [id,event] of streamRows){
    if(event.turnId!==data.running?.turnId){streamRows.delete(id);continue}
    if(event.kind==='agent_message'&&event.text)messages.push({id:event.localId,role:'cc',text:event.text,contractKey:`stream:${id}`,projection:event.speaker==='agent'||event.speaker==='notice'?'':'CC',at:event.createdAt,...storedReply(event)})
  }
  reflectSharedControls();renderMessages()
  // 别处(微信、手机)那一轮答完了:轮到桌面上收着的那句。
  const ended = turnRunning && !data.running?.turnId
  turnRunning = !!data.running?.turnId
  if (ended && !sending && lastInitDeps) flushFollowup(lastInitDeps)
}
function reflectSharedControls(keepPosition = false){
  const before=/** @type {HTMLButtonElement|null} */(document.getElementById('converse-earlier')),after=/** @type {HTMLButtonElement|null} */(document.getElementById('converse-later')),stop=/** @type {HTMLButtonElement|null} */(document.getElementById('converse-stop'))
  if (before) {
    const hidden = !earlierCursor
    const scroll = keepPosition && before.hidden !== hidden ? document.getElementById('converse-scroll') : null
    const restorePosition = scroll && rememberConversationPosition(scroll)
    before.hidden = hidden
    restorePosition?.()
  }
  if(after)after.hidden=!laterCursor;if(stop)stop.hidden=!ownerReader?.turn()
}

// Voice-out (Stage 1): 🔊 toggle persisted across app restarts, default OFF.
// `no_voice_config` is expected to fire on every reply once the daemon has
// no voice configured, so we surface it once per pane session rather than
// spamming a muted note after each turn.
let voiceOut = localStorage.getItem("cc.voiceOut") === "1"
let voiceConfigWarned = false

// Voice-in (Stage 2): push-to-talk mic capture → agent_transcribe → editable draft.
/** @type {MediaRecorder|null} */
let mediaRecorder = null
/** @type {Blob[]} */
let recordedChunks = []
let recording = false
let transcribing = false
let requestingMic = false
let discardRecording = false
let recordingStarted = 0
/** @type {ReturnType<typeof setInterval> | null} */
let recordingTimer = null

// ── skeleton ───────────────────────────────────────────────────────────

/** @param {HTMLElement} root @param {Deps} deps */
function renderSkeleton(root, deps) {
  root.innerHTML = `
    <div class="converse-search-bar">
      <button id="converse-search-open" class="converse-search-open" type="button"${deps.invokeWorkbenchApi ? "" : " hidden"}>搜索对话</button>
      <form id="converse-search" class="converse-search" role="search" hidden>
        <input id="converse-search-input" type="search" maxlength="200" placeholder="搜索和 CC 的对话(微信、电脑、手机说的都在)" aria-label="搜索和 CC 的对话" />
        <button id="converse-search-close" type="button">关闭</button>
      </form>
    </div>
    <button id="converse-view-retry" class="converse-view-retry" type="button" hidden></button>
    <div id="converse-search-results" class="converse-search-results" role="region" aria-label="搜索结果" aria-live="polite" hidden></div>
    <div class="converse-page-actions"><button id="converse-later" class="desk-text-button" type="button" hidden>后面的对话</button><button id="converse-stop" class="desk-text-button" type="button" hidden>停止这一轮</button></div>
    <div id="converse-scroll" class="converse-scroll"><button id="converse-earlier" class="desk-text-button" type="button" data-converse-lead hidden>更早的对话</button></div>
    <button id="converse-latest" class="converse-latest" type="button" hidden>有新回复 · 回到最新</button>
    <p id="converse-offline-note" class="desk-offline-note" hidden>CC 没在运行，现在说的话送不出去。 <button class="desk-text-button" type="button" data-wake-cc>叫它起来</button></p>
    <p id="converse-wake-error" class="desk-offline-note" role="status" hidden>没叫起来。</p>
    <div id="converse-compose" class="converse-compose">
      ${deskSpeakerHtml('user')}
      <div id="converse-followup" class="converse-followup" role="status" hidden></div>
      <div id="converse-images" class="converse-images" aria-label="要一起发的图片" hidden></div>
      <p id="converse-image-note" class="converse-image-note" role="status" hidden></p>
      <div class="converse-draft">
        <span id="converse-recipient-default" class="converse-recipient">对 CC 说</span>
        <textarea id="converse-input" class="converse-textarea" aria-label="消息" placeholder="随便说，CC 自己分得清" rows="1"></textarea>
      </div>
      <div id="converse-recording" class="converse-recording" hidden>
        <button id="converse-cancel-recording" type="button">取消</button>
        <span class="converse-recording-dot" aria-hidden="true"></span>
        <span id="converse-recording-label" role="status">正在听…</span>
        <span id="converse-recording-time">00:00</span>
      </div>
      <div class="chat-model" data-chat-model hidden></div>
      <div class="converse-toolbar">
        <button id="converse-mic" class="converse-mic" type="button" aria-pressed="false" aria-label="语音输入" title="语音输入">${icon("mic-01")}</button>
        <button id="converse-voice-toggle" class="converse-voice-toggle" type="button" aria-pressed="false" aria-label="朗读回复" title="自动朗读 CC 的回复">${icon("play")}</button>
        <button id="converse-delegate" class="btn converse-delegate-btn" type="button" disabled${deps.onDelegate ? '' : ' hidden'}>交给 CC 做</button>
        <button id="converse-send" aria-label="发送消息" class="btn primary converse-send-btn" type="button">${icon("sent")}<span>发送</span></button>
      </div>
      <p id="converse-recording-hint" class="converse-recording-hint" hidden>结束后可检查文字再发送</p>
    </div>
  `
}

/** Reflect `voiceOut` on the toggle button (class + aria-pressed). */
function syncVoiceToggleUI() {
  const btn = document.getElementById("converse-voice-toggle")
  if (!btn) return
  btn.classList.toggle("is-on", voiceOut)
  btn.setAttribute("aria-pressed", String(voiceOut))
}

/** @param {boolean} v */
function setVoiceOut(v) {
  voiceOut = v
  localStorage.setItem("cc.voiceOut", v ? "1" : "0")
  syncVoiceToggleUI()
}

// ── rendering ──────────────────────────────────────────────────────────

/**
 * agent_converse 的回包 → 回复、逐条来源与混合 parts。老 Rust 可回裸字符串。
 * 丢弃非法附件/旁白时重映射 parts，并保存历史附件的原始索引。
 * @param {unknown} res @returns {NormalizedReply}
 */
export function normalizeConverseReply(res) {
  if (typeof res === "string" || res == null) return { reply: String(res ?? ""), attachments: [], narration: [] }
  const o = /** @type {Record<string, unknown>} */ (res)
  /** @type {ReplyAttachment[]} */
  const attachments = []
  /** @type {number[]} */ const attachmentSourceIndexes = []
  const rawAttachments = Array.isArray(o.attachments) ? o.attachments : []
  for (const [index,a] of rawAttachments.entries()) {
    if (!a || typeof a !== "object") continue
    const x = /** @type {Record<string, unknown>} */ (a)
    const before = attachments.length
    if (x.kind === "voice" && typeof x.text === "string") attachments.push({ kind: "voice", text: x.text })
    else if (x.kind === "sticker" && typeof x.label === "string") attachments.push({ kind: "sticker", label: x.label, ...(typeof x.file === "string" ? { file: x.file } : {}), ...(typeof x.image === "string" && x.image.startsWith("data:image/") ? { image: x.image } : {}) })
    else if (x.kind === "file" && typeof x.name === "string") attachments.push({ kind: "file", name: x.name, ...(typeof x.ref === "string" ? { ref: x.ref } : {}) })
    if (attachments.length > before) attachmentSourceIndexes.push(index)
  }
  const rawNarration = Array.isArray(o.narration) ? o.narration : []
  const narrationSourceIndexes = rawNarration.flatMap((n,i) => typeof n === 'string' && n.trim() ? [i] : [])
  const narration = narrationSourceIndexes.map(i => String(rawNarration[i]))
  /** @param {unknown} indexes @param {number[]} source */
  const remap = (indexes,source) => [...new Set((Array.isArray(indexes) ? indexes : []).flatMap(i => Number.isInteger(i) && source.includes(i) ? [source.indexOf(i)] : []))]
  const replyParts = (Array.isArray(o.replyParts) ? o.replyParts : []).flatMap(part => {
    if (!part || typeof part !== 'object' || typeof part.text !== 'string') return []
    return [{...replyAttribution(part),text:part.text,...(part.truncated === true ? {truncated:true} : {}),attachmentIndexes:remap(part.attachmentIndexes,attachmentSourceIndexes),narrationIndexes:remap(part.narrationIndexes,narrationSourceIndexes)}]
  })
  return { reply: typeof o.reply === "string" ? o.reply : "", attachments, attachmentSourceIndexes, narration, replyParts, ...replyAttribution(o) }
}

/** Stored attribution lives on the event; extras contain media. No attribution matterId
 * is copied: ConverseMsg.matterId means a navigable matter reference.
 * @param {any} event @returns {NormalizedReply} */
function storedReply(event) {
  return normalizeConverseReply({...event.replyExtras,...event,attachments:event.replyExtras?.attachments??event.attachments,narration:event.replyExtras?.narration??event.narration})
}

/**
 * 过程:最后的话之前 CC 写下的过程话。灰、默认收起;说清它没发到微信(不假装它是回复)。
 * @param {ConverseMsg} m
 */
function narrationHtml(m, indexes = (m.narration ?? []).map((_,i) => i)) {
  const lines = indexes.map(i => m.narration?.[i] ?? '')
  if (!lines.length) return ""
  return `<details class="converse-process" data-msg-id="${m.id}">
    <summary title="CC 在最后回复之前写下的过程话,只在这里显示,没有发到微信"><span class="converse-process-label">过程 · ${lines.length} 段</span><span class="desk-process-open">干了 ${lines.length} 步，展开看</span><span class="desk-process-close">收起</span></summary>
    <ol class="converse-process-lines">${lines.map(l => `<li>${escapeHtml(l)}</li>`).join("")}</ol>
  </details>`
}

/**
 * 附件:语音(点了才合成、播放)、表情(本地表情是一张图;联网表情 daemon 不替你取图,只写情绪)、
 * 文件(名字 + 在访达中显示 —— 只显示不打开,打开附件可能直接运行程序)。
 * @param {ConverseMsg} m
 */
function attachmentsHtml(m, indexes = (m.attachments ?? []).map((_,i) => i)) {
  const list = m.attachments ?? []
  if (!list.length) return ""
  const items = indexes.map(i => {
    const a = list[i]
    if (!a) return ''
    if (a.kind === "voice") {
      return `<div class="converse-att converse-att-voice">
        <button class="converse-att-play" type="button" data-msg-id="${m.id}" data-att="${i}" aria-label="播放语音">${icon("play")}<span>语音</span></button>
        <span class="converse-att-text">${escapeHtml(a.text)}</span>
      </div>`
    }
    if (a.kind === "sticker") {
      return a.image
        ? `<img class="converse-att-sticker" src="${escapeHtml(a.image)}" alt="表情:${escapeHtml(a.label)}" title="${escapeHtml(a.label)}" />`
        : `<div class="converse-att converse-att-sticker-label">${icon("smile")}<span>表情 · ${escapeHtml(a.label)}</span>${m.messageId && a.file ? `<button class="converse-history-file" type="button" data-msg-id="${m.id}" data-att="${i}">打开图片</button>` : ""}</div>`
    }
    return `<div class="converse-att converse-att-file">
      ${icon("attachment")}<span class="converse-att-name">${escapeHtml(a.name)}</span>
      ${m.messageId ? `<button class="converse-history-file" type="button" data-msg-id="${m.id}" data-att="${i}">打开文件</button>` : ""}
      ${a.ref ? `<button class="converse-att-reveal" type="button" data-file-ref="${escapeHtml(a.ref)}">在访达中显示</button>` : ""}
    </div>`
  })
  return `<div class="converse-attachments">${items.join("")}</div>`
}

/** @param {ConverseMsg} m @param {number[]} [attachmentIndexes] @param {number[]} [narrationIndexes] @param {number} [partIndex] @param {boolean} [showInlinePlace] @returns {string} */
function messageHtml(m, attachmentIndexes, narrationIndexes, partIndex, showInlinePlace = partIndex === undefined) {
  if(m.terminalId)return terminalReferenceHtml(m.terminalId,m.text)
  if (m.matterId) return `<div class="converse-msg converse-msg-cc"><span class="converse-speaker">${deskSpeakerHtml('cc')}</span><div class="converse-cc-body">${matterReferenceHtml(m.matterId,m.text,!!m.historical)}</div></div>`
  if (m.role === "error") {
    return `<div class="converse-error-line">${escapeHtml(m.text)}</div>`
  }
  if (m.role === "system") {
    return `<div class="converse-system-line">${escapeHtml(m.text)}</div>`
  }
  if (m.role === 'cc' && m.replyParts?.length) {
    const usedAttachments = new Set(), usedNarration = new Set()
    const firstTextPart = m.replyParts.findIndex(part => part.text.trim() || part.truncated)
    const parts = m.replyParts.map((part,index) => {
      const attachments = part.attachmentIndexes.filter(i => !usedAttachments.has(i) && !!usedAttachments.add(i))
      const narration = part.narrationIndexes.filter(i => !usedNarration.has(i) && !!usedNarration.add(i))
      return messageHtml({...m,...replyAttribution(part),speaker:part.speaker,provider:part.provider,text:part.text+(part.truncated?'…':''),replyParts:[],projection:''},attachments,narration,index,index === firstTextPart)
    })
    const attachments = (m.attachments ?? []).map((_,i) => i).filter(i => !usedAttachments.has(i))
    const narration = (m.narration ?? []).map((_,i) => i).filter(i => !usedNarration.has(i))
    if (attachments.length || narration.length) parts.push(messageHtml({...m,text:'',replyParts:[],projection:''},attachments,narration,parts.length))
    return `<div class="converse-reply-parts">${parts.join('')}</div>`
  }
  const provider = m.role === 'cc' ? replyProvider(m) : ''
  const name = provider ? replyAgentName(replyAgentNames,provider) : m.role === 'user' ? '你' : m.speaker === 'notice' ? '通知' : 'CC'
  const avatar = provider ? replyAvatarHtml(m,replyAgentNames) : ''
  const roleCls = m.role === "user" ? "converse-msg-user" : "converse-msg-cc"
  const pendingCls = m.pending ? " is-pending" : ""
  const noticeCls = m.speaker === 'notice' ? ' converse-msg-notice' : ''
  // Replay is only meaningful for a real CC reply — not the "…" placeholder
  // and not the user's own bubble.
  const replayBtn = m.role === "cc" && !m.pending
    ? `<button class="voice-replay-btn" type="button" data-msg-id="${m.id}"${partIndex === undefined ? '' : ` data-reply-part="${partIndex}"`} aria-label="朗读这条回复" title="朗读">${icon("play")} </button>`
    : ""
  const markdown = m.role === "cc" && !m.pending
  const inlineLabel = showInlinePlace ? placeLabelHtml(m) : ''
  let content = markdown ? renderWorkbenchMarkdown(m.text) : m.role === 'user' ? renderWorkbenchUserText(m.text,`converse:${m.id}`) : escapeHtml(m.text)
  if (inlineLabel) {
    const opening = content.match(/^<(?:p|h[1-6])>/)?.[0] ?? ''
    content = opening + inlineLabel + content.slice(opening.length)
  }
  const bubble = `${m.projection?`<small>${escapeHtml(m.projection)}</small>`:''}<div class="converse-bubble${markdown ? ' cc-readable-markdown wb-markdown' : m.role==='user' ? ' cc-user-bubble' : ''}">${content}</div>`
  // Current-session upload previews are blob URLs, never recovered as durable history references.
  const userImages = m.role === "user" && (m.images?.length || m.files?.length)
    ? `<div class="converse-user-images">${(m.images ?? []).map((src,i) => `<button type="button" class="converse-user-image" data-msg-id="${m.id}" data-image="${i}" aria-label="打开你发的图片"><img src="${escapeHtml(src)}" alt="你发的图片" /></button>`).join("")}${(m.files ?? []).map((name,i) => m.uploadedFiles?.[i] ? `<button type="button" class="converse-file-chip" data-local-file="${i}" data-msg-id="${m.id}">${escapeHtml(name)}</button>` : `<span class="converse-file-chip">${escapeHtml(name)}</span>`).join("")}</div>`
    : ""
  const extras = ((attachmentIndexes?.length ?? m.attachments?.length ?? 0) > 0 || (narrationIndexes?.length ?? m.narration?.length ?? 0) > 0)
  // 带附件 / 过程的回复:过程在上、回复居中、附件在下,一列排;没有的照旧(样式与测试不动)。
  // 朗读按钮永远贴着正文最后一行(带附件时放进正文那一行里),不随附件块漂。
  const grouped = extras || (partIndex === undefined && !!inlineLabel)
  const body = grouped
    ? `<div class="converse-cc-body">${m.role === "cc" ? narrationHtml(m,narrationIndexes) : ""}${m.text.trim() ? `<div class="converse-cc-line">${bubble}${replayBtn}</div>` : ""}${attachmentsHtml(m,attachmentIndexes)}</div>`
    : bubble
  return `<div class="converse-msg ${roleCls}${pendingCls}${noticeCls}${avatar ? ' has-reply-avatar' : ''}" role="group" aria-label="${escapeHtml(name)}">
    <span class="converse-speaker">${deskSpeakerHtml(m.role)}${avatar}</span>
    ${userImages ? `<div class="converse-user-body">${userImages}${m.text.trim() ? body : ""}</div>` : body}
    ${m.legacyMedia ? '<small class="converse-legacy-media">这条记录只保存了附件数量，原附件未保存在对话中。</small>' : ""}
    ${grouped || !m.text.trim() ? "" : replayBtn}
  </div>`
}

// ── voice-out (Stage 1) ───────────────────────────────────────────────

/**
 * Speak `text` via the `agent_speak` Tauri command and play the resulting
 * audio. Used both for autoplay (toggle ON, after a reply renders) and for
 * the per-bubble ▶ replay button (works regardless of the toggle).
 *
 * No path here throws: `agent_speak` failures surface as a muted system
 * note (deduped for `no_voice_config`); a rejected `.play()` (e.g. browser
 * autoplay policy) is swallowed silently — the ▶ button is the fallback.
 * @param {Deps} deps @param {string} text
 */
async function speakAndPlay(deps, text) {
  /** @type {any} */
  let res
  try {
    res = await deps.invoke("agent_speak", { text })
  } catch (err) {
    const raw = formatInvokeError(err)
    if (/no_voice_config/.test(raw)) {
      if (voiceConfigWarned) return
      voiceConfigWarned = true
      messages.push({ id: nextId++, role: "system", text: "尚未配置朗读服务" })
    } else {
      messages.push({ id: nextId++, role: "system", text: "暂时无法朗读" })
    }
    renderMessages()
    return
  }

  try {
    const audioB64 = String(res?.audio_b64 ?? "")
    const mime = String(res?.mime ?? "audio/mpeg")
    if (!audioB64) return
    const bytes = Uint8Array.from(atob(audioB64), ch => ch.charCodeAt(0))
    const blob = new Blob([bytes], { type: mime })
    const url = URL.createObjectURL(blob)
    const audio = new Audio(url)
    const cleanup = () => URL.revokeObjectURL(url)
    audio.addEventListener("ended", cleanup, { once: true })
    audio.addEventListener("error", cleanup, { once: true })
    try {
      await audio.play()
    } catch {
      cleanup()
    }
  } catch {
    // Decode failure — no crash, no error note; the ▶ replay button
    // remains as the manual fallback.
  }
}

// ── voice-in (mic capture → transcribe → editable draft) ─────────────────────

/** Reflect recording/transcribing state on the mic button. */
function reflectMic() {
  const btn = document.getElementById("converse-mic")
  if (!btn) return
  btn.classList.toggle("is-recording", recording)
  btn.setAttribute("aria-pressed", String(recording))
  const busy = recording || transcribing || requestingMic
  const micLabel = transcribing ? "识别中…" : requestingMic ? "等待麦克风…" : recording ? "结束录音" : "语音输入"
  btn.setAttribute("aria-label", micLabel)
  btn.title = micLabel
  btn.innerHTML = icon(recording ? "stop" : "mic-01")
  btn.toggleAttribute("disabled", transcribing || requestingMic || sending || delegating)
  const panel = document.getElementById("converse-recording")
  if (panel) panel.hidden = !busy
  const label = document.getElementById("converse-recording-label")
  if (label) label.textContent = transcribing ? "正在转成文字…" : requestingMic ? "等待麦克风权限…" : "正在听…"
  const cancel = document.getElementById("converse-cancel-recording")
  if (cancel) cancel.hidden = !recording
  const hint = document.getElementById("converse-recording-hint")
  if (hint) hint.hidden = !busy
  const input = /** @type {HTMLTextAreaElement|null} */ (document.getElementById("converse-input"))
  if (input) {
    input.parentElement?.toggleAttribute('hidden', busy)
    input.hidden = busy
    resizeDraft(input)
    rememberTyping(input.value)
  }
  const send = document.getElementById("converse-send")
  if (send) send.toggleAttribute("disabled", busy || delegating || ccChatUnavailable())
  const delegate = document.getElementById("converse-delegate")
  if (delegate) delegate.toggleAttribute("disabled", busy || sending || delegating || ccChatUnavailable() || !input?.value.trim())
}

/** 等系统麦克风授权的上限:系统弹框等人点,给足时间;超时就说清楚去哪儿看。 */
const MIC_REQUEST_TIMEOUT_MS = 30_000
const MIC_SETTINGS_PATH = "系统设置 › 隐私与安全性 › 麦克风"

/**
 * 麦克风拿不到时给主人的一句话 —— 按 getUserMedia 的错误名分开说,每句都能照做。
 * @param {unknown} err
 */
export function micFailureText(err) {
  const name = err && typeof err === "object" && "name" in err ? String(/** @type {{name: unknown}} */ (err).name) : ""
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return `麦克风权限没开:去 ${MIC_SETTINGS_PATH},打开 wechat-cc,再点一次「语音输入」。`
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
    return "没找到可用的麦克风:接上麦克风,或在系统设置 › 声音 › 输入里选一个设备后再试。"
  }
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
    return "麦克风被别的应用占着或暂时打不开,关掉占用它的应用后再试。"
  }
  if (name === "MicTimeout") {
    return `一直没拿到麦克风:看看屏幕上有没有系统的授权弹框;没有的话去 ${MIC_SETTINGS_PATH},打开 wechat-cc。`
  }
  if (name === "MicUnsupported") {
    return "这个版本的桌面 app 用不了麦克风,更新到最新版后再试。"
  }
  return `麦克风用不了:去 ${MIC_SETTINGS_PATH} 看看 wechat-cc 是否已打开,或检查输入设备。`
}

/** Read a Blob as bare base64 (no data: prefix). @param {Blob} blob */
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onloadend = () => resolve(String(r.result).split(",")[1] ?? "")
    r.onerror = () => reject(r.error ?? new Error("read failed"))
    r.readAsDataURL(blob)
  })
}

/**
 * Toggle mic capture. First press starts recording; second press stops and
 * transcribes the clip via `agent_transcribe`, drops the text into the compose
 * box for review before sending. All failures surface as a muted system/error note —
 * never a crash. `deps.media` is injectable for tests (defaults to the
 * browser's navigator.mediaDevices + MediaRecorder).
 * @param {Deps} deps
 */
async function toggleMic(deps) {
  if (transcribing || requestingMic || sending || delegating) return
  if (recording) { try { mediaRecorder?.stop() } catch { /* already stopped */ } return }

  const md = deps.media ?? {
    getUserMedia: (c) => {
      if (!navigator.mediaDevices?.getUserMedia) return Promise.reject(Object.assign(new Error("no mediaDevices"), { name: "MicUnsupported" }))
      return navigator.mediaDevices.getUserMedia(c)
    },
    makeRecorder: (s) => new MediaRecorder(s),
  }
  let stream
  requestingMic = true
  reflectMic()
  // 2026-10-04:签名 + hardened runtime 的包缺麦克风 entitlement / 用途说明时,系统会
  // 静默拒绝 —— 以前这里只推一条很淡的 system 小字,主人看到的是「点了没反应」。
  // 现在:拒绝/没设备/被占用各说一句能照做的话(error 级,醒目);迟迟没有回应也不
  // 无限转圈,超时就告诉主人去哪儿看。
  let micTimer
  const request = Promise.resolve().then(() => md.getUserMedia({ audio: true }))
  try {
    stream = await Promise.race([
      request,
      new Promise((_, reject) => { micTimer = setTimeout(() => reject(Object.assign(new Error("mic timeout"), { name: "MicTimeout" })), MIC_REQUEST_TIMEOUT_MS) }),
    ])
  } catch (err) {
    // 超时之后系统才放行的话,别让麦克风一直开着。
    if (/** @type {{name?: string}} */ (err)?.name === "MicTimeout") request.then(s => s.getTracks().forEach(t => t.stop()), () => {})
    requestingMic = false
    reflectMic()
    messages.push({ id: nextId++, role: "error", text: micFailureText(err) })
    renderMessages()
    return
  } finally {
    clearTimeout(micTimer)
  }

  requestingMic = false
  discardRecording = false
  recordedChunks = []
  try { mediaRecorder = md.makeRecorder(stream) } catch {
    stream.getTracks().forEach((/** @type {MediaStreamTrack} */ t) => t.stop())
    reflectMic()
    messages.push({ id: nextId++, role: "error", text: "无法启动录音，请检查设备后重试" })
    renderMessages()
    return
  }
  mediaRecorder.addEventListener("dataavailable", (ev) => {
    const e = /** @type {BlobEvent} */ (ev)
    if (e.data && e.data.size > 0) recordedChunks.push(e.data)
  })
  mediaRecorder.addEventListener("stop", async () => {
    stream.getTracks().forEach((/** @type {MediaStreamTrack} */ t) => t.stop())
    recording = false
    clearInterval(/** @type {ReturnType<typeof setInterval>} */ (recordingTimer))
    if (discardRecording) { recordedChunks = []; reflectMic(); return }
    const type = mediaRecorder?.mimeType || "audio/webm"
    const blob = new Blob(recordedChunks, { type })
    if (blob.size === 0) { reflectMic(); return }
    transcribing = true
    reflectMic()
    try {
      const b64 = await blobToBase64(blob)
      const text = String(await deps.invoke("agent_transcribe", { audio_b64: b64, mime: type }))
      transcribing = false
      reflectMic()
      if (text.trim() === "") {
        messages.push({ id: nextId++, role: "system", text: "（没听清，再说一次？）" })
        renderMessages()
        return
      }
      const input = /** @type {HTMLTextAreaElement|null} */ (document.getElementById("converse-input"))
      if (input) {
        input.value = [input.value.trim(), text.trim()].filter(Boolean).join("\n")
        reflectMic()
        input.focus()
      }
    } catch (err) {
      transcribing = false
      reflectMic()
      const raw = formatInvokeError(err)
      const friendly = /no_stt_config/.test(raw) ? "语音识别还没配置（去设置里填 STT 网关）" : raw
      messages.push({ id: nextId++, role: "error", text: friendly })
      renderMessages()
    }
  })
  try { mediaRecorder.start() } catch {
    stream.getTracks().forEach((/** @type {MediaStreamTrack} */ t) => t.stop())
    reflectMic()
    messages.push({ id: nextId++, role: "error", text: "无法启动录音，请重试" })
    renderMessages()
    return
  }
  recording = true
  recordingStarted = Date.now()
  const updateTime = () => {
    const seconds = Math.floor((Date.now() - recordingStarted) / 1000)
    const clock = document.getElementById("converse-recording-time")
    if (clock) clock.textContent = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`
  }
  updateTime()
  recordingTimer = setInterval(updateTime, 1000)
  reflectMic()
}

// First-visit filler (2026-08-23 UI review #4): the pane used to be one
// placeholder line at the top and 500px of void — an empty screen should
// be an invitation to act. CC's companion vignette + three starters that
// map to things the bot can actually do; clicking one fills the compose
// box (never auto-sends — the send stays the owner's move).
const STARTERS = [
  "今天有什么要跟进的事吗？",
  "说说你最近对我的观察。",
  "陪我随便聊两句。",
]

/** @param {HTMLTextAreaElement} input */
function resizeDraft(input) {
  document.getElementById('converse-compose')?.toggleAttribute('data-has-text', !!input.value.trim())
  if (input.hidden || !input.clientWidth) return
  // 空草稿回到样式表的一行高，别让占位文字或上一次的行高留下来。
  if (!input.value) { input.style.removeProperty('height'); return }
  input.style.height = 'auto'
  input.style.height = `${input.scrollHeight}px`
}

const ccIsStopped = () => document.documentElement.hasAttribute('data-desk-cc-stopped')
const homeUnavailableReason = () => document.documentElement.getAttribute('data-desk-home-unavailable') ?? ''
const ccChatUnavailable = () => ccIsStopped() || !!homeUnavailableReason()

/** @param {string} reason */
function unavailableCopy(reason) {
  if (reason === 'not_own') {
    return {
      title: '这台电脑还没设为「这是我用的电脑」',
      body: '在家里或手机的「连接」里把这台电脑打开后，这里就能和 CC 说话。',
      placeholder: '这台电脑还没设为「这是我用的电脑」',
      note: '这台电脑还没设为「这是我用的电脑」，现在只能看本机这边，话送不出去。',
    }
  }
  if (reason === 'unsupported') {
    return {
      title: '家里这台 CC 版本还比较旧',
      body: '升级家里那台 CC 后，这台电脑就能直接和 CC 说话。',
      placeholder: '家里这台 CC 版本还比较旧',
      note: '家里这台 CC 版本还比较旧，暂时接不上家里的对话。',
    }
  }
  return {
    title: '现在连不到家里的 CC',
    body: '等重新连上家里，这里就能继续说话。',
    placeholder: '现在连不到家里的 CC',
    note: '现在连不到家里的 CC，等连上再说。',
  }
}

function reflectComposerPlaceholder() {
  const input = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('converse-input'))
  if (!input) return
  const homeReason = homeUnavailableReason()
  input.placeholder = ccIsStopped() ? 'CC 没在运行' : homeReason ? unavailableCopy(homeReason).placeholder : '随便说，CC 自己分得清'
  resizeDraft(input)
}

export function reflectConversationAvailability() {
  reflectMic()
  reflectComposerPlaceholder()
  renderReading({preserve: true})
}

function emptyStateHtml() {
  const stopped = ccIsStopped()
  const homeReason = homeUnavailableReason()
  const unavailable = stopped || !!homeReason
  const copy = homeReason ? unavailableCopy(homeReason) : null
  return `<div class="converse-empty">
    <img class="converse-empty-art" src="./assets/pet/cc-v1/canonical/${unavailable ? "unlit" : "lit"}/front.png" alt="CC" width="190" height="190" />
    <h2>${stopped ? 'CC 没在运行' : copy ? copy.title : 'CC 在这儿'}</h2>
    <p>${stopped ? '它起来之前，这里说的话送不出去。' : copy ? copy.body : '想说什么都可以。'}</p>
    ${stopped ? '<button class="btn primary" type="button" data-wake-cc>叫 CC 起来</button>' : homeReason ? '' : `<div class="converse-starters">
      ${STARTERS.map(t => `<button class="converse-starter" type="button" data-starter="${escapeHtml(t)}">${escapeHtml(t)}</button>`).join("")}
    </div>`}
  </div>`
}

// 「一件事」:微信 / 手机 / 桌面三处跟 CC 说的话是同一条流。首次打开时把主人那条对话
// 最近的记录拉进来(GET /v1/matter/owner-chat),这样在微信或手机上聊过的,桌面也看得到。
// 只在还没有任何本地消息时填充;拉不到就保持空白,不打断本地对话。
/** @param {Deps} deps */
async function loadSharedHistory(deps) {
  if (!deps.invokeWorkbenchApi) return
  const root=document.getElementById('converse-root')
  if(root){
    ownerReader=mountOwnerConversation(root,deps.invokeWorkbenchApi,{window:acceptWindow,work:acceptWork,stream:acceptStream})
    sharedSupported=await ownerReader.ready;setTerminalActionsSupported(sharedSupported)
    if(sharedSupported)return
  }
  if(messages.length)return
  try {
    const detail = /** @type {{events?:any[]}|null} */ (await v1(deps.invokeWorkbenchApi, V1.matter.ownerChat))
    const events = (detail?.events ?? []).filter(e => e.kind === "user" || e.kind === "text")
    if (!events.length || messages.length) return
    for (const e of events) {
      const extras = storedReply(e)
      messages.push({ id: nextId++, role: e.kind === "user" ? "user" : "cc", text: e.text, at: e.createdAt, source: e.source, ...(typeof e.messageId === "string" ? {messageId:e.messageId} : {}), ...extras, legacyMedia:e.kind === "user" && !extras.attachments.length && /\[(?:图片|文件) ×\d+\]/.test(e.text) })
    }
    renderMessages()
  } catch { /* 没有登记处或读不到:桌面照旧从空白开始 */ }
}

/** @param {ConverseMsg} m */
function placeOf(m) { return m.role === 'cc' && m.messageId ? placesByMessage.get(m.messageId) : null }
/** @param {ConverseMsg} m */
function placeLabelHtml(m) {
  const place = placeOf(m)
  return place ? `<button class="desk-inline-place" type="button" data-converse-place="${escapeHtml(place.key)}">${escapeHtml(place.name)}</button>` : ''
}

/** @param {{selectKey:(key:string)=>void}} navigation */
export function connectConversationPlaces(navigation) {
  placeNavigation = navigation
}

/** @param {ConversationPlace[]} places */
export function updateConversationPlaces(places) {
  const next = new Map()
  for (const place of places) {
    for (const id of place.messageIds) if (!next.has(id)) next.set(id, place)
  }
  const changed = next.size !== placesByMessage.size || [...next].some(([id, place]) => {
    const old = placesByMessage.get(id)
    return old?.key !== place.key || old?.name !== place.name
  })
  placesByMessage = next
  if (changed) renderMessages()
}

function renderReading({ follow = false, prepend = false, preserve = false } = {}) {
  const scroll = document.getElementById("converse-scroll")
  if (scroll) {
    const offlineNote = document.getElementById('converse-offline-note')
    if (offlineNote) {
      const homeReason = !ccIsStopped() ? homeUnavailableReason() : ''
      offlineNote.hidden = !ccChatUnavailable() || !messages.length
      if (!offlineNote.hidden) {
        if (homeReason) offlineNote.textContent = unavailableCopy(homeReason).note
        else offlineNote.innerHTML = 'CC 没在运行，现在说的话送不出去。 <button class="desk-text-button" type="button" data-wake-cc>叫它起来</button>'
      }
    }
    if (!sharedThread?.loading()) paintConversation(scroll,messages,messageHtml,emptyStateHtml(),{
      follow, prepend, preserve, decoration:placeLabelHtml, surface:sharedThread?.surface() ?? null,
      latest:/** @type {HTMLButtonElement|null} */(document.getElementById("converse-latest"))
    })
  }
  updateConversationMatters([])
  paintTerminalReferences()
}

/** @param {Parameters<typeof renderReading>[0]} [options] */
function renderMessages(options) {
  renderReading(options)
  for (const cb of listeners) {
    try { cb(messages) } catch (err) { console.error("converse subscriber threw", err) }
  }
}

/** 订阅消息表;订阅即回放当前。 @param {(msgs: ConverseMsg[]) => void} cb @returns {() => void} */
export function subscribeConverse(cb) {
  listeners.add(cb)
  cb(messages)
  return () => { listeners.delete(cb) }
}
/** @param {(stream:import('../generated/cc-activity.js').CCStream|null)=>void} cb */
export function subscribeConverseActivity(cb) { activityListeners.add(cb); cb(currentActivity); return () => { activityListeners.delete(cb) } }

// ── send ───────────────────────────────────────────────────────────────

/** 把没发出去的放回输入框;主人正在写的接在后面,光标不动。
 * @param {import('./converse-followup.js').Draft} draft */
function restoreDraft(draft) {
  const input = /** @type {HTMLTextAreaElement|null} */ (document.getElementById("converse-input"))
  if (!input) return
  if (composing) { input.addEventListener("compositionend", () => restoreDraft(draft), { once: true }); return }
  const typed = input.value
  if (draft.text) {
    const start = input.selectionStart, end = input.selectionEnd
    input.value = typed.trim() ? `${draft.text}\n\n${typed}` : draft.text
    const shift = input.value.length - typed.length
    if (typed.trim()) input.setSelectionRange?.(start + shift, end + shift)
  }
  if (draft.images.length) { pendingImages = [...draft.images, ...pendingImages]; renderPendingImages() }
  reflectMic()
}

/** @param {Deps} deps @returns {boolean} 有没有发出去 */
function flushFollowup(deps) {
  const draft = followup.take()
  if (!draft) return false
  if (ccChatUnavailable()) { restoreDraft(draft); return false }
  deliver(deps, draft).catch(err => console.error("converse follow-up failed", err))
  return true
}

/** @param {Deps} deps */
async function sendMessage(deps) {
  if (ccChatUnavailable() || delegating || recording || transcribing || requestingMic) return
  const input = /** @type {HTMLTextAreaElement|null} */ (document.getElementById("converse-input"))
  if (!input) return
  const text = input.value.trim()
  const images = pendingImages
  if (!text && !images.length) return
  const waiting = sending || !!followup.held
  if (images.length + (followup.held?.images.length ?? 0) > IMAGE_MAX) { imageNote(`一次最多 ${IMAGE_MAX} 个`); return }
  deps.onSend?.()
  // 对话里正选着字:光标先离开输入框再清空,不然浏览器会把选区收进框里,看的人就被带到最新去。
  const scroll = document.getElementById("converse-scroll")
  if (scroll && conversationInteractionActive(scroll)) input.blur()
  input.value = ""
  pendingImages = []
  imageNote("")
  renderPendingImages()
  reflectMic()
  // CC 还在答:先收着,答完一起发。
  if (waiting) { followup.add({ text, images }); return }
  await deliver(deps, { text, images })
}

/** 发出一句并等 CC 答完。 @param {Deps} deps @param {import('./converse-followup.js').Draft} draft */
async function deliver(deps, { text, images }) {
  const turnFirstId=nextId
  const pics = images.filter(i => i.mime.startsWith("image/")), docs = images.filter(i => !i.mime.startsWith("image/"))
  messages.push({ id: nextId++, role: "user", text, at: Date.now(), ...(pics.length ? { images: pics.map(i => i.url) } : {}), ...(docs.length ? { files: docs.map(i => i.name), uploadedFiles:docs.map(({name,mime,data_b64})=>({name,mime,data_b64})) } : {}) })
  const pendingId = nextId++
  messages.push({ id: pendingId, role: "cc", text: "…", pending: true })
  sending = true
  reflectMic()
  renderMessages({ follow: true })

  // A turn legitimately takes 1-3 minutes when the owner session cold-starts
  // — a bare "…" for that long reads as "it's broken". Stage the pending
  // copy over time so the wait explains itself.
  const PENDING_STAGES = [
    [8_000, "还在等待 CC 的回复…"],
    [30_000, "还没收到回复，想补充可以接着说。"],
    [90_000, "这次等待较久，收到回复后会显示在这里。"],
  ]
  const pendingTimers = PENDING_STAGES.map(([delay, copy]) => setTimeout(() => {
    const m = messages.find(x => x.id === pendingId)
    if (m && m.pending) { m.text = String(copy); renderMessages() }
  }, Number(delay)))

  try {
    const res = normalizeConverseReply(await deps.invoke("agent_converse", images.length ? { text, images: images.map(({ mime, data_b64, name }) => ({ mime, data_b64, name })) } : { text }))
    pendingTimers.forEach(clearTimeout)
    messages = messages.filter(m => m.id !== pendingId)
    const replyText = res.reply
    const {reply:_,...extras} = res
    if (replyText.trim() === "") {
      // 只有附件(一张表情、一段语音)也是回复:照常画 CC 那一行,只是没有文字气泡。
      // 什么都没有(或只有过程话)⇒ 灰色一句说明,过程照样能展开看。
      if (res.attachments.length || res.replyParts?.length) messages.push({ id: nextId++, role: "cc", text: "", at: Date.now(), ...extras })
      else {
        if (res.narration.length) messages.push({ id: nextId++, role: "cc", text: "", at: Date.now(), ...extras })
        messages.push({ id: nextId++, role: "system", text: "（CC 这轮没有用文字回复）" })
      }
    } else {
      messages.push({ id: nextId++, role: "cc", text: replyText, at: Date.now(), ...extras })
      // Fire-and-forget: autoplay must not block clearing the "sending"
      // state or the compose box. Errors are handled inside speakAndPlay.
      if (voiceOut) speakAndPlay(deps, replyText).catch(() => {})
    }
    if(sharedSupported&&ownerReader){reconcileAfter=turnFirstId;reconcileUntil=nextId;try{await ownerReader.read()}catch{/* The next shared read reconciles the confirmed turn. */}}
  } catch (err) {
    pendingTimers.forEach(clearTimeout)
    messages = messages.filter(m => m.id !== pendingId)
    const raw = formatInvokeError(err)
    // 正在答微信或手机那边:收着,那一轮答完就发(acceptStream)。看不到那一轮在跑 ⇒ 照旧放回输入框。
    if (/session_busy/.test(raw) && ownerReader?.turn()) {
      messages = messages.filter(m => m.id !== turnFirstId)
      const later = followup.take()
      followup.add({ text, images })
      if (later) followup.add(later)
      return
    }
    // 没发出去:文字和图都放回去,后面接着说的也一起,直接再点发送就行。
    const later = followup.take()
    if (later) restoreDraft(later)
    restoreDraft({ text, images })
    const friendly = /session_busy/.test(raw)
      ? "CC 正在忙（可能在回微信），稍等再试"
      : /timed out/i.test(raw)
        ? "这轮想得太久，连接先断开了——回复可能已经发到微信；也可以再试一次"
        : raw
    messages.push({ id: nextId++, role: "error", text: friendly })
  } finally {
    sending = false
    reflectMic()
    renderMessages()
    const input = document.getElementById("converse-input")
    const scroll=document.getElementById("converse-scroll")
    const focused=document.activeElement
    if((!focused || focused===input || focused===document.body) && (!scroll || !conversationInteractionActive(scroll)))input?.focus()
  }
  flushFollowup(deps)
}

// ── images (2026-10-05) ────────────────────────────────────────────────

/** @param {string} text */
function imageNote(text) {
  const note = document.getElementById("converse-image-note")
  if (!note) return
  note.textContent = text
  note.hidden = !text
}

function renderPendingImages() {
  const host = document.getElementById("converse-images")
  if (!host) return
  host.hidden = pendingImages.length === 0
  host.innerHTML = pendingImages.map(img => img.mime.startsWith("image/")
    ? `<span class="converse-image-chip"><img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.name)}" /><button type="button" data-remove-image="${img.id}" aria-label="移除这张图片">×</button></span>`
    : `<span class="converse-image-chip converse-file-chip" title="${escapeHtml(img.name)}"><span>${escapeHtml(img.name)}</span><button type="button" data-remove-image="${img.id}" aria-label="移除这个文件">×</button></span>`).join("")
}

/** 读进来的文件里挑图片,超过张数 / 大小 / 格式的说一句,不悄悄丢。
 * @param {FileList|File[]|null|undefined} files @returns {Promise<boolean>} 有没有收下至少一张 */
export async function addImages(files) {
  const list = Array.from(files ?? [])
  if (!list.length) return false
  let skipped = ""
  let added = 0
  for (const file of list) {
    const mime = attachmentMime(file)
    if (!mime) { skipped = "只支持图片(PNG、JPEG、WebP、GIF、HEIC)和文档(PDF、文本、Markdown、CSV、JSON、Word、Excel、PPT)"; continue }
    if (file.size > IMAGE_MAX_BYTES) { skipped = "单个文件不能超过 10MB"; continue }
    if (pendingImages.length >= IMAGE_MAX) { skipped = `一次最多 ${IMAGE_MAX} 个`; break }
    const data_b64 = await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(file)
    })
    pendingImages.push({ id: nextImageId++, mime, data_b64: String(data_b64), url: mime.startsWith("image/") ? URL.createObjectURL(file) : "", name: file.name || "截图" })
    added++
  }
  imageNote(skipped)
  renderPendingImages()
  return added > 0
}

// ── event wiring ───────────────────────────────────────────────────────

/** Offer visible public discussion as unchecked preview candidates.
 * @param {Deps} deps */
async function delegateDraft(deps) {
  if (ccChatUnavailable() || !deps.onDelegate || sending || delegating || recording || transcribing || requestingMic) return
  const input = /** @type {HTMLTextAreaElement|null} */ (document.getElementById("converse-input"))
  if (!input?.value.trim()) return
  const draft = input.value
  delegating = true
  input.disabled = true
  reflectMic()
  let accepted = false
  try {
    const result = await deps.onDelegate({text: draft, visibleMessages: messages.flatMap(message => (message.role === 'user' || message.role === 'cc') && !message.matterId && !message.terminalId && !message.pending && message.text.trim() ? [{role: message.role, text: message.text}] : [])})
    accepted = !!result
    if (result) addConversationMatter(result.receipt.taskId, result.task.title, false)
    if (accepted && input.value === draft) input.value = ""
  } catch {
    messages.push({ id: nextId++, role: "system", text: "暂时无法交给 CC 做，要求已保留，请稍后再试。" })
    renderMessages()
  } finally {
    delegating = false
    input.disabled = false
    reflectMic()
    if (!accepted) input.focus()
  }
}

// ── search (2026-10-06,对标 Orca 会话历史搜索) ─────────────────────────

const SOURCE_LABEL = /** @type {Record<string,string>} */ ({ wechat: "微信", desktop: "电脑", phone: "手机", live: "", app: "电脑" })
/** @param {string} text @param {string} q */
function highlight(text, q) {
  const safe = escapeHtml(text.length > 600 ? text.slice(0, 600) + "…" : text)
  const needle = escapeHtml(q)
  return needle ? safe.split(needle).join(`<mark>${needle}</mark>`) : safe
}
/** @param {number} ms */
function hitTime(ms) {
  const d = new Date(ms), pad = (/** @type {number} */ n) => String(n).padStart(2, "0")
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
let searchSeq = 0,searchBefore='',searchQuery=''
/** @type {any[]} */let searchHits=[]
/** @param {Deps} deps @param {string} q */
async function runSearch(deps, q, before='') {
  const host = document.getElementById("converse-search-results")
  if (!host || !deps.invokeWorkbenchApi) return
  const query = q.trim()
  if (!query) { host.hidden = true; host.innerHTML = ""; return }
  const seq = ++searchSeq
  host.hidden = false
  host.innerHTML = '<p class="converse-search-note">正在搜…</p>'
  try {
    /** @type {any} */ const r=sharedSupported?await v1(deps.invokeWorkbenchApi,V1.conversation.window,{query:{q:query,before:before||undefined,limit:30}}):await v1(deps.invokeWorkbenchApi,V1.matter.ownerChatSearch,{query:{q:query,limit:30}})
    if (seq !== searchSeq) return
    const page=sharedSupported?[...(r.messages??[])].reverse():r.hits??[]
    searchHits=before?[...new Map([...searchHits,...page].map(h=>[h.messageId??h.id,h])).values()]:page;searchBefore=sharedSupported?r.earlier??'':'';searchQuery=query
    const hits=searchHits
    host.innerHTML = hits.length
      ? `<p class="converse-search-note">找到 ${hits.length} 条${hits.length >= 30 ? "(只显示最近 30 条)" : ""}</p><ol class="converse-search-list">${hits.map(h => `<li><div class="converse-search-meta">${h.kind === "user" ? "你" : "CC"} · ${hitTime(h.createdAt)}${h.source && SOURCE_LABEL[h.source] ? ` · ${SOURCE_LABEL[h.source]}` : ""}</div><div class="converse-search-text">${highlight(h.text, query)}</div>${sharedSupported&&h.messageId?`<button type="button" data-locate-message="${escapeHtml(h.messageId)}">回到原消息</button>`:''}</li>`).join("")}</ol>`
      : '<p class="converse-search-note">没有找到。换个词试试。</p>'
    if(searchBefore)host.insertAdjacentHTML('beforeend','<button type="button" data-search-earlier>更早的结果</button>')
  } catch {
    if (seq === searchSeq) host.innerHTML = '<p class="converse-search-note">暂时搜不了,稍后再试。</p>'
  }
}
/** @param {boolean} open */
function setSearchOpen(open) {
  const form = document.getElementById("converse-search"), btn = document.getElementById("converse-search-open"), host = document.getElementById("converse-search-results")
  if (form) form.hidden = !open
  if (btn) btn.hidden = open
  if (!open && host) { host.hidden = true; host.innerHTML = "" }
  if (open) /** @type {HTMLInputElement|null} */ (document.getElementById("converse-search-input"))?.focus()
}

/** @param {HTMLElement} root @param {Deps} deps */
function wireEvents(root, deps) {
  root.querySelector("#converse-search-open")?.addEventListener("click", () => setSearchOpen(true))
  root.querySelector("#converse-search-close")?.addEventListener("click", () => setSearchOpen(false))
  root.querySelector("#converse-search")?.addEventListener("submit", ev => {
    ev.preventDefault()
    void runSearch(deps, /** @type {HTMLInputElement|null} */ (document.getElementById("converse-search-input"))?.value ?? "")
  })
  root.querySelector("#converse-search-input")?.addEventListener("keydown", ev => { if (/** @type {KeyboardEvent} */ (ev).key === "Escape") setSearchOpen(false) })

  const scroll=root.querySelector("#converse-scroll")
  const latest=/** @type {HTMLButtonElement|null} */(root.querySelector("#converse-latest"))
  if(scroll instanceof HTMLElement){
    scroll.addEventListener("scroll",()=>syncConversationLatest(scroll,latest),{passive:true})
    latest?.addEventListener("click",()=>showConversationLatest(scroll,latest))
  }
  {const stop=mountMatterReferences(root,id=>deps.onOpenMatter?.(id));window.addEventListener?.('pagehide',stop,{once:true})}
  root.addEventListener('click', event => {
    const locate=/** @type {HTMLElement|null} */(/** @type {HTMLElement} */(event.target).closest('[data-locate-message]'))?.dataset.locateMessage
    if(locate){setSearchOpen(false);void locateConversationMessage(locate)}
    if(/** @type {HTMLElement} */(event.target).closest('[data-search-earlier]'))void runSearch(deps,searchQuery,searchBefore)
    const terminal=/** @type {HTMLElement|null} */(/** @type {HTMLElement} */(event.target).closest('[data-open-terminal]'))?.dataset.openTerminal
    if(terminal)deps.onOpenTerminal?.(terminal)
  })
  root.querySelector("#converse-delegate")?.addEventListener("click", () => { void delegateDraft(deps) })
  root.querySelector("#converse-send")?.addEventListener("click", () => {
    sendMessage(deps).catch(err => console.error("converse send failed", err))
  })

  const input = /** @type {HTMLTextAreaElement|null} */ (root.querySelector("#converse-input"))
  if (input && typeof ResizeObserver === 'function') {
    let width = 0
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width === width) return
      width = entry.contentRect.width
      resizeDraft(input)
    })
    observer.observe(input)
    window.addEventListener('pagehide', () => observer.disconnect(), { once: true })
  }
  root.querySelector("#converse-followup")?.addEventListener("click", ev => {
    if (!(/** @type {HTMLElement} */ (ev.target).closest("[data-take-followup]"))) return
    const draft = followup.take()
    if (draft) restoreDraft(draft)
    input?.focus()
  })
  input?.addEventListener("compositionstart", () => { composing = true })
  input?.addEventListener("compositionend", () => { composing = false })
  input?.addEventListener("blur", () => { composing = false })
  input?.addEventListener("input", reflectMic)
  input?.addEventListener("keydown", ev => {
    if (ev.key !== "Enter" || ev.shiftKey || ev.isComposing || composing || ev.keyCode === 229) return
    ev.preventDefault()
    sendMessage(deps).catch(err => console.error("converse send failed", err))
  })

  // 截图:粘贴(⌘V)或拖进对话区都收;只拦图片,文字照常粘。
  input?.addEventListener("paste", (ev) => {
    const files = /** @type {ClipboardEvent} */ (ev).clipboardData?.files
    if (!files?.length || ![...files].some(f => !!attachmentMime(f))) return
    ev.preventDefault()
    void addImages(files).then(() => input.focus())
  })
  root.addEventListener("dragover", (ev) => {
    const types = /** @type {DragEvent} */ (ev).dataTransfer?.types
    if (types && [...types].includes("Files")) { ev.preventDefault(); root.classList.add("is-dragover") }
  })
  root.addEventListener("dragleave", (ev) => { if (ev.target === root) root.classList.remove("is-dragover") })
  root.addEventListener("drop", (ev) => {
    const files = /** @type {DragEvent} */ (ev).dataTransfer?.files
    root.classList.remove("is-dragover")
    if (!files?.length) return
    ev.preventDefault()
    void addImages(files).then(added => { if (added) input?.focus() })
  })
  root.querySelector("#converse-images")?.addEventListener("click", (ev) => {
    const btn = /** @type {HTMLElement} */ (ev.target).closest("[data-remove-image]")
    if (!(btn instanceof HTMLElement)) return
    const id = Number(btn.dataset.removeImage)
    const gone = pendingImages.find(i => i.id === id)
    if (gone) URL.revokeObjectURL(gone.url)
    pendingImages = pendingImages.filter(i => i.id !== id)
    imageNote("")
    renderPendingImages()
    input?.focus()
  })

  root.querySelector("#converse-voice-toggle")?.addEventListener("click", () => {
    setVoiceOut(!voiceOut)
  })

  root.querySelector("#converse-cancel-recording")?.addEventListener("click", () => {
    if (!recording) return
    discardRecording = true
    mediaRecorder?.stop()
  })

  root.querySelector("#converse-mic")?.addEventListener("click", () => {
    toggleMic(deps).catch(err => console.error("converse mic failed", err))
  })

  const act = messageActions(deps)
  // Delegated so appended and updated replies share one handler.
  root.querySelector("#converse-scroll")?.addEventListener("click", (ev) => {
    const target = ev.target
    if (!(target instanceof Element)) return
    const placeLabel = target.closest('[data-converse-place]')
    if (placeLabel instanceof HTMLElement && placeLabel.dataset.conversePlace) { act.openPlace(placeLabel.dataset.conversePlace); return }
    const starter = target.closest(".converse-starter")
    if (starter instanceof HTMLElement) {
      const input = /** @type {HTMLTextAreaElement|null} */ (document.getElementById("converse-input"))
      if (input) {
        input.value = starter.dataset.starter ?? starter.textContent ?? ""
        input.focus()
        input.dispatchEvent(new Event("input", { bubbles: true }))
      }
      return
    }
    const localFile = target.closest('[data-local-file]')
    if (localFile instanceof HTMLElement) { act.openLocalFile(Number(localFile.dataset.msgId), Number(localFile.dataset.localFile)); return }
    const image = target.closest('.converse-user-image')
    if (image instanceof HTMLElement) { act.openImage(Number(image.dataset.msgId), Number(image.dataset.image)); return }
    const historyFile = target.closest('.converse-history-file')
    if (historyFile instanceof HTMLElement) { act.openAttachment(Number(historyFile.dataset.msgId), Number(historyFile.dataset.att)); return }
    const play = target.closest(".converse-att-play")
    if (play instanceof HTMLElement) { act.playVoice(Number(play.dataset.msgId), Number(play.dataset.att)); return }
    const reveal = target.closest(".converse-att-reveal")
    if (reveal instanceof HTMLElement) { act.reveal(reveal.dataset.fileRef ?? ""); return }
    const btn = target.closest(".voice-replay-btn")
    if (btn instanceof HTMLElement) act.speak(Number(btn.dataset.msgId), btn.dataset.replyPart === undefined ? undefined : Number(btn.dataset.replyPart))
  })
  const invokeApi = deps.invokeWorkbenchApi
  pictures = invokeApi ? createChatPictures({
    read: (messageId, index, maxBytes) => readOwnerChatFile(invokeApi, messageId, index, maxBytes),
    changed: () => renderReading(),
    inUse: () => new Set(messages.flatMap(m => m.messageId ? [m.messageId] : [])),
  }) : null
  const retry = /** @type {HTMLButtonElement|null} */ (root.querySelector('#converse-view-retry'))
  if (retry) sharedThread = createSharedThread({
    button: retry, actions: act, referenceHtml: m => messageHtml(m),
    rowsOf: list => threadRows(list, { names: replyAgentNames, placeOf, pictureOf: (m, index) => {
      const a = m.attachments?.[index]
      if (!pictures || !m.messageId || !a || !(a.kind === 'sticker' ? a.file : a.kind === 'file' && isPictureName(a.name))) return undefined
      return pictures.get(m.messageId, sourceIndex(m, index))
    } }),
    repaint: () => renderReading({ follow: true }),
    wantPicture: (id, index) => { const m = messages.find(one => one.id === id); if (m?.messageId) pictures?.want(m.messageId, sourceIndex(m, index)) },
  })
}

/** 画面上第几个附件 → 存着的第几个(读不懂的那几个没画)。 @param {ConverseMsg} m @param {number} index */
function sourceIndex(m, index) { return m.attachmentSourceIndexes?.[index] ?? index }

/** 点开一条消息里的东西:两种画面走同一份。 @param {Deps} deps */
function messageActions(deps) {
  const find = (/** @type {number} */ id) => messages.find(m => m.id === id)
  const wordsOf = (/** @type {number} */ id, /** @type {number|undefined} */ part) => {
    const m = find(id)
    return (part === undefined ? m?.text : m?.replyParts?.[part]?.text) ?? ''
  }
  return {
    openPlace(/** @type {string} */ key) {
      placeNavigation?.selectKey(key)
      document.getElementById('thing-name')?.focus()
    },
    openLocalFile(/** @type {number} */ id, /** @type {number} */ index) {
      const file = find(id)?.uploadedFiles?.[index]
      if (file) openLocalConversationFile(deps, file)
    },
    openImage(/** @type {number} */ id, /** @type {number} */ index) {
      const src = find(id)?.images?.[index]
      if (src) openConversationImage(src)
    },
    openAttachment(/** @type {number} */ id, /** @type {number} */ index) {
      const m = find(id), a = m?.attachments?.[index]
      if (m?.messageId && a && (a.kind === 'file' || a.kind === 'sticker')) openOwnerChatFile(deps, m.messageId, sourceIndex(m, index), a.kind === 'file' ? a.name : a.label, pictures?.file(m.messageId, sourceIndex(m, index)))
    },
    playVoice(/** @type {number} */ id, /** @type {number} */ index) {
      const a = find(id)?.attachments?.[index]
      if (a?.kind === "voice") speakAndPlay(deps, a.text).catch(() => {})
    },
    reveal(/** @type {string} */ ref) {
      Promise.resolve(deps.invoke("reveal_reply_file", { token: ref })).catch(err => {
        const raw = formatInvokeError(err)
        messages.push({ id: nextId++, role: "system", text: /reply_file_missing/.test(raw) ? "这个文件已经不在原来的位置了" : /reply_file_unknown/.test(raw) ? "重新打开应用后找不到这个文件了,可以在微信或文件夹里找" : "暂时无法在访达中显示" })
        renderMessages()
      })
    },
    speak(/** @type {number} */ id, /** @type {number|undefined} */ part) {
      if (find(id)) speakAndPlay(deps, wordsOf(id, part)).catch(() => {})
    },
    async copy(/** @type {number} */ id, /** @type {number|undefined} */ part) {
      try { await navigator.clipboard.writeText(wordsOf(id, part)); return true } catch { return false }
    },
  }
}

// ── entry point ────────────────────────────────────────────────────────

/** @type {Deps|null} */ let lastInitDeps = null

/** 重新拉取共享对话（如手从离线/未开通切回可连家里）。 */
export function refreshSharedConversation() {
  const root = document.getElementById("converse-root")
  if (!lastInitDeps || !root || root.dataset.ready !== "true") return
  ownerReader?.destroy()
  ownerReader = null
  sharedSupported = false
  streamRows.clear()
  sharedHistoryReady = loadSharedHistory(lastInitDeps)
}

/**
 * Initialise the "跟 CC 说" pane. Idempotent — guarded by root.dataset.ready
 * so re-entry (pane re-switch) doesn't double-wire or wipe the in-memory
 * message list. On first init it renders the skeleton and wires events.
 * @param {Deps} deps
 */
export function initConversePage(deps, { focus = true } = {}) {
  const root = document.getElementById("converse-root")
  if (!root) return
  if (root.dataset.ready === "true") {
    const input = document.getElementById("converse-input")
    if (focus && input instanceof HTMLElement) input.focus()
    return
  }
  root.dataset.ready = "true"
  lastInitDeps = deps
  const unsent = recoverUnsent()
  renderSkeleton(root, deps)
  wireEvents(root, deps)
  if (ccChatUnavailable()) reflectConversationAvailability()
  if (unsent) restoreDraft({ text: unsent, images: [] })
  root.querySelector('#converse-earlier')?.addEventListener('click', async () => {
    if (!ownerReader || !earlierCursor) return
    try { await ownerReader.read({before: earlierCursor}) } catch { /* Keep the cursor for retry. */ }
  })
  root.querySelector('#converse-later')?.addEventListener('click', async () => {
    if (!laterCursor || !ownerReader) return
    try { await ownerReader.read({after: laterCursor}) } catch { /* Keep the cursor for retry. */ }
  })
  let stopConfirmation=''
  root.querySelector('#converse-stop')?.addEventListener('click',async()=>{const turn=ownerReader?.turn();if(!turn)return;const button=/** @type {HTMLButtonElement} */(root.querySelector('#converse-stop'));if(stopConfirmation!==turn){stopConfirmation=turn;button.textContent='再点一次，确认停止';return}try{await ownerReader?.stop(turn);button.textContent='停止这一轮';stopConfirmation=''}catch{button.textContent='这一轮已经结束或换了一轮，请刷新'}})
  syncVoiceToggleUI()
  reflectComposerPlaceholder()
  reflectMic()
  renderMessages()
  sharedThread?.start()
  sharedHistoryReady = loadSharedHistory(deps)
  const modelHost = root.querySelector('[data-chat-model]')
  if (deps.invokeWorkbenchApi && modelHost instanceof HTMLElement) mountChatModelMenu(modelHost, deps.invokeWorkbenchApi)
  if (deps.invokeWorkbenchApi) void loadReplyAgentNames(deps.invokeWorkbenchApi).then(names => {
    if (document.getElementById('converse-root') !== root) return
    replyAgentNames = names; updateReplyAvatarNames(root,names)
    if (sharedThread?.surface()) renderReading({ preserve: true })
  })
  const input = document.getElementById("converse-input")
  if (focus && input instanceof HTMLElement) input.focus()
}

/** Stable identity across search/open/receipt paths; historical references are never attributed as old CC speech.
 * @param {string} id @param {string} title @param {boolean} [historical] */
export function addConversationMatter(id,title,historical = true) {
  if (!messages.some(m => m.matterId === id)) messages.push({id:nextId++,role:'cc',text:title,matterId:id,historical,at:Date.now()})
  renderMessages()
  // paintConversation preserves an older reading position and announces unread changes.
  // Opening a process or topic must not force the underlying conversation to the end.
}

/** Returns false when a legacy daemon cannot reach the requested message.
 * @param {string} messageId @param {()=>boolean} [reveal] */
export async function locateConversationMessage(messageId, reveal) {
  if (!messageId) return
  await sharedHistoryReady
  let message = messages.find(m => m.messageId === messageId)
  if (!message) {
    if (!ownerReader || !sharedSupported) return false
    await ownerReader.read({ anchor: messageId })
    message = messages.find(m => m.messageId === messageId)
  }
  if (!message || (reveal && !reveal())) return
  const node = sharedThread?.row(message.id) ?? document.querySelector(`[data-converse-message="${message.id}"]`)
  node?.scrollIntoView?.({ block: 'center' })
  if (node instanceof HTMLElement) { node.tabIndex = -1; node.focus({ preventScroll: true }) }
  return true
}

/** The plus menu is the visible home of delegation; retain the same draft/receipt logic.
 * @param {Deps} deps */
export async function openConversationDelegation(deps){
  if(ccChatUnavailable()||sending||delegating||recording||transcribing||requestingMic)return
  const input=/** @type {HTMLTextAreaElement|null} */(document.getElementById('converse-input'))
  if(input?.value.trim())return delegateDraft(deps)
  return deps.onDelegate?.({text:'',visibleMessages:messages.flatMap(message=>(message.role==='user'||message.role==='cc')&&!message.matterId&&!message.terminalId&&!message.pending&&message.text.trim()?[{role:message.role,text:message.text}]:[])})
}

/** @param {import('./conversation-sessions.js').Session} session */
export function addConversationTerminal(session){
  if(!messages.some(message=>message.terminalId===session.session_id))messages.push({id:nextId++,role:'cc',text:session.project||'电脑上的会话',terminalId:session.session_id})
  renderMessages()
  document.querySelector(`[data-terminal-reference="${CSS.escape(session.session_id)}"]`)?.scrollIntoView({block:'nearest'})
}
