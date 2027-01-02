import { mkdtempSync, readFileSync, statSync, symlinkSync, utimesSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createYiHand } from '../../app/yi-hand'
import { createYiHub } from '../../app/yi-hub'
import type { CliSessionInfo } from '../../app/cli-events'
import { attachYiHandStream, connectYiHandTransport } from '../../daemon/yi-stream-transport'
import { removeTempDir } from '../../lib/test-temp'
import { streamPair } from '../../test-support/yi-stream'
import { makeAwayFiles, makeAwaySay, makeAwaySayHandler } from './away-say'
import { resumeCommand } from './cli-reply'
import { makeCliPhoneActions, type CliPhoneActionsDeps } from './phone-actions'
import { terminalOwnerHandlers } from './phone-routes'
import { keepSaidPicture, readSaidPicture, saidPicturePaths, saidWords, withPicturePaths } from './said-pictures'
import { recordImages } from './session-pictures'

const stops: Array<() => unknown> = []
afterEach(async () => { while (stops.length) await stops.pop()!() })
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'said-pictures-')); stops.push(() => removeTempDir(d)); return d }
const PNG = Buffer.from('89504e470d0a1a0a', 'hex')
const big = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7) % 251))

it('落成只有主人读得到的文件;一个月前的顺手清掉', () => {
  const d = dir(), old = keepSaidPicture(d, 'image/png', PNG), mine = keepSaidPicture(d, 'image/jpeg', PNG)
  expect(mine.endsWith('.jpg')).toBe(true)
  if (process.platform !== 'win32') expect(statSync(mine).mode & 0o777).toBe(0o600)
  const past = Date.now() / 1000 - 40 * 86_400
  utimesSync(old, past, past)
  keepSaidPicture(d, 'image/png', PNG)
  expect([existsSync(old), existsSync(mine)]).toEqual([false, true])
  expect(() => keepSaidPicture(d, 'text/html', PNG)).toThrow('invalid_image')
})

it('话里写着图在哪;给人看时收掉,图按文件认回来', () => {
  const d = dir(), paths = [keepSaidPicture(d, 'image/png', PNG), keepSaidPicture(d, 'image/webp', PNG)]
  const text = withPicturePaths('看看哪里不对', paths)
  expect(saidWords(text)).toBe('看看哪里不对')
  const want = [{ mime: 'image/png', path: paths[0] }, { mime: 'image/webp', path: paths[1] }]
  expect(saidPicturePaths(text)).toEqual(want)
  // 送进窗口的话外面可能还裹着一层
  const wrapped = `<teammate-message from="tendhearth-phone">\n${text}\n</teammate-message>`
  expect(saidPicturePaths(wrapped)).toEqual(want)
  expect(saidWords(wrapped)).toBe('<teammate-message from="tendhearth-phone">\n看看哪里不对\n</teammate-message>')
  for (const content of [text, [{ type: 'text', text }]]) expect(recordImages({ type: 'user', message: { content } }, 'claude')).toEqual(want)
  expect(withPicturePaths('没有图')).toBe('没有图')
  // 随口提到别的文件不算
  for (const other of ['[图片 ×1] 主人从手机发来的图,先打开看再答:\n/etc/passwd', `看 ${paths[0]}`]) expect([saidPicturePaths(other), saidWords(other)]).toEqual([[], other])
})

it('读回来:链接不跟、太大不读', () => {
  const d = dir(), p = keepSaidPicture(d, 'image/png', PNG), link = join(dirname(p), 'link.png')
  expect(readSaidPicture(p, 100)).toEqual(PNG)
  expect(readSaidPicture(p, 4)).toBe('too_large')
  if (process.platform !== 'win32') { symlinkSync(p, link); expect(readSaidPicture(link, 100)).toBeNull() }
  expect(readSaidPicture(join(d, 'none.png'), 100)).toBeNull()
})

it('Codex 直接带图;Claude 准它读那个文件夹、话里写路径', () => {
  const p = '/s/session-pictures/0a0a0a0a-0000-4000-8000-000000000000.png'
  expect(resumeCommand('codex', 'S', '看', false, {}, [p, p]).args).toEqual(['exec', '--skip-git-repo-check', 'resume', '-i', p, '-i', p, '--', 'S', '看'])
  expect(resumeCommand('claude', 'S', '看', false, {}, [p]).args).toEqual(['-p', '--resume', 'S', '--add-dir', '/s/session-pictures', '--', withPicturePaths('看', [p])])
  expect(resumeCommand('cursor', 'S', '看', false, {}, [p]).args.at(-1)).toBe(withPicturePaths('看', [p]))
  expect(resumeCommand('claude', 'S', '看', false).args).toEqual(['-p', '--resume', 'S', '--', '看'])
})

const row = (o: Partial<CliSessionInfo> = {}) => ({ session_id: 's1', code: 's1', source: 'claude', status: 'idle', cwd: '/w', machine: 'here', ...o }) as never
function phone(session: never, over: Partial<CliPhoneActionsDeps> = {}) {
  const resume = vi.fn(async () => ({ kind: 'ok' as const, text: '' }))
  const actions = makeCliPhoneActions({ hub: { lookup: () => session, list: () => [session] } as never, relay: { pendingHash: () => null, owns: () => false }, resolve: () => false,
    core: { resume }, steps: {} as never, log: () => {}, localMachine: 'here', ...over })
  return { actions, resume }
}

