import { b64uEncode } from '@wechat-cc/protocol'
import { makeAccountClient, resolveAccountOrigin, type AccountFetch } from './client'
import { installAccountFixture } from './native'
import { PhoneJoinClient } from './join-client'
import { JOIN_FIXTURE_COMPUTER, offlineWaitingSocket } from './join-fixture'
import { makeJoinStorage } from './join-storage'
import { AccountSession } from './session'

export type AccountFixture = 'account-list' | 'account-empty' | 'account-relogin' | 'account-join-waiting' | 'account-delete'

export function accountFixture(op: unknown): AccountFixture | undefined {
  if (op === 'account-list' || op === 'account-empty' || op === 'account-relogin' || op === 'account-join-waiting' || op === 'account-delete') return op
}

export function injectAccountFixture(fixture: AccountFixture) {
  const origin = resolveAccountOrigin('http://127.0.0.1', true)
  const accountId = 'u_example'
  const computerId = fixture === 'account-join-waiting' ? JOIN_FIXTURE_COMPUTER : 'r' + 'a'.repeat(26)
  const refreshToken = 'r'.repeat(43)
  const userCode = 'ABCD-EFGH'
  const time = Math.floor(Date.now() / 1000)
  const payload = b64uEncode(new TextEncoder().encode(JSON.stringify({ sub: accountId, exp: time + 900 })))
  const token = 'header.' + payload + '.signature'
  const reauthToken = 'header.' + payload + '.reauth'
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
        return json({
          device_code: (reauth ? 'v' : 'd').repeat(43), user_code: userCode, verification_uri_complete: origin + '/activate?code=' + userCode,
          interval: 1, expires_in: 300,
        })
      }
      case '/v1/device/token':
        if (JSON.parse(String(request.body)).device_code !== (reauth ? 'v' : 'd').repeat(43)) throw new Error('fixture_device_code')
        return approved
          ? json({ access_token: reauth ? reauthToken : token, refresh_token: refreshToken, token_type: 'Bearer', expires_in: 900 })
          : json({ error: 'authorization_pending' }, 400)
      case '/v1/token/refresh': return json({ error: 'invalid_grant' }, 400)
      case '/v1/me':
        if (deleted) return json({ error: 'unauthorized' }, 401)
        if (request.method === 'DELETE') {
          if (fixture !== 'account-delete' || !reauth || !approved ||
              new Headers(request.headers).get('authorization') !== 'Bearer ' + reauthToken) {
            return json({ error: 'reauth_required' }, 403)
          }
          deleted = true
          return new Response(null, { status: 204 })
        }
        return json({ id: accountId, email: 'owner@example.test' })
      case '/v1/computers': return json({ computers: fixture === 'account-empty' ? [] : [
        { computerId, name: 'Mac mini', added_at: time, last_seen_at: time },
      ] })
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
  return installAccountFixture({
    session, join, deleteEnabled: fixture === 'account-delete',
    openBrowser: async url => {
      if (url !== origin + '/activate?code=' + userCode) throw new Error('fixture_activation')
      approved = true
    },
  })
}
