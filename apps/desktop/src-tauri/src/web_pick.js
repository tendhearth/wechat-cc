// 网页点选:放进「点选网页」那个窗口的每一页里(src/web_pick.rs)。主人点一处,记下是哪个元素;别的都不做。
// 这段和网页的脚本在同一个世界里:网页能冒充它。所以它只交得出「点了什么」,发不发、发给谁、说什么都在 CC 的窗口里由主人定。
(() => {
  if (window.top !== window || window.__ccPick) return
  let armed = false, frozen = false, off = false, pick = null, ready = false, layer, box, tag
  const cut = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

  function draw(el) {
    if (!layer) {
      layer = document.createElement('div')
      layer.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none'
      const root = layer.attachShadow({ mode: 'closed' })
      box = document.createElement('div'); tag = document.createElement('div')
      box.style.cssText = 'position:fixed;box-sizing:border-box;border:2px solid #d9623b;border-radius:4px;background:rgba(217,98,59,.12)'
      tag.style.cssText = 'position:fixed;max-width:60vw;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;padding:2px 8px;border-radius:4px;background:#d9623b;color:#fff;font:12px/18px -apple-system,sans-serif'
      root.append(box, tag)
    }
    if (!layer.isConnected) document.documentElement.append(layer)
    layer.style.display = el ? 'block' : 'none'
    if (!el) return
    const r = el.getBoundingClientRect()
    box.style.left = r.left + 'px'; box.style.top = r.top + 'px'; box.style.width = r.width + 'px'; box.style.height = r.height + 'px'
    tag.textContent = step(el); tag.style.left = Math.max(0, r.left) + 'px'; tag.style.top = (r.top > 24 ? r.top - 24 : Math.min(r.bottom + 2, innerHeight - 24)) + 'px'
  }

  const step = el => {
    const test = el.getAttribute('data-testid')
    if (el.id) return `${el.localName}#${CSS.escape(el.id)}`
    if (test) return `${el.localName}[data-testid="${cut(test, 60)}"]`
    return el.localName + [...el.classList].slice(0, 2).map(c => '.' + CSS.escape(c)).join('')
  }
  function selector(el) {
    const path = []
    for (let n = el; n && n.localName !== 'html' && path.length < 5; n = n.parentElement ?? n.getRootNode().host) {
      const same = n.parentElement ? [...n.parentElement.children].filter(c => c.localName === n.localName) : []
      path.unshift(step(n) + (!n.id && same.length > 1 ? `:nth-of-type(${same.indexOf(n) + 1})` : ''))
      if (n.id) break
    }
    return path.join(' > ')
  }
  // 开发版的 React / Vue / Svelte 会在元素上留着它是哪段代码画的;没有就不说。
  function code(el) {
    let component = ''
    for (let n = el; n; n = n.parentElement) {
      const key = Object.keys(n).find(k => k.startsWith('__reactFiber$'))
      for (let f = key && n[key]; f; f = f.return) {
        const type = f.type?.render ?? f.type
        if (!component && typeof type === 'function') component = type.displayName || type.name || ''
        if (f._debugSource?.fileName) return { source: `${f._debugSource.fileName}:${f._debugSource.lineNumber}`, component }
      }
      if (key) return { component }
      const vue = n.__vueParentComponent?.type
      if (vue?.__file) return { source: vue.__file, component: vue.__name || vue.name }
      const svelte = n.__svelte_meta?.loc
      if (svelte?.file) return { source: `${svelte.file}:${svelte.line}` }
    }
    return {}
  }

  const inside = e => { const el = e.composedPath()[0]; return el instanceof Element ? el : el?.parentElement ?? null }
  const hold = e => { e.preventDefault(); e.stopImmediatePropagation() }
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'dblclick', 'auxclick', 'contextmenu', 'dragstart']) addEventListener(type, e => { if (armed) hold(e) }, { capture: true, passive: false })
  addEventListener('mousemove', e => { if (armed && !frozen) draw(inside(e)) }, true)
  addEventListener('scroll', () => { if (armed && !frozen) draw(null) }, true)
  addEventListener('keydown', e => { if (armed && e.key === 'Escape') { hold(e); off = true; draw(null) } }, true)
  addEventListener('click', e => {
    if (!armed) return
    hold(e)
    const el = e.isTrusted && !frozen ? inside(e) : null
    if (!el) return
    draw(el)
    const said = code(el)
    pick = { selector: cut(selector(el), 400), text: cut(el.innerText || el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('placeholder'), 120), title: cut(document.title, 80), source: cut(said.source, 300), component: cut(said.component, 80) }
    frozen = true; ready = false
    // 框画上了才交出去:接着就要截图
    const done = () => { ready = true }
    requestAnimationFrame(() => requestAnimationFrame(done)); setTimeout(done, 250)
  }, true)

  Object.defineProperty(window, '__ccPick', { value: Object.freeze({
    /** CC 每隔一会儿来问一次:现在要不要点选;点到了就把那一份带走。下一次来问时截图已经拍完,框才放开。 */
    poll(on) {
      if (on !== armed) { armed = on; off = false; pick = null; frozen = false; draw(null) }
      const reply = { off }
      if (pick && ready) { reply.pick = pick; pick = null } else if (!pick && frozen) { frozen = false; draw(null) }
      return JSON.stringify(reply)
    },
  }) })
})()
