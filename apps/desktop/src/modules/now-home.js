// @ts-check
// 够得着 daemon 就在身边;presence.offline 指微信外发,不变暗。
/** @param {{presence:string}|null} p */
export function ccPresence(p) {
  return p && p.presence !== 'down' ? 'here' : 'away'
}

// 左栏连接状态:与 CC 明暗同一个信号。还没拉到第一拍 ⇒ 灰「正在连接…」(poller 失败时发的是 presence:'down',不是 null);
// daemon 没跑 ⇒ 红;presence down ⇒ 红;两边都通才绿。
/** @param {{alive:boolean}|null|undefined} daemon @param {{presence:string}|null} presence
 * @param {{text:string,stale:boolean,idle?:boolean}} [situation] @param {number} [needsYou] */
export function nowStatusLine(daemon, presence, situation, needsYou = 0) {
  if (!daemon || !presence) return { cls: /** @type {'unknown'} */ ('unknown'), text: '正在连接…' }
  if (!daemon.alive) return { cls: /** @type {'bad'} */ ('bad'), text: 'CC 没在运行' }
  if (ccPresence(presence) === 'away') return { cls: /** @type {'bad'} */ ('bad'), text: 'CC 不在身边' }
  // 2026-10-06:以前 offline(微信发不出去)/ degraded(可选子系统没起来)也报绿「运行中」—— 在家,但不全好。
  // 点这一行打开「CC 现在怎么样」看是哪一项。
  const warning = presence.presence === 'offline' ? '微信发不出去' : presence.presence === 'degraded' ? '有功能没起来' : ''
  if (warning && (!situation?.text || situation.stale)) return { cls: /** @type {'warn'} */ ('warn'), text: warning }
  if (situation?.stale) return { cls: /** @type {'unknown'} */ ('unknown'), text: '暂时读不到任务列表' }
  // 面板标题下面紧跟着连接问题的入口，不重复报数。
  const issuesOnly = situation?.idle && needsYou > 0
  const text = issuesOnly ? `有 ${needsYou} 个连接问题。` : situation?.text || '运行中'
  if (warning) return { cls: /** @type {'warn'} */ ('warn'), text: warning, railText: text, panelText: issuesOnly ? '' : text }
  return { cls: /** @type {'ok'} */ ('ok'), text, ...(issuesOnly ? { panelText: '' } : {}) }
}

/** @param {HTMLElement} banner @param {boolean} hand @param {import('@wechat-cc/protocol').ConnectionsT['homeConnection']} connection @param {import('@wechat-cc/protocol').ConnectionsT['homeEntry']} [homeEntry] */
export function renderHandBanner(banner, hand, connection, homeEntry) {
  banner.hidden = !hand
  if (!hand) return
  const text = homeEntry === 'not_own' ? '未设为我的电脑'
    : homeEntry === 'unsupported' ? '家里版本较旧'
    : connection === 'connected' ? '连着家里的电脑'
    : connection === 'disconnected' ? '现在连不上家里的电脑'
    : '家里的电脑'
  const label = banner.querySelector('.hand-home')
  if (label && label.textContent !== text) label.textContent = text
  banner.setAttribute('aria-label', `这台是 CC 的手，${text}`)
}
