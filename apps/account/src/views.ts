import { escapeHtml, language, reauthTarget } from './http'
import { TURNSTILE_ACTION, TURNSTILE_ORIGIN, TURNSTILE_SCRIPT } from './turnstile'
import type { TurnstileError } from './turnstile'

const translations = {
  zh: {
    login: '登录 Tendhearth', email: '邮箱', continue: '继续', or: '或', google: '用 Google 登录',
    apple: '用 Apple 登录', check: '查看邮箱', hint: '已发送，收不到可以再发一次。请输入邮件里的 6 位验证码。', resend: '再发一次', linkLogin: '点这里登录', code: '验证码',
    verify: '登录', activate: '授权设备', userCode: '设备上的代码', confirm: '确认授权', deny: '拒绝',
    match: '请输入桌面上显示的码', codeSeparator: '：',
    staleActivation: '请确认当前登录的邮箱，再输入设备码。',
    reauth: '验证身份以删除账号', reauthCode: '请输入 App 上显示的代码。',
    reauthHint: '请用要删除的同一个账号重新登录，然后回到 App。',
    reauthDone: '身份已验证。请回到 App 完成删除。',
    reauth_account_mismatch: '你验证的账号与 App 上的账号不同。请回到 App 重试。',
    account: '当前登录的邮箱', requestedClient: '客户端名称（来自请求方自述）', noClientName: '未提供',
    permissions: '授权后，这台电脑能看你名下的电脑、把这台电脑加进账号，也能移除账号下的电脑。', approved: '已授权，可以回到设备继续。', denied: '已拒绝授权。',
    signedIn: '已登录 Tendhearth', back: '返回登录', logout: '退出登录',
    mail_unavailable: '邮件暂时发不出去，过一会儿再试。', invalid_code: '验证码不正确、已失效或尝试次数已用完。',
    turnstile_required: '请先完成人机验证。', turnstile_unavailable: '请先完成人机验证。验证暂时无法完成，过一会儿再试。',
    invalid_link: '链接无法使用。请在请求验证码的浏览器中打开，或输入邮件里的验证码。',
    rate_limited: '尝试次数太多，过一会儿再试。', invalid_email: '请输入有效的邮箱地址。',
    device_already_approved: '此设备已授权。', device_already_handled: '此设备的授权请求已处理。', invalid_user_code: '设备代码无效或已过期。', fallback: '暂时无法完成操作，请重试。',
  },
  en: {
    login: 'Sign in to Tendhearth', email: 'Email', continue: 'Continue', or: 'or', google: 'Sign in with Google',
    apple: 'Sign in with Apple', check: 'Check your email', hint: 'Code sent. If it doesn’t arrive, you can send another. Enter the six-digit code from the email.',
    resend: 'Send another code', linkLogin: 'Click here to sign in', code: 'Code',
    verify: 'Sign in', activate: 'Authorize a device', userCode: 'Code shown on your device', confirm: 'Authorize', deny: 'Deny',
    match: 'Enter the code shown on your computer', codeSeparator: ': ',
    staleActivation: 'Check the signed-in email and enter the device code again.',
    reauth: 'Verify your identity to delete your account', reauthCode: 'Enter the code shown in the app.',
    reauthHint: 'Sign in again with the account you want to delete, then return to the app.',
    reauthDone: 'Identity verified. Return to the app to finish deleting your account.',
    reauth_account_mismatch: 'You signed in with a different account. Return to the app and try again.',
    account: 'Signed in as', requestedClient: 'Client name (provided by the requester)', noClientName: 'Unavailable',
    permissions: 'Once authorized, this computer can view computers in your account, add itself, and remove computers from your account.', approved: 'Device authorized. You can return to it now.',
    denied: 'Authorization denied.', signedIn: 'Signed in to Tendhearth', back: 'Back to sign in', logout: 'Sign out',
    mail_unavailable: 'Email is temporarily unavailable. Please try again later.', invalid_code: 'The code is incorrect, expired, or out of attempts.',
    turnstile_required: 'Please complete the human verification first.', turnstile_unavailable: 'Please complete the human verification first. Verification is temporarily unavailable. Please try again later.',
    invalid_link: 'This link could not be used. Open it in the browser where you requested it or enter the code from your email.',
    rate_limited: 'Too many attempts. Please try again later.', invalid_email: 'Enter a valid email address.',
    device_already_approved: 'This device is already authorized.',
    device_already_handled: 'This device authorization request has already been handled.',
    invalid_user_code: 'The device code is invalid or expired.', fallback: 'This action could not be completed. Please try again.',
  },
}

const copy = (req: Request) => translations[language(req)]
const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`
const widget = (req: Request, siteKey?: string) => siteKey
  ? `<div class="cf-turnstile" data-sitekey="${escapeHtml(siteKey)}" data-action="${TURNSTILE_ACTION}" data-language="${language(req) === 'zh' ? 'zh-cn' : 'en'}" data-size="flexible"></div>`
  : ''

function page(req: Request, title: string, content: string, status = 200, hasWidget = false) {
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8', vary: 'Accept-Language' })
  if (hasWidget) headers.set('content-security-policy',
    `script-src ${TURNSTILE_ORIGIN}; frame-src ${TURNSTILE_ORIGIN}; connect-src ${TURNSTILE_ORIGIN}`)
  return new Response(`<!doctype html><html lang="${language(req) === 'zh' ? 'zh-Hans' : 'en'}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${hasWidget ? `<script src="${TURNSTILE_SCRIPT}" async defer></script>` : ''}
