import { runCommand } from 'citty'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { useTempStateDir } from '../../test-support/state-dir'

const stateDir = useTempStateDir('cc-account-cli-')
const tokenFilePath = join(stateDir, 'internal-token')
const operatorTokenFilePath = join(stateDir, 'internal-operator-token')
writeFileSync(tokenFilePath, 'synthetic-file-token')
writeFileSync(operatorTokenFilePath, 'synthetic-operator')
writeFileSync(join(stateDir, 'internal-api-info.json'), JSON.stringify({
  baseUrl: 'http://127.0.0.1:1', tokenFilePath, operatorTokenFilePath,
}))
const { accountSessionCommands } = await import('./account-session')
const configFile = join(stateDir, 'agent-config.json')

let originalExit: typeof process.exitCode
beforeEach(() => {
  writeFileSync(configFile, JSON.stringify({ account_enabled: true }))
  originalExit = process.exitCode
  process.exitCode = 0
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  process.exitCode = originalExit
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const pending = { state: 'pending', attemptId: 'test-id', userCode: 'ABCD-EFGH',
  verificationUri: 'https://account.example.test/activate?code=ABCD-EFGH', expiresAt: 42 }

it.each(['status', 'login', 'logout'] as const)('reports that account %s is closed by default', async name => {
  rmSync(configFile)
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  await runCommand(accountSessionCommands[name], { rawArgs: [] })
  expect(console.error).toHaveBeenCalledExactlyOnceWith('账号功能还没开放')
  expect(console.log).not.toHaveBeenCalled()
  expect(process.exitCode).toBe(1)
  expect(fetcher).not.toHaveBeenCalled()
})

it('prints only the logout outcome when a different login is pending', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: true, status: pending }))
    .mockResolvedValueOnce(Response.json({ ok: false, status: pending, error: 'account_logout_unconfirmed' }))
  vi.stubGlobal('fetch', fetcher)
  await runCommand(accountSessionCommands.logout, { rawArgs: [] })
  expect(process.exitCode).toBe(0)
  expect(console.log).toHaveBeenCalledExactlyOnceWith('未登录')
  await runCommand(accountSessionCommands.logout, { rawArgs: [] })
  expect(process.exitCode).toBe(1)
  expect(console.error).toHaveBeenCalledExactlyOnceWith('本机已退出,服务端没确认。')
  expect(console.log).toHaveBeenCalledTimes(1)
})

it('waits for its own login result and reports cancellation', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: true, status: pending }))
    .mockResolvedValueOnce(Response.json({ state: 'signed_out', error: 'account_login_cancelled' }))
  vi.stubGlobal('fetch', fetcher)
  const login = runCommand(accountSessionCommands.login, { rawArgs: [] })
  await login
  expect(fetcher).toHaveBeenLastCalledWith('http://127.0.0.1:1/v1/account?attempt=test-id', expect.objectContaining({ method: 'GET' }))
  expect(console.log).toHaveBeenCalledTimes(2)
  expect(console.error).toHaveBeenCalledExactlyOnceWith('这次登录已取消或被另一次登录替换。')
  expect(process.exitCode).toBe(1)
})
