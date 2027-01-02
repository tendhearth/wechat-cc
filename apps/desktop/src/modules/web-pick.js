// @ts-check
/// <reference lib="dom" />
/**
 * 网页点选(2027-01-02):在终端会话的输入框边上打开这个项目正开着的本机网页,点一处,截图和「点的是哪个元素」就进到
 * 这条会话的输入框;主人写完一句自己点发。网页那个窗口在 src-tauri/src/web_pick.rs,它交回来的字不可信,这里只当字显示和附上。
 */
import { V1, v1 } from '../daemon-client.js'

/** @typedef {{selector:string,text:string,title:string,source:string,component:string}} Pick */
/** @typedef {{open:boolean,off:boolean,url:string,pick?:Pick,image?:string}} Reply */
/** @typedef {{key:number,url:string,pick:Pick,image?:string}} Picked */
/** @typedef {(method:any,path:string,body?:any)=>Promise<any>} Call */
const MAX = 3
/** 一次只有一条会话在点选:换一条点开,前一条就停下。 @type {(()=>void)|null} */ let stopOther = null

/** 附在那句话后面给执行者看的。 @param {Picked} p */
export function describePick({ url, pick }) {
  const at = [pick.source, pick.component && `组件 ${pick.component}`].filter(Boolean).join('，')
  return [`【网页点选】${url}`, `元素：${pick.selector}${pick.text ? `，上面写着「${pick.text}」` : ''}`, ...(at ? [`代码：${at}`] : [])].join('\n')
}

/** 桌面 app、而且是 Mac 才有。 */
export function webPickInvoke() {
  const invoke = /** @type {any} */ (window).__TAURI__?.core?.invoke
  return invoke && /Mac/.test(navigator.platform) ? /** @type {(cmd:string,args?:Record<string,unknown>)=>Promise<any>} */ (invoke) : null
}