<title>${title}</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;background:#f8f6f1;color:#262421;font:1rem/1.5 system-ui,sans-serif}
main{width:min(100%,26rem);padding:2rem}h1{font-size:1.8rem;line-height:1.2;margin:0 0 1.5rem}p{margin:0 0 1rem}form{margin:0 0 .65rem}
label{display:block;margin-bottom:.35rem}input,button{font:inherit;border-radius:.5rem;width:100%;padding:.7rem .8rem}
input{background:#fff;color:inherit;border:1px solid #89847a;margin-bottom:.75rem}button{background:transparent;color:inherit;border:1px solid #89847a;cursor:pointer}
.primary{background:#37594b;border-color:#37594b;color:#fff}.divider{text-align:center;margin:1.15rem 0;color:#625e56}a{color:#37594b}
:focus-visible{outline:2px solid #37594b;outline-offset:3px}strong{font-variant-numeric:tabular-nums}.match{font-size:1.2rem}
.cf-turnstile{margin-bottom:.75rem}@media(max-width:364px){main:has(.cf-turnstile){padding-inline:.625rem}}
</style></head><body><main><h1>${title}</h1>${content}</main></body></html>`, { status, headers })
}

export function loginPage(req: Request, next: string, siteKey?: string, retry?: { email: string; error: TurnstileError }) {
  const t = copy(req)
  const reauth = reauthTarget(next)
  return page(req, reauth ? t.reauth : t.login, `
${reauth ? `<p>${t.reauthHint}</p>` : ''}
<form method="post" action="/login/email">
${retry ? `<p role="alert">${t[retry.error]}</p>` : ''}
<label for="email">${t.email}</label><input id="email" name="email" type="email" autocomplete="email" maxlength="254" value="${escapeHtml(retry?.email ?? '')}" required>
${hidden('next', next)}${widget(req, siteKey)}<button class="primary">${t.continue}</button></form>
<p class="divider">${t.or}</p>
<form method="post" action="/login/google">${hidden('next', next)}<button>${t.google}</button></form>
<form method="post" action="/login/apple">${hidden('next', next)}<button>${t.apple}</button></form>`,
  retry ? (retry.error === 'turnstile_unavailable' ? 503 : 400) : 200, Boolean(siteKey))
}

export function codePage(req: Request, email: string, next: string, invalid: boolean, challenge: string, siteKey?: string) {
  const t = copy(req)
  return page(req, t.check, `<p${invalid ? ' role="alert"' : ''}>${invalid ? t.invalid_code : t.hint}</p>
<form method="post" action="/login/email/verify">
${hidden('email', email)}${hidden('next', next)}${hidden('challenge', challenge)}
<label for="code">${t.code}</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>
<button class="primary">${t.verify}</button></form>
<form method="post" action="/login/email">${hidden('email', email)}${hidden('next', next)}
${widget(req, siteKey)}<button>${t.resend}</button></form>`, invalid ? 401 : 200, Boolean(siteKey))
}

export function linkPage(req: Request, token: string) {
  const t = copy(req)
  return page(req, t.login, `<form method="post" action="/login/email/link">
${hidden('t', token)}<button class="primary">${t.linkLogin}</button></form>`)
}

export function activationEntry(req: Request, email: string) {
  const t = copy(req)
  return page(req, t.activate, `<p>${t.account}${t.codeSeparator}<bdi>${escapeHtml(email)}</bdi></p>
<form method="get" action="/activate">
<label class="match" for="code"><strong>${t.match}</strong></label>
<input id="code" name="user_code" maxlength="9" autocomplete="off" autocapitalize="characters" required>
<button class="primary">${t.continue}</button></form>`)
}

export function activationPage(req: Request, details: {
  email: string; clientName: string | null; token: string; enteredCode?: string; stale: boolean
}) {
  const t = copy(req)
  const { email, clientName, token, enteredCode, stale } = details
  const code = enteredCode ? hidden('user_code', enteredCode) : `
<label class="match" for="code"><strong>${t.match}</strong></label>
<input id="code" name="user_code" maxlength="9" autocomplete="off" autocapitalize="characters" required>`
  return page(req, t.activate, `${stale ? `<p role="alert">${t.staleActivation}</p>` : ''}
<p>${t.account}${t.codeSeparator}<bdi>${escapeHtml(email)}</bdi></p>
<p>${t.requestedClient}${t.codeSeparator}<bdi>${escapeHtml(clientName ?? t.noClientName)}</bdi></p>
<p>${t.permissions}</p>
<form method="post" action="/activate">${hidden('activation_token', token)}${code}
<button name="decision" value="approve" class="primary">${t.confirm}</button>
<button name="decision" value="deny">${t.deny}</button></form>`, stale ? 409 : 200)
}

export function activationDone(req: Request, approved: boolean) {
  const t = copy(req)
  return page(req, t.activate, `<p>${approved ? t.approved : t.denied}</p>`)
}

export function reauthActivationEntry(req: Request) {
  const t = copy(req)
  return page(req, t.reauth, `<form method="get" action="/activate">
<label for="code">${t.reauthCode}</label>
<input id="code" name="user_code" maxlength="9" autocomplete="off" autocapitalize="characters" required>
<button class="primary">${t.continue}</button></form>`)
}

export function reauthDone(req: Request) {
  const t = copy(req)
  return page(req, t.reauth, `<p>${t.reauthDone}</p>`)
}

export function signedInPage(req: Request) {
  const t = copy(req)
  return page(req, t.signedIn, `<form method="post" action="/logout"><button>${t.logout}</button></form>`)
}

export function errorPage(req: Request, code: string, status: number) {
  const t = copy(req)
  const message = Object.hasOwn(t, code) ? t[code as keyof typeof t] : t.fallback
  return page(req, t.login, `<p role="alert">${message}</p><a href="/login">${t.back}</a>`, status)
}
