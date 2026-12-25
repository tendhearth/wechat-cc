// 测试 shim 里 invoke 失败时的错误串,与 lib.rs 的 daemon_request 一致(评审 #439;F5 起两个宿主代理合成这一个):
// 码一律原样(前端按整串比对)。纯 JS:test-shim.ts 用 toString() 把它塞进注入页面的脚本。
export function invokeErrorMessage(status, text) {
  let j = null
  try { j = JSON.parse(text) } catch (e) { /* 不是 JSON */ }
  return j && typeof j.error === 'string' && j.error ? j.error : 'HTTP ' + status
}
