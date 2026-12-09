import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sendImageOnce } from './send-image-once'

let dir = ''
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = '' })

function seed(withToken = true) {
  dir = mkdtempSync(join(tmpdir(), 'send-img-'))
  mkdirSync(join(dir, 'accounts', 'bot1-im-bot'), { recursive: true })
  writeFileSync(join(dir, 'accounts', 'bot1-im-bot', 'token'), 'tok')
  writeFileSync(join(dir, 'accounts', 'bot1-im-bot', 'account.json'), JSON.stringify({ baseUrl: 'https://ilink.example' }))
  writeFileSync(join(dir, 'user_account_ids.json'), JSON.stringify({ 'o@im.wechat': 'bot1-im-bot' }))
  if (withToken) writeFileSync(join(dir, 'context_tokens.json'), JSON.stringify({ 'o@im.wechat': 'ctx-1' }))
  return dir
}

describe('sendImageOnce —— 只读磁盘、不靠主线程发一张图', () => {
  it('账号和 context_token 从磁盘读;上传后发一条图片消息(形状同 ilink sendFile)', async () => {
    const stateDir = seed()
    const item = { type: 2, image_item: { media: { encrypt_query_param: 'p' } } }
    const buildItem = vi.fn(async () => item as never)
    const send = vi.fn(async () => {})
    const r = await sendImageOnce('o@im.wechat', '/x/shot.png', stateDir, { buildItem, send })
    expect(r).toEqual({ ok: true, account: 'bot1-im-bot' })
    expect(buildItem).toHaveBeenCalledWith('/x/shot.png', 'o@im.wechat', 'https://ilink.example', 'tok', stateDir)
    expect(send).toHaveBeenCalledWith('https://ilink.example', 'tok', { to_user_id: 'o@im.wechat', message_type: 2, message_state: 2, item_list: [item], context_token: 'ctx-1' })
  })
  it('没有 context_token ⇒ 不上传,返回原因', async () => {
    const stateDir = seed(false)
    const buildItem = vi.fn()
    const r = await sendImageOnce('o@im.wechat', '/x/shot.png', stateDir, { buildItem: buildItem as never })
    expect(r.ok).toBe(false)
    expect(buildItem).not.toHaveBeenCalled()
  })
  it('上传失败 ⇒ {ok:false},不抛', async () => {
    const stateDir = seed()
    const r = await sendImageOnce('o@im.wechat', '/x/shot.png', stateDir, { buildItem: async () => { throw new Error('CDN upload 500') }, send: async () => {} })
    expect(r).toEqual({ ok: false, error: 'CDN upload 500' })
  })
})
