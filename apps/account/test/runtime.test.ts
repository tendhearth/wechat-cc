import { describe, expect, it } from 'vitest'

// 2026-12-20 生产首次真机登录:src 里对外请求都带 redirect: 'error',Workers 运行时不认(要开兼容开关,
// 本地测试用的运行时干脆没有这个开关),Apple/Google 公钥、换码、Turnstile、发信全挂。
// 改用 'manual':跳转响应不是 2xx,各调用点照旧当失败处理。helpers 的假 fetch 也会先用真运行时建一次请求。
describe('运行时接受对外请求用的选项', () => {
  it("redirect: 'manual' 和 cache: 'no-store' 能用", () => {
    const request = new Request('https://appleid.apple.com/auth/keys', { redirect: 'manual', cache: 'no-store' })
    expect(request.redirect).toBe('manual')
  })
})
