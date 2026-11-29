// @ts-check
import { V1, v1 } from '../daemon-client.js'
import { escapeHtml } from '../view.js'

const copy = {
  zh: {
    title: '账号', intro: '登录 Tendhearth 账号，把这台电脑加入账号。', login: '登录', logout: '退出',
    instructions: '在浏览器里登录后，手动输入这个码确认。', browser: '在浏览器打开', cancel: '取消',
    copy: '复制短码', copied: '已复制', copyFailed: '复制失败，可以手动选中短码。',
    joining: '正在加入…', joined: '这台电脑已加入', notJoined: '这台电脑还没加入', retry: '重试', retryEmail: '重试读取邮箱', signedIn: '已登录',
    reauth: '请重新登录 Tendhearth 账号。', unavailable: '暂时读不到账号状态。',
    actionFailed: '操作没完成，请再试一次。', browserFailed: '打不开浏览器，请再试一次。',
    errors: {
      account_unavailable: '暂时连不上 Tendhearth 账号服务。',
      account_storage_failed: '这台电脑没能保存账号状态。',
      account_login_expired: '登录码已过期。',
      account_login_denied: '浏览器中拒绝了这次登录。',
      account_login_cancelled: '这次登录已取消或被另一次登录替换。',
      account_reauth_required: '请重新登录 Tendhearth 账号。',
      account_logout_unconfirmed: '本机已退出，服务端没确认。',
    },
  },
  en: {
    title: 'Account', intro: 'Sign in to Tendhearth to add this computer to your account.', login: 'Sign in', logout: 'Sign out',
    instructions: 'After signing in in your browser, enter this code by hand to confirm.', browser: 'Open in browser', cancel: 'Cancel',
    copy: 'Copy code', copied: 'Copied', copyFailed: 'Couldn’t copy. You can select the code by hand.',
    joining: 'Joining…', joined: 'This computer has joined', notJoined: 'This computer hasn’t joined yet', retry: 'Try again', retryEmail: 'Retry loading email', signedIn: 'Signed in',
    reauth: 'Please sign in to Tendhearth again.', unavailable: 'Couldn’t read your account status.',
    actionFailed: 'Couldn’t finish that. Please try again.', browserFailed: 'Couldn’t open the browser. Please try again.',
    errors: {
      account_unavailable: 'Tendhearth account service is temporarily unavailable.',
      account_storage_failed: 'This computer couldn’t save your account status.',
      account_login_expired: 'The sign-in code has expired.',
      account_login_denied: 'Sign-in was denied in the browser.',
      account_login_cancelled: 'This sign-in was cancelled or replaced by another attempt.',
      account_reauth_required: 'Please sign in to Tendhearth again.',
      account_logout_unconfirmed: 'Signed out on this computer. The server hasn’t confirmed it.',
    },
  },
}

/** @typedef {import('@wechat-cc/protocol/desktop-api').AccountStatus} Status */

const actions = {
  login: V1.account.login, cancel: V1.account.cancel, join: V1.account.join, logout: V1.account.logout,
}

/**
 * @param {{host: HTMLElement, call: (method: 'GET'|'POST', path: string) => Promise<unknown>,
 *   isOpen: () => boolean, openUrl: (url: string) => Promise<unknown>,
 *   writeClipboard: (text: string) => Promise<void>, language: string}} deps
 */