it('定了能说才去取图;取不到就整句不说', async () => {
  const take = vi.fn(() => ['/x.png'])
  const idle = phone(row()), busy = phone(row({ status: 'running' } as never))
  expect(await busy.actions.say('s1', '看', take)).toEqual({ ok: false, error: 'cli_session_busy' })
  expect(take).not.toHaveBeenCalled()
  expect(await idle.actions.say('s1', '看', take)).toEqual({ ok: true })
  expect(idle.resume).toHaveBeenCalledWith(expect.anything(), '看', { images: ['/x.png'] })
  const gone = phone(row())
  expect(await gone.actions.say('s1', '看', () => { throw new Error('gone') })).toEqual({ ok: false, error: 'invalid_attachment' })
  expect(gone.resume).not.toHaveBeenCalled()
})

/** 家和笔记本走真的加密流那一套消息。 */
async function two(opts: { files?: boolean } = {}) {
  const hub = createYiHub(), home = dir(), desk = dir()
  stops.push(() => hub.dispose())
  const said = vi.fn(async (_id: string, _text: string, pictures?: () => string[]) => { got.push(...(pictures?.() ?? [])); return { ok: true as const } }), got: string[] = []
  const hand = createYiHand({ handId: 'laptop', authToken: '', capabilities: [], onExec: vi.fn() })
  const files = makeAwayFiles((mime, bytes) => keepSaidPicture(desk, mime, bytes))
  hand.cli.onSay!(makeAwaySayHandler({ actions: { say: said }, files, starting: () => () => {} }))
  if (opts.files !== false) hand.cli.onFile!(files.receive)
  const [b, h] = streamPair()
  attachYiHandStream(hub, 'laptop', b)
  stops.push((await connectYiHandTransport({ hand, openRelay: async () => h })).close)
  await vi.waitFor(() => expect(hub.takesFiles('laptop')).toBe(true))
  let mine = true
  const away = makeAwaySay({ hub, mine: () => mine })
  const { actions } = phone(row({ origin_agent: 'laptop', machine: 'laptop' } as never), { away, pictures: () => () => [] })
  return { home, hub, actions, said, got, disown: () => { mine = false } }
}

it('会话在笔记本上:图一块一块送过去,齐了再说;家里那份不留', async () => {
  const t = await two(), bytes = big(300_000), path = keepSaidPicture(t.home, 'image/png', bytes)
  expect(t.actions.takesPictures!(row({ origin_agent: 'laptop', machine: 'laptop' } as never))).toBe(true)
  const r = await t.actions.say('s1', '看看', () => [path])
  expect(r).toEqual({ ok: true, say_id: expect.any(String) })
  await vi.waitFor(() => expect(t.actions.lastSay!('s1')).toMatchObject({ state: 'sent' }))
  expect(t.said).toHaveBeenCalledWith('s1', '看看', expect.any(Function))
  expect(t.got).toHaveLength(1)
  expect(readFileSync(t.got[0]!)).toEqual(bytes)
  await vi.waitFor(() => expect(existsSync(path)).toBe(false))
})

it('图没送到、或已经不是我的电脑:那句不说,手机看得到没送到', async () => {
  for (const broken of ['files', 'disown'] as const) {
    const t = await two(broken === 'files' ? { files: false } : {}), path = keepSaidPicture(t.home, 'image/png', PNG)
    if (broken === 'disown') t.disown()
    await t.actions.say('s1', '看看', () => [path])
    await vi.waitFor(() => expect(t.actions.lastSay!('s1')).toMatchObject({ state: 'failed', error: expect.stringContaining('没送到') }))
    expect(t.said).not.toHaveBeenCalled()
  }
})

it('收图:缺一块、内容对不上都不算;取一次就没了', async () => {
  const keep = vi.fn(() => '/p.png'), f = makeAwayFiles(keep), id = '0a0a0a0a-0000-4000-8000-000000000000', { createHash } = await import('node:crypto')
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
  const part = (o: object) => ({ id, mime: 'image/png', size: PNG.length, sha256: sha(PNG), offset: 0, contentBase64: PNG.toString('base64'), ...o })
  expect(await f.receive(part({ offset: 4, contentBase64: PNG.subarray(4).toString('base64') }))).toEqual({ ok: false, error: 'invalid' })
  expect(await f.receive(part({ sha256: sha(Buffer.from('x')) }))).toEqual({ ok: false, error: 'invalid' })
  expect(await f.receive(part({ size: 6 * 1024 * 1024 }))).toEqual({ ok: false, error: 'invalid' })
  expect(() => f.take([id])).toThrow()
  expect(await f.receive(part({}))).toEqual({ ok: true })
  expect(keep).toHaveBeenCalledTimes(1)
  expect(f.take([id])).toEqual(['/p.png'])
  expect(() => f.take([id])).toThrow()
})

it('路由:只发图也行;编号不对、没接图都不当成只有文字', async () => {
  const ID = '0a0a0a0a-0000-4000-8000-000000000000', say = vi.fn(() => ({ ok: true as const })), pictures = vi.fn(() => () => [])
  const post = async (actions: object, body: object) => {
    const h = terminalOwnerHandlers({ cliActions: actions as never })['POST /v1/cli/session-say'] as (u: URL, r: Request) => Promise<Response>
    const url = new URL('http://x/v1/cli/session-say')
    return (await h(url, new Request(url, { method: 'POST', body: JSON.stringify({ session_id: 's1', ...body }) }))).status
  }
  expect(await post({ say, pictures }, { text: '', draftId: ID, attachmentIds: [ID] })).toBe(200)
  expect(say).toHaveBeenCalledWith('s1', '[图片]', expect.any(Function))
  say.mockClear()
  expect(await post({ say, pictures }, { text: '看', attachmentIds: [ID] })).toBe(400)
  expect(await post({ say, pictures }, { text: '看', draftId: ID, attachmentIds: [ID, ID] })).toBe(400)
  expect(await post({ say }, { text: '看', draftId: ID, attachmentIds: [ID] })).toBe(503)
  expect(await post({ say, pictures }, { text: '' })).toBe(400)
  expect(say).not.toHaveBeenCalled()
})