/** @param {{form:HTMLFormElement,input:HTMLTextAreaElement,before:HTMLElement,call:Call,id:string,takesImages:()=>boolean,usable:()=>boolean,note:(text:string)=>void}} d */
export function createWebPick({ form, input, before, call, id, takesImages, usable, note }) {
  const invoke = webPickInvoke()
  /** @type {Picked[]} */ let picks = []
  let on = false, alive = true, key = 0
  if (!invoke) return { stage: async () => null, dispose() {} }

  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'desk-text-button thing-pick'
  button.title = '打开这个项目的本机网页，点一处发给这条会话'
  const panel = document.createElement('div')
  panel.className = 'thing-pick-panel'
  panel.hidden = true
  const chips = document.createElement('div')
  chips.className = 'thing-picks'
  chips.hidden = true
  before.before(button)
  form.before(panel, chips)

  function draw() {
    button.textContent = on ? '停止点选' : '点选网页'
    button.setAttribute('aria-pressed', String(on))
    chips.hidden = !picks.length
    chips.replaceChildren(...picks.map(p => {
      const chip = document.createElement('span')
      chip.className = 'thing-pick-chip'
      if (p.image) {
        const image = document.createElement('img')
        image.src = `data:image/jpeg;base64,${p.image}`
        image.alt = '网页截图'
        chip.append(image)
      }
      const label = document.createElement('span')
      label.textContent = p.pick.text || p.pick.selector.split(' > ').at(-1) || '网页上的一处'
      label.title = describePick(p)
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.textContent = '×'
      remove.setAttribute('aria-label', `移除「${label.textContent}」`)
      remove.onclick = () => { picks = picks.filter(x => x.key !== p.key); draw() }
      chip.append(label, remove)
      return chip
    }))
  }

  function stop() {
    if (!on) return
    on = false
    if (stopOther === stop) stopOther = null
    void invoke?.('web_pick_poll', { armed: false }).catch(() => {})
    if (alive) draw()
  }
  async function watch() {
    while (on) {
      /** @type {Reply} */ let said
      try { said = await /** @type {NonNullable<typeof invoke>} */ (invoke)('web_pick_poll', { armed: true }) } catch { break }
      if (!on) return
      if (!said.open || said.off || !usable()) break
      if (said.pick) {
        picks = [...picks, { key: ++key, url: said.url, pick: said.pick, ...(said.image ? { image: said.image } : {}) }].slice(-MAX)
        note(said.image ? '' : '截图没拍成，只带上了位置')
        draw()
        // 点到了就把 CC 拿到前面来,接着写那句话;还想点别的,回网页再点就是
        void invoke?.('show_main_window', {}).catch(() => {})
        input.focus({ preventScroll: true })
      }
      await new Promise(r => setTimeout(r, 250))
    }
    stop()
  }
  /** @param {string} url */
  async function open(url) {
    try { await invoke?.('web_pick_open', { url }) } catch (error) {
      const why = String(error)
      note(/local_only/.test(why) ? '只能打开这台电脑上的网页，比如 localhost:5173' : /not found|not allowed/i.test(why) ? '先把桌面 app 更新到新版' : '网页没打开，再试一次')
      return
    }
    panel.hidden = true
    note('')
    stopOther?.()
    stopOther = stop
    on = true
    draw()
    void watch()
  }

  button.onclick = async () => {
    if (on) { stop(); return }
    if (!panel.hidden) { panel.hidden = true; return }
    button.disabled = true
    /** @type {{here:boolean,pages:Array<{url:string,title?:string}>}|null} */ let found = null
    try { found = await v1(call, V1.cli.pages, { query: { session_id: id } }) } catch { /* 找不到也能自己写地址 */ }
    button.disabled = false
    if (!alive) return
    if (found && !found.here) { note('这条会话在另一台电脑上，去那台的 CC 里点选'); return }
    const list = (found?.pages ?? []).map(p => {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'thing-pick-page'
      const host = p.url.replace(/^https?:\/\//, '').replace(/\/$/, '')
      item.textContent = p.title ? `${p.title} · ${host}` : host
      item.onclick = () => void open(p.url)
      return item
    })
    const own = document.createElement('form')
    own.className = 'thing-pick-own'
    const address = document.createElement('input')
    address.type = 'text'
    address.placeholder = 'localhost:5173'
    address.setAttribute('aria-label', '网页地址')
    const go = document.createElement('button')
    go.type = 'submit'
    go.textContent = '打开'
    own.append(address, go)
    own.onsubmit = event => { event.preventDefault(); if (address.value.trim()) void open(address.value.trim()) }
    const say = document.createElement('p')
    say.textContent = list.length ? '打开哪一个？' : '没看到这个项目开着的网页。写上地址也行。'
    panel.replaceChildren(say, ...list, own)
    panel.hidden = false
    const first = /** @type {HTMLElement} */ (list[0] ?? address)
    first.focus({ preventScroll: true })
  }
  panel.addEventListener('keydown', event => { if (event.key === 'Escape') { panel.hidden = true; button.focus() } })
  draw()

  return {
    /** 发之前:把截图交给 CC 暂存。回附在话后面的字和图的编号;没点过 ⇒ null。图没传成就抛,这一句一个字都没发。 */
    async stage() {
      if (!picks.length) return null
      const sent = picks, draftId = crypto.randomUUID()
      /** @type {string[]} */ const attachmentIds = []
      if (takesImages()) for (const [i, p] of sent.entries()) {
        if (!p.image) continue
        const attachment = crypto.randomUUID()
        try { await v1(call, V1.workbench.uploadAttachment, { body: { id: attachment, draftId, name: `网页点选-${i + 1}.jpg`, mime: 'image/jpeg', base64: p.image } }) } catch { throw Error('pick_upload') }
        attachmentIds.push(attachment)
      }
      return { text: sent.map(describePick).join('\n\n'), body: attachmentIds.length ? { draftId, attachmentIds } : {}, sent: () => { picks = picks.filter(p => !sent.includes(p)); if (alive) draw() }, back: () => { picks = [...sent, ...picks].slice(-MAX); if (alive) draw() } }
    },
    dispose() { alive = false; stop() },
  }
}
