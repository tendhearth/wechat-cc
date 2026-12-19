import { b64uEncode } from '@wechat-cc/protocol'
import { makeAccountClient, resolveAccountOrigin, type AccountFetch, type Computer } from './client'
import type { AccountSurface } from './native'
import { PhoneJoinClient } from './join-client'
import { JOIN_FIXTURE_COMPUTER, offlineWaitingSocket } from './join-fixture'
import { makeJoinStorage } from './join-storage'
import { AccountSession } from './session'

export type AccountFixture = 'account-list' | 'account-empty' | 'account-relogin' | 'account-join-waiting' | 'account-delete'

export function accountFixture(op: unknown): AccountFixture | undefined {
  if (op === 'account-list' || op === 'account-empty' || op === 'account-relogin' || op === 'account-join-waiting' || op === 'account-delete') return op
}

export function makeAccountFixture(fixture: AccountFixture, directory?: () => readonly Computer[]): AccountSurface {
  const origin = resolveAccountOrigin('http://127.0.0.1', true)
  const accountId = 'u_example'
  const computerId = fixture === 'account-join-waiting' ? JOIN_FIXTURE_COMPUTER : 'r' + 'a'.repeat(26)
  let refreshToken = 'r'.repeat(43)
  const loginCode = 'ABCD-EFGH'
  const deleteCode = 'JKLM-NPQR'
  const time = Math.floor(Date.now() / 1000)
  const issueToken = () => {
    const payload = { sub: accountId, exp: Math.floor(Date.now() / 1000) + 900 }
    return 'header.' + b64uEncode(new TextEncoder().encode(JSON.stringify(payload))) + '.signature'
  }
  let token = issueToken()
  const reauthToken = 't'.repeat(43)
  let reauthBrowserOpened = false
  let reauth = false
  let approved = false
  let deleted = false
  let stored = fixture === 'account-relogin' ? JSON.stringify({ v: 1, origin, accountId, refreshToken }) : null
  const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status })
  const fetch: AccountFetch = async (url, request) => {
    if (new URL(url).origin !== origin) throw new Error('fixture_origin')
    switch (new URL(url).pathname) {
      case '/v1/device/code': {
        reauth = JSON.parse(String(request.body)).purpose === 'reauth'
        const bearer = new Headers(request.headers).get('authorization')
        if (reauth && (fixture !== 'account-delete' || bearer !== 'Bearer ' + token)) return json({ error: 'unauthorized' }, 401)
        approved = false
        reauthBrowserOpened = false
        const userCode = reauth ? deleteCode : loginCode
        return json({
          device_code: (reauth ? 'v' : 'd').repeat(43), user_code: userCode, verification_uri_complete: origin + '/activate?code=' + userCode,
          interval: 1, expires_in: 300,
        })
      }
      case '/v1/device/token':
        if (JSON.parse(String(request.body)).device_code !== (reauth ? 'v' : 'd').repeat(43)) throw new Error('fixture_device_code')
        return approved
          ? reauth
            ? json({ account_id: accountId, deletion_token: reauthToken, expires_in: 300 })
            : json({ access_token: token, refresh_token: refreshToken, token_type: 'Bearer', expires_in: 900 })
          : json({ error: 'authorization_pending' }, 400)
      case '/v1/token/refresh':
        // 核对码过期后重新申请时，会先续期登录。
        if (fixture !== 'account-join-waiting' || JSON.parse(String(request.body)).refresh_token !== refreshToken) {
          return json({ error: 'invalid_grant' }, 400)
        }
        token = issueToken()
        refreshToken = refreshToken.startsWith('r') ? 's'.repeat(43) : 'r'.repeat(43)
        return json({ access_token: token, refresh_token: refreshToken, token_type: 'Bearer', expires_in: 900 })
      case '/v1/me':
        if (deleted) return json({ error: 'unauthorized' }, 401)
        if (request.method === 'DELETE') {
          if (fixture !== 'account-delete' || !reauth || !approved ||
              new Headers(request.headers).get('authorization') !== 'Bearer ' + token ||
              JSON.parse(String(request.body)).deletion_token !== reauthToken) {
            return json({ error: 'reauth_required' }, 403)
          }
          deleted = true
          return new Response(null, { status: 204 })
        }
        return json({ id: accountId, email: 'owner@example.test' })
      case '/v1/computers': return json({ computers: directory?.() ?? (fixture === 'account-empty' ? [] : [
        { computerId, name: 'Mac mini', added_at: time, last_seen_at: time },
        // 等待页的 Maestro 流程覆盖手选电脑，单台自动连接由 AccountPath 覆盖。
        ...(fixture === 'account-join-waiting' ? [{ computerId: 'r' + 'b'.repeat(26), name: 'Studio', added_at: time, last_seen_at: time }] : []),
      ]) })
      case '/v1/logout':
        if (JSON.parse(String(request.body)).refresh_token !== refreshToken) throw new Error('fixture_logout')
        return new Response(null, { status: 204 })
      default: throw new Error('fixture_path')
    }
  }
  const session = new AccountSession(makeAccountClient(origin, fetch), {
    getItemAsync: async () => stored,
    setItemAsync: async (_, value) => { stored = value },
    deleteItemAsync: async () => { stored = null },
  }, {})
  let joinStored: string | null = null
  const join = fixture === 'account-join-waiting' ? new PhoneJoinClient({
    relayOrigin: 'wss://offline.example.test', open: offlineWaitingSocket, authenticate: async () => 'unknown',
    storage: makeJoinStorage({
      getItemAsync: async () => joinStored,
      setItemAsync: async (_, value) => { joinStored = value },
      deleteItemAsync: async () => { joinStored = null },
    }, {}),
  }) : undefined
  return {
    session, join, deleteEnabled: fixture === 'account-delete',
    openBrowser: async url => {
      if (url !== origin + '/activate?code=' + (reauth ? deleteCode : loginCode)) throw new Error('fixture_activation')
      if (reauth) reauthBrowserOpened = true
      else approved = true
    },
    ...(fixture === 'account-delete' ? { approveDeletionInFixture: () => {
      if (!reauthBrowserOpened || !reauth) throw new Error('fixture_browser_not_open')
      approved = true
    } } : {}),
  }
}