export function mountAccountSetting({ host, call, isOpen, openUrl, writeClipboard, language }) {
  const lang = /^en\b/i.test(language) ? 'en' : 'zh'
  const t = copy[lang]
  host.lang = lang
  host.hidden = true
  host.innerHTML = '<div data-account-content></div><p class="setting-feedback" role="status"></p>'
  const content = /** @type {HTMLElement} */ (host.querySelector('[data-account-content]'))
  const feedback = /** @type {HTMLElement} */ (host.querySelector('[role="status"]'))
  /** @type {Status | undefined} */
  let current
  let markup = ''
  /** @type {string | undefined} */
  let actionError
  let changing = false
  let reading = false
  let revision = 0
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer

  const line = (/** @type {string} */ text) => `<p class="drawer-section-help">${text}</p>`
  const button = (/** @type {string} */ action, /** @type {string} */ label, secondary = false) =>
    `<button type="button" data-account-action="${action}" class="btn${secondary ? ' ghost' : ''}">${label}</button>`
  /** @param {...string} buttons */
  const row = (...buttons) => `<div class="account-setting-actions">${buttons.join('')}</div>`

  function render() {
    let next
    switch (current?.state) {
      case 'disabled':
        actionError = undefined
        next = ''
        break
      case 'pending':
        next = `<p class="account-setting-code"><code>${escapeHtml(current.userCode)}</code></p>` + line(t.instructions)
          + row(button('browser', t.browser), button('copy', t.copy, true), button('cancel', t.cancel, true))
        break
      case 'signed_in':
        next = line(escapeHtml(current.email ?? t.signedIn)) + line(current.joining ? t.joining : current.joined ? t.joined : t.notJoined)
          + row(...(!current.joining && (!current.joined || !current.email)
            ? [button('join', current.joined ? t.retryEmail : t.retry)] : []), button('logout', t.logout, true))
        break
      case 'signed_out':
      case 'reauth_required':
        next = line(current.state === 'reauth_required' ? t.reauth : t.intro) + row(button('login', t.login))
        break
      default: next = line(t.unavailable)
    }
    host.hidden = current?.state === 'disabled'
    if (!host.hidden) next = `<h3>${t.title}</h3>` + next
    const error = actionError ?? (current && 'error' in current ? current.error : undefined)
    if (error && Object.hasOwn(t.errors, error)) next += line(t.errors[/** @type {keyof typeof t.errors} */ (error)])
    if (next === markup) return
    markup = next
    feedback.textContent = ''
    content.innerHTML = next
  }

  function schedule() {
    clearTimeout(timer)
    if (isOpen() && current?.state !== 'disabled') {
      timer = setTimeout(refresh, current?.state === 'pending' || (current?.state === 'signed_in' && current.joining) ? 1000 : 5000)
    }
  }

  async function refresh() {
    if (!isOpen() || changing || reading) return
    reading = true
    const started = revision
    try {
      const result = /** @type {Status} */ (await v1(call, V1.account.status))
      if (started !== revision) return
      current = result
      render()
    } catch {
      if (started !== revision) return
      if (current?.state !== 'disabled') {
        current = undefined
        render()
      }
    } finally {
      reading = false
      schedule()
    }
  }

  /** @param {string} url */
  async function openVerification(url) {
    try { await openUrl(url) } catch { feedback.textContent = t.browserFailed }
  }

  content.addEventListener('click', async event => {
    const target = /** @type {HTMLElement | null} */ (event.target)
    const action = target?.closest('button')?.dataset.accountAction
    if (!action || changing) return
    if (current?.state === 'pending' && action === 'browser') {
      await openVerification(current.verificationUri)
      return
    }
    if (current?.state === 'pending' && action === 'copy') {
      try { await writeClipboard(current.userCode); feedback.textContent = t.copied }
      catch { feedback.textContent = t.copyFailed }
      return
    }
    if (!Object.hasOwn(actions, action)) return
    changing = true
    revision++
    feedback.textContent = ''
    content.querySelectorAll('button').forEach(button => { button.disabled = true })
    try {
      const args = action === 'cancel' && current?.state === 'pending' ? { query: { attempt: current.attemptId } } : undefined
      const result = /** @type {import('@wechat-cc/protocol/desktop-api').AccountAction} */ (
        await v1(call, actions[/** @type {keyof typeof actions} */ (action)], args))
      current = result.status
      actionError = result.ok ? undefined : result.error
      render()
      if (!result.ok && !Object.hasOwn(t.errors, result.error) && result.error !== 'account_join_failed') {
        feedback.textContent = t.actionFailed
      }
      if (result.ok && action === 'login' && current?.state === 'pending') void openVerification(current.verificationUri)
    } catch { feedback.textContent = t.actionFailed }
    finally {
      changing = false
      content.querySelectorAll('button').forEach(button => { button.disabled = false })
      schedule()
    }
  })
  return refresh
}
