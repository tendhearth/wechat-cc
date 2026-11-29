import { defineCommand } from 'citty'
import { setTimeout as sleep } from 'node:timers/promises'
import { AccountStatusResponse, type AccountStatus } from '@wechat-cc/protocol/desktop-api'
import { readApiInfo } from '../../lib/api-info'
import { STATE_DIR } from '../../lib/config'

const UNREACHABLE = '本机 CC 后台未运行或暂时无法连接。'
const errorText: Record<string, string> = {
  account_unavailable: '暂时连不上 Tendhearth 账号服务。',
  account_storage_failed: '这台电脑没能保存账号状态。',
  account_login_expired: '登录码已过期。',
  account_login_denied: '浏览器中拒绝了这次登录。',
  account_join_failed: '这台电脑没能加入账号。',
}

async function request(method: 'GET' | 'POST', path: string): Promise<AccountStatus> {
  const api = readApiInfo(STATE_DIR)
  if (!api?.operatorToken || !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(api.baseUrl)) throw new Error(UNREACHABLE)
  let res: Response
  try {
    res = await fetch(api.baseUrl + path, {
      method, headers: { authorization: 'Bearer ' + api.operatorToken },
      redirect: 'error', signal: AbortSignal.timeout(35_000),
    })
  } catch { throw new Error(UNREACHABLE) }
  if (res.status === 404) throw new Error('当前运行的 CC 后台不支持 Tendhearth 账号。')
  if (!res.ok) throw new Error('CC 后台无法处理账号请求。')
  return AccountStatusResponse.parse(await res.json())
}

function print(status: AccountStatus) {
  switch (status.state) {
    case 'pending':
      console.log(`登录码 ${status.userCode}\n${status.verificationUri}\n在浏览器里登录后，手动输入这个码确认。`)
      break
    case 'signed_in':
      console.log(`${status.email ?? '已登录'} · ${status.joined ? '这台电脑已加入' : '这台电脑还没加入'}`)
      break
    case 'signed_out': console.log('未登录'); break
    case 'reauth_required': console.log('请重新登录'); break
  }
  if ('error' in status && status.error) console.error(errorText[status.error] ?? '账号操作未完成。')
}

function action(name: string, description: string, run: () => Promise<void>) {
  return defineCommand({
    meta: { name, description },
    async run() {
      try { await run() }
      catch (err) {
        const message = err instanceof Error ? err.message : ''
        console.error(message === UNREACHABLE || message.startsWith('当前运行的 CC') || message.startsWith('CC 后台') ? message : '无法读取账号状态。')
        process.exitCode = 1
      }
    },
  })
}

export const accountSessionCommands = {
  status: action('status', '查看账号状态', async () => print(await request('GET', '/v1/account'))),
  login: action('login', '登录 Tendhearth 账号', async () => {
    let status = await request('POST', '/v1/account/login')
    if (status.state === 'pending') {
      print(status)
      const { userCode, expiresAt } = status
      while (status.state === 'pending' && status.userCode === userCode && status.expiresAt === expiresAt) {
        await sleep(1000)
        status = await request('GET', '/v1/account')
      }
      if (status.state === 'pending') throw new Error('CC 后台已开始另一次登录。')
    }
    print(status)
    if (status.state !== 'signed_in') process.exitCode = 1
  }),
  logout: action('logout', '退出这台电脑上的 Tendhearth 账号', async () => {
    const status = await request('POST', '/v1/account/logout')
    print(status)
    if (status.state !== 'signed_out' || status.error) process.exitCode = 1
  }),
}
