import { escapeHtml, language } from './http'

const translations = {
  zh: {
    login: '登录 Tendhearth', email: '邮箱', continue: '继续', or: '或', google: '用 Google 登录',
    apple: '用 Apple 登录', check: '查看邮箱', hint: '已发送，收不到可以再发一次。请输入邮件里的 6 位验证码。', resend: '再发一次', linkLogin: '点这里登录', code: '验证码',
    verify: '登录', activate: '授权设备', userCode: '设备上的代码', confirm: '确认授权', deny: '拒绝',
    match: '核对这串码和你电脑屏幕上的一样', codeSeparator: '：',
    account: '当前登录的邮箱', requestedClient: '客户端名称（来自请求方自述）', noClientName: '未提供',
    permissions: '授权后，请求方能看你名下的电脑，也能把这台电脑加进账号。', approved: '已授权，可以回到设备继续。', denied: '已拒绝授权。',
    signedIn: '已登录 Tendhearth', back: '返回登录', logout: '退出登录',
    mail_unavailable: '邮件暂时发不出去，过一会儿再试。', invalid_code: '验证码不正确、已失效或尝试次数已用完。',
    invalid_link: '链接无法使用。请在请求验证码的浏览器中打开，或输入邮件里的验证码。',
    rate_limited: '尝试次数太多，过一会儿再试。', invalid_email: '请输入有效的邮箱地址。',
    invalid_user_code: '设备代码无效或已过期。', fallback: '暂时无法完成操作，请重试。',
  },
  en: {
    login: 'Sign in to Tendhearth', email: 'Email', continue: 'Continue', or: 'or', google: 'Sign in with Google',
    apple: 'Sign in with Apple', check: 'Check your email', hint: 'Code sent. If it doesn’t arrive, you can send another. Enter the six-digit code from the email.',
    resend: 'Send another code', linkLogin: 'Click here to sign in', code: 'Code',
    verify: 'Sign in', activate: 'Authorize a device', userCode: 'Code shown on your device', confirm: 'Authorize', deny: 'Deny',
    match: 'Check that this code matches the one on your computer screen', codeSeparator: ': ',
    account: 'Signed in as', requestedClient: 'Client name (provided by the requester)', noClientName: 'Unavailable',
    permissions: 'Authorizing lets the requester view the computers in your account and add this computer.', approved: 'Device authorized. You can return to it now.',
    denied: 'Authorization denied.', signedIn: 'Signed in to Tendhearth', back: 'Back to sign in', logout: 'Sign out',
    mail_unavailable: 'Email is temporarily unavailable. Please try again later.', invalid_code: 'The code is incorrect, expired, or out of attempts.',
    invalid_link: 'This link could not be used. Open it in the browser where you requested it or enter the code from your email.',
    rate_limited: 'Too many attempts. Please try again later.', invalid_email: 'Enter a valid email address.',
    invalid_user_code: 'The device code is invalid or expired.', fallback: 'This action could not be completed. Please try again.',
  },
}

const copy = (req: Request) => translations[language(req)]
const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`

function page(req: Request, title: string, content: string, status = 200) {
  return new Response(`<!doctype html><html lang="${language(req) === 'zh' ? 'zh-Hans' : 'en'}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;background:#f8f6f1;color:#262421;font:1rem/1.5 system-ui,sans-serif}
main{width:min(100%,26rem);padding:2rem}h1{font-size:1.8rem;line-height:1.2;margin:0 0 1.5rem}p{margin:0 0 1rem}form{margin:0 0 .65rem}
label{display:block;margin-bottom:.35rem}input,button{font:inherit;border-radius:.5rem;width:100%;padding:.7rem .8rem}
input{background:#fff;color:inherit;border:1px solid #89847a;margin-bottom:.75rem}button{background:transparent;color:inherit;border:1px solid #89847a;cursor:pointer}
.primary{background:#37594b;border-color:#37594b;color:#fff}.divider{text-align:center;margin:1.15rem 0;color:#625e56}a{color:#37594b}
:focus-visible{outline:2px solid #37594b;outline-offset:3px}strong{font-variant-numeric:tabular-nums}.match{font-size:1.2rem}
</style></head><body><main><h1>${title}</h1>${content}</main></body></html>`, {
    status, headers: { 'content-type': 'text/html; charset=utf-8', vary: 'Accept-Language' },
  })
}

export function loginPage(req: Request, next: string) {
  const t = copy(req)
  return page(req, t.login, `
<form method="post" action="/login/email">
<label for="email">${t.email}</label><input id="email" name="email" type="email" autocomplete="email" maxlength="254" required>
${hidden('next', next)}<button class="primary">${t.continue}</button></form>
<p class="divider">${t.or}</p>
<form method="post" action="/login/google">${hidden('next', next)}<button>${t.google}</button></form>
<form method="post" action="/login/apple">${hidden('next', next)}<button>${t.apple}</button></form>`)
}

export function codePage(req: Request, email: string, next: string, invalid = false, challenge = '') {
  const t = copy(req)
  return page(req, t.check, `<p${invalid ? ' role="alert"' : ''}>${invalid ? t.invalid_code : t.hint}</p>
<form method="post" action="/login/email/verify">
${hidden('email', email)}${hidden('next', next)}${hidden('challenge', challenge)}
<label for="code">${t.code}</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>
<button class="primary">${t.verify}</button></form>
<form method="post" action="/login/email">${hidden('email', email)}${hidden('next', next)}
<button>${t.resend}</button></form>`, invalid ? 401 : 200)
}

export function linkPage(req: Request, token: string) {
  const t = copy(req)
  return page(req, t.login, `<form method="post" action="/login/email/link">
${hidden('t', token)}<button class="primary">${t.linkLogin}</button></form>`)
}

export function activationPage(req: Request, details?: { code: string; email: string; clientName: string | null }) {
  const t = copy(req)
  if (details) {
    const { code, email, clientName } = details
    return page(req, t.activate, `<p>${t.account}${t.codeSeparator}<bdi>${escapeHtml(email)}</bdi></p>
<p>${t.requestedClient}${t.codeSeparator}<bdi>${escapeHtml(clientName ?? t.noClientName)}</bdi></p>
<p>${t.permissions}</p><p class="match"><strong>${t.match}${t.codeSeparator}${escapeHtml(code)}</strong></p>
<form method="post" action="/activate">${hidden('user_code', code)}<button name="decision" value="approve" class="primary">${t.confirm}</button></form>
<form method="post" action="/activate">${hidden('user_code', code)}<button name="decision" value="deny">${t.deny}</button></form>`)
  }
  return page(req, t.activate, `<form method="get" action="/activate">
<label for="code">${t.userCode}</label><input id="code" name="code" maxlength="9" autocapitalize="characters" required>
<button class="primary">${t.continue}</button></form>`)
}

export function activationDone(req: Request, approved: boolean) {
  const t = copy(req)
  return page(req, t.activate, `<p>${approved ? t.approved : t.denied}</p>`)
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
